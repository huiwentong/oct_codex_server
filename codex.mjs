import { tokenCounts, tokenFields, turnDelta } from './usage.mjs';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export const MODEL = 'gpt-6.3-astra';
const instructions = 'Analyze the supplied text and images. Answer in text in the language of the user. '
  + 'You have no access to files, commands, other sessions or tools. Never claim to have run code.';

export function threadSettings(cwd, developer = '', model = MODEL, tools = []) {
  const clientTools = tools.length > 0;
  return {
    model, modelProvider: 'openai', allowProviderModelFallback:false, cwd, ephemeral: true,
    isolatedDynamicTools: true, dynamicTools: tools, environments: [], experimentalRawEvents:clientTools,
    sandbox: 'read-only', approvalPolicy: 'never',
    baseInstructions: clientTools
      ? 'Answer in the language of the user. Only the caller can execute the declared tools. Never invent tool results.'
      : instructions,
    developerInstructions: [clientTools ? 'Call the supplied tools as needed.' : 'Respond with text only. Do not attempt tool calls.', developer].filter(Boolean).join('\n'),
  };
}

export function checkThread(result, expectedModel = MODEL) {
  if (result?.model !== expectedModel) throw new Error('model_unavailable');
  if (result?.isolatedDynamicTools !== true || result.thread?.ephemeral !== true
      || result.sandbox?.type !== 'readOnly' || result.approvalPolicy !== 'never'
      || result.modelProvider !== 'openai'
      || !result.thread?.id) {
    throw new Error('thread_isolation_failed');
  }
}

export async function listModels(executable, signal = AbortSignal.timeout(35000)) {
  const worker=openCodex(executable);
  try { return await worker.run(null,signal,null,{},true); }
  finally { worker.close(); }
}

export async function ask(executable,job,signal,onText,diagnostic=false) {
  const worker=openCodex(executable,{diagnostic});
  try { return await worker.run(job,signal,onText); }
  finally { worker.close(); }
}

function toolReply(item) {
  const contentItems=typeof item.output==='string' ? [{type:'inputText',text:item.output}]
    : item.output.map(p=>{
      if (p.type==='input_image') return {type:'inputImage',imageUrl:p.image_url};
      if (p.type==='input_audio') return {type:'inputAudio',audioUrl:p.audio_url};
      if (p.type==='input_text') return {type:'inputText',text:p.text};
      throw Error('invalid_tool_result');
    });
  return {success:true,contentItems};
}

// One isolated child and one ephemeral thread per active conversation. The
// iterator stays open at turn boundaries and while the caller executes tools.
export function openCodex(executable,{autoCompactTokens=0,diagnostic=false,launch=spawn}={}) {
  const cwd=mkdtempSync(join(tmpdir(),'private-codex-'));
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(CODEX_|OPENAI_|OCT_CODEX_|RUST_LOG|NODE_OPTIONS)/i.test(key)) delete env[key];
  }
  const child = launch(executable, [
    'app-server', '--stdio', '--forced-login-method', 'chatgpt',
    '-c', 'web_search="disabled"', '-c', 'features.hooks=false',
    '-c', 'features.apps=false', '-c', 'features.multi_agent=false',
    '-c', 'memories.use_memories=false', '-c', 'memories.generate_memories=false',
    ...(autoCompactTokens ? ['-c','model_auto_compact_token_limit='+autoCompactTokens] : []),
  ], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
  const iterator=lines[Symbol.asyncIterator]();
  let closed=false, busy=false, reusable=true, thread, turn, baseline, timer;
  const rpcs=new Map();
  const stop=()=>{if (child.exitCode===null) child.kill();};
  function close() {
    if (closed) return;
    closed=true;
    lines.close();
    child.stdin.end();
    timer=setTimeout(stop,1000).unref();
  }
  child.once('close',()=>{
    closed=true;
    clearTimeout(timer);
    lines.close();
    try {rmdirSync(cwd);} catch { /* Never recurse into child-created files. */ }
  });
  child.on('error',close);
  child.stdin.on('error',close);
  child.stderr.resume();
  const write=value=>{
    if (closed || !child.stdin.writable) throw Error('codex_exited');
    child.stdin.write(JSON.stringify(value)+'\n');
  };
  const send=(method,params,id)=>write({id,method,params});
  const page=cursor=>send('model/list',{modelProvider:'openai',limit:100,includeHidden:false,cursor},6);

  async function run(job,signal,onText,metrics={},catalogOnly=false) {
    if (closed || busy) throw Error('worker_unavailable');
    busy=true;
    const model=job?.model??MODEL, bridge=job?.bridge;
    const calls=new Map(),catalog=new Map(),phases=new Map();
    const results=new Map(job?.toolResults?.map(item=>[item.call_id,item]));
    let size=0,current='',last='',usage,rawUsage,latest,overflow=false;
    let compactItems=0,compactNotifications=0;
    const startTurn=()=>send('turn/start',{
      threadId:thread,input:job.prompt==null?[]:[{type:'text',text:job.prompt}],
      effort:job.effort,environments:[],outputSchema:job.schema,
    },4);
    const begin=()=>{
      turn=undefined;
      if (job.history?.length) send('thread/inject_items',{threadId:thread,items:job.history.map(bridge.historyItem)},5);
      else startTurn();
    };
    const output=(text,itemId)=>{
      size+=text.length;
      if (size>131072) throw Error('output_limit');
      onText(text,{itemId,phase:phases.get(itemId)});
    };
    // Match the server's RPC ID to a validated external call_id. Do not
    // acknowledge a tool until its actual result is supplied by this caller.
    const answer=callId=>{
      const item=results.get(callId),rpc=rpcs.get(callId);
      if (!item || !rpc) return;
      write({id:rpc.id,result:toolReply(item)});
      results.delete(callId);
      rpcs.delete(callId);
    };
    function finish(use,extra={}) {
      metrics.raw=use;
      if (latest && usage && use===usage) baseline=latest;
      else if (use) baseline=Object.fromEntries(tokenFields.map(k=>[k,(baseline?.[k]??0)+use[k]]));
      else reusable=false;
      if (overflow) reusable=false;
      return {...use,...extra};
    }
    signal.addEventListener('abort',stop,{once:true});
    try {
      signal.throwIfAborted();
      if (!thread) {
        send('initialize',{clientInfo:{name:'private_codex',title:'Personal Codex',version:'1.0.0'},
          capabilities:{experimentalApi:true}},1);
      } else if (results.size) {
        for (const id of results.keys()) answer(id);
      } else begin();
      while (true) {
        const {value,done}=await iterator.next();
        signal.throwIfAborted();
        if (done) throw Error('codex_exited');
        const {id,method,params:p,result:r,error}=JSON.parse(value);
        if (diagnostic) console.log(method || 'response '+id,error?.code??'',p?.item?.type??'');
        if (method && id!=null) {
          if (method!=='item/tool/call' || !turn || p?.threadId!==thread || p.turnId!==turn ||
              p.namespace || !bridge?.tools.some(tool=>tool.name===p.tool) || !p.callId || rpcs.has(p.callId))
            throw Error('unexpected_tool_request');
          rpcs.set(p.callId,{id});
          answer(p.callId);
          continue;
        }
        if (error) throw Error('rpc_error_'+id);
        if (id===1) {
          send('initialized',{});
          send('account/read',{refreshToken:false},2);
        } else if (id===2) {
          if (r?.account?.type!=='chatgpt') throw Error('login_required');
          if (catalogOnly) page(null);
          else send('thread/start',threadSettings(cwd,job?.instructions,model,job?.tools??bridge?.tools),3);
        } else if (id===6 && catalogOnly) {
          for (const entry of r.data) {
            const name=entry.model||entry.id;
            if (entry.hidden || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(name)) continue;
            const efforts=(entry.supportedReasoningEfforts??[]).map(e=>e.reasoningEffort).filter(Boolean);
            catalog.set(name,{model:name,label:entry.displayName,efforts,effort:entry.defaultReasoningEffort});
          }
          if (r.nextCursor) page(r.nextCursor);
          else return [...catalog.values()];
        } else if (id===3) {
          checkThread(r,model);
          thread=r.thread.id;
          if (!job) return;
          begin();
        } else if (id===5) startTurn();
        else if (id===4) turn=r.turn.id;
        else if (thread && p?.threadId===thread) {
          if (p.turnId && p.turnId!==turn) continue;
          if (turn && p.turnId===turn && method==='rawResponseItem/completed' && p.item?.type==='function_call') {
            const call=bridge.decode(p.item);
            if (calls.size<bridge.limit) calls.set(call.call_id,call);
            else overflow=true;
          } else if (method==='rawResponse/completed' && p.turnId===turn) {
            rawUsage=tokenCounts(p.usage);
            metrics.raw=rawUsage??usage;
            if (calls.size) {
              if (results.size) throw Error('incomplete_tool_results');
              return finish(rawUsage??usage,{calls:[...calls.values()]});
            }
          } else if (method==='thread/tokenUsage/updated' && !results.size) {
            latest=tokenCounts(p.tokenUsage?.total);
            usage=turnDelta(latest,baseline,p.tokenUsage?.last);
            metrics.raw=usage??rawUsage;
          } else if (method==='thread/compacted' ||
              (method==='item/completed' && p.item?.type==='contextCompaction')) {
            // CLI versions may emit both signals for a single compaction.
            if (method==='thread/compacted') compactNotifications++;
            else compactItems++;
            metrics.compactions=Math.max(compactItems,compactNotifications);
          } else if (method==='item/started' && p.item?.type==='agentMessage') {
            phases.set(p.item.id,p.item.phase);
          } else if (method==='item/agentMessage/delta') {
            if (current!==p.itemId) {current=p.itemId;last='';}
            last+=p.delta;
            output(p.delta,p.itemId);
          } else if (method==='item/completed' && p.item?.type==='agentMessage') {
            const text=p.item.text;
            phases.set(p.item.id,p.item.phase??phases.get(p.item.id));
            if (current!==p.item.id) output(text,p.item.id);
            else if (text.startsWith(last)) output(text.slice(last.length),p.item.id);
          } else if (method==='turn/completed' && p.turn?.id===turn) {
            if (p.turn.status!=='completed') {
              const info=p.turn.error?.codexErrorInfo;
              if (info && typeof info==='object' && Object.values(info).some(d=>d?.httpStatusCode===429))
                throw Error('rateLimitExceeded');
              throw Error(['usageLimitExceeded','contextWindowExceeded','unauthorized','rateLimitExceeded'].includes(info)
                ? info:'turn_failed');
            }
            if (results.size || rpcs.size) throw Error('incomplete_tool_results');
            if (bridge?.required) throw Error('tool_choice_unfulfilled');
            if (!size) throw Error('empty_result');
            return finish(usage?.totalTokens ? usage : rawUsage??usage);
          }
        }
      }
    } catch (err) {
      close();
      throw err;
    } finally {
      signal.removeEventListener('abort',stop);
      busy=false;
    }
  }
  return {run,close,get alive(){return !closed && child.exitCode===null && child.stdin.writable;},
    get reusable(){return reusable;}};
}
