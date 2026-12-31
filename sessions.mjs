import { createHash } from 'node:crypto';
import { openCodex } from './codex.mjs';

// Canonicalize JSON object keys, never reorder messages, arrays or tool results.
function stable(value) {
  return JSON.stringify(value,(_,v)=>v && typeof v==='object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v);
}
const digest = value => createHash('sha256').update(stable(value)).digest('hex');
function append(hash,item) {
  if (!item.role) {
    const {id,status,...call}=item;
    item=call;
  }
  hash.update(stable(item)).update('\n');
}
function replies(request,result,text,calls) {
  if (request.kind==='chat') return [...(text?[{role:'assistant',text}]:[]),...calls];
  return result.output.map(item=>item.type==='message'
    ? {role:'assistant',text:item.content[0].text,...(item.phase?{phase:item.phase}:{})}
    : item);
}

function toolResults(rest,calls) {
  if (rest.length!==calls.length) return false;
  const ids=new Set(calls);
  return rest.every(x=>['function_call_output','custom_tool_call_output'].includes(x.type)
    && ids.delete(x.call_id)) && !ids.size;
}

// Only idle workers are visible to checkout. A concurrent fork uses its own
// replay, never appends to a leased worker or waits on another conversation.
export function createSessions({maxIdleSessions=6, sessionIdleSeconds=600, autoCompactTokens=96000,
  openWorker=openCodex}={}) {
  if (!Number.isSafeInteger(maxIdleSessions) || maxIdleSessions<0 || maxIdleSessions>64 ||
      !Number.isSafeInteger(sessionIdleSeconds) || sessionIdleSeconds<0 || sessionIdleSeconds>86400 ||
      !Number.isSafeInteger(autoCompactTokens) || autoCompactTokens<0)
    throw Error('invalid_session_settings');
  const idle=new Set();
  let closed=false;
  function dispose(slot) {idle.delete(slot);slot.worker.close();}
  function sweep() {
    for (const slot of idle) if (!slot.worker.alive || slot.until<=Date.now()) dispose(slot);
  }
  const timer=setInterval(sweep,Math.min(15000,Math.max(1000,sessionIdleSeconds*1000))).unref();
  function checkout(executable,request,keyId,hint,metrics) {
    sweep();
    const {job,body,kind,all}=request;
    const eligible=maxIdleSessions>0 && sessionIdleSeconds>0 && !request.legacy &&
      ['responses','chat'].includes(kind) && !body.stop?.length;
    const tools=JSON.parse(stable(job.bridge.tools)).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
    const compact=kind==='compact'?0:(request.compactTokens ?? autoCompactTokens);
    const config=digest([keyId,kind,job.model,job.instructions,tools,job.schema,job.effort,
      job.bridge.parallel,job.bridge.required,compact,typeof hint==='string'?hint:'']);
    // A caller-supplied cache key is a partition hint, never proof of history.
    const candidates=eligible ? [...idle].filter(s=>s.keyId===keyId && s.config===config &&
      s.length<all.length && (!body.previous_response_id || body.previous_response_id===s.responseId)) : [];
    const hash=createHash('sha256');
    let match;
    if (eligible) {
      const lengths=new Set(candidates.map(s=>s.length));
      for (let i=0;i<all.length;i++) {
        append(hash,all[i]);
        if (!lengths.has(i+1)) continue;
        const prefix=hash.copy().digest('hex');
        const exact=candidates.filter(s=>s.length===i+1 && s.prefix===prefix);
        if (exact.length!==1) continue;
        const s=exact[0],rest=all.slice(s.length);
        if (s.calls.length ? toolResults(rest,s.calls) :
            rest.every(m=>m.role==='user' || m.role==='developer' || m.role==='system')) match=s;
      }
    }
    if (match) idle.delete(match);
    const worker=match?.worker ?? openWorker(executable,{autoCompactTokens:compact});
    metrics.reused=!!match;
    const pending=match?.calls.length>0;
    const nextJob={...job,tools,history:match ? job.history.slice(match.length):job.history,
      ...(pending ? {toolResults:all.slice(match.length)}:{})};
    let parked=false;
    return {
      run:(signal,emit)=>worker.run(nextJob,signal,emit,metrics),
      save(result,text,raw) {
        if (!eligible || closed || !worker.alive || worker.reusable===false) return;
        const calls=raw?.calls??[];
        if (calls.some(c=>c.type==='tool_search_call')) return;
        const output=replies(request,result,text,calls);
        if (!output.length) return;
        for (const item of output) append(hash,item);
        const slot={worker,keyId,config,responseId:result.id,length:all.length+output.length,
          prefix:hash.digest('hex'),calls:calls.map(c=>c.call_id),until:Date.now()+sessionIdleSeconds*1000};
        // An identical replay without a response ID must not select an arbitrary branch.
        while (idle.size>=maxIdleSessions) dispose(idle.values().next().value);
        idle.add(slot);
        parked=true;
      },
      release() {if (!parked) worker.close();}
    };
  }
  return {checkout, get size(){sweep();return idle.size;},
    purge(keyId,id) {for (const s of idle) if (s.keyId===keyId && (!id || id===s.responseId)) dispose(s);},
    close() {closed=true;clearInterval(timer);for (const s of idle) dispose(s);}
  };
}
