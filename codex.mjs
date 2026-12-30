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

export function listModels(executable, signal = AbortSignal.timeout(35000)) {
  return runCodex(executable, null, signal, null, false, true);
}

// One child, one ephemeral thread, one turn. Never forward arbitrary RPCs.
export function ask(executable, job, signal, onText, diagnostic = false) {
  return runCodex(executable,job,signal,onText,diagnostic,false);
}

async function runCodex(executable,job,signal,onText,diagnostic,catalogOnly) {
  const model = job?.model ?? MODEL;
  const bridge = job?.bridge;
  const calls = new Map();
  const catalog = new Map();
  const cwd = mkdtempSync(join(tmpdir(), 'private-codex-'));
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(CODEX_|OPENAI_|OCT_CODEX_|RUST_LOG|NODE_OPTIONS)/i.test(key)) delete env[key];
  }
  const child = spawn(executable, [
    'app-server', '--stdio', '--forced-login-method', 'chatgpt',
    '-c', 'web_search="disabled"', '-c', 'features.hooks=false',
    '-c', 'features.apps=false', '-c', 'features.multi_agent=false',
    '-c', 'memories.use_memories=false', '-c', 'memories.generate_memories=false',
  ], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  child.stderr.resume();
  const stop = () => { if (child.exitCode === null) child.kill(); };
  signal.addEventListener('abort', stop, { once: true });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const send = (method, params, id) => child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  const page = cursor => send('model/list',{modelProvider:'openai',limit:100,includeHidden:false,cursor},6);
  let thread, turn, usage, last = '', current = '', size = 0;
  const startTurn = () => send('turn/start', {
    threadId: thread, input: job.prompt == null ? [] : [{ type: 'text', text: job.prompt }],
    effort: job.effort, environments: [], outputSchema: job.schema,
  }, 4);
  const phases = new Map();
  const output = (text,itemId) => {
    size += text.length;
    if (size > 131072) throw new Error('output_limit');
    onText(text,{itemId,phase:phases.get(itemId)});
  };
  try {
    signal.throwIfAborted();
    send('initialize', {
      clientInfo: { name: 'private_codex', title: 'Personal Codex', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    }, 1);
    for await (const line of lines) {
      signal.throwIfAborted();
      const { id, method, params: p, result: r, error } = JSON.parse(line);
      if (diagnostic) console.log(method || 'response ' + id, error?.code ?? '',p?.item?.type ?? '');
      if (method && id != null) {
        // Never execute or answer the model's RPC. Collect the response, then close this child.
        if (method !== 'item/tool/call' || !turn || p?.threadId !== thread || p.turnId !== turn ||
            p.namespace || !bridge?.tools.some(tool => tool.name === p.tool))
          throw new Error('unexpected_tool_request');
        continue;
      }
      if (error) {
        if (diagnostic) console.log(String(error.message).slice(0, 350));
        throw new Error('rpc_error_' + id);
      }
      if (id === 1) {
        send('initialized', {});
        send('account/read', { refreshToken: false }, 2);
      } else if (id === 2) {
        if (r?.account?.type !== 'chatgpt') throw new Error('login_required');
        if (catalogOnly) page(null);
        else send('thread/start', threadSettings(cwd, job?.instructions,model,bridge?.tools), 3);
      } else if (id === 6 && catalogOnly) {
        for (const entry of r.data) {
          const name = entry.model || entry.id;
          if (entry.hidden || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(name)) continue;
          const efforts = (entry.supportedReasoningEfforts ?? []).map(e => e.reasoningEffort).filter(Boolean);
          catalog.set(name,{ model:name, label:entry.displayName, efforts, effort:entry.defaultReasoningEffort });
        }
        if (r.nextCursor) page(r.nextCursor);
        else return [...catalog.values()];
      } else if (id === 3) {
        if (diagnostic) console.log({ isolation: r.isolatedDynamicTools, ephemeral: r.thread?.ephemeral,
          sandbox: r.sandbox?.type, approval: r.approvalPolicy, model: r.model, provider: r.modelProvider });
        checkThread(r,model);
        thread = r.thread.id;
        if (!job) return;
        if (job.history?.length) {
          send('thread/inject_items', { threadId: thread, items: job.history.map(bridge.historyItem) }, 5);
        } else startTurn();
      } else if (id === 5) {
        startTurn();
      } else if (id === 4) {
        turn = r.turn.id;
      } else if (thread && p?.threadId === thread) {
        if (p.turnId && turn && p.turnId !== turn) continue;
        // Read only the new turn. Raw events also include injected history and private metadata.
        if (turn && p.turnId === turn && method === 'rawResponseItem/completed' && p.item?.type === 'function_call') {
          const call = bridge.decode(p.item);
          if (calls.size < bridge.limit) calls.set(call.call_id,call);
        } else if (method === 'rawResponse/completed' && p.turnId === turn && calls.size) {
          return { ...p.usage, calls:[...calls.values()] };
        } else if (method === 'thread/tokenUsage/updated') {
          usage = p.tokenUsage?.total;
        } else if (method === 'item/started' && p.item?.type === 'agentMessage') {
          phases.set(p.item.id,p.item.phase);
        } else if (method === 'item/agentMessage/delta') {
          if (current !== p.itemId) { current = p.itemId; last = ''; }
          last += p.delta;
          output(p.delta,p.itemId);
        } else if (method === 'item/completed' && p.item?.type === 'agentMessage') {
          const text = p.item.text;
          phases.set(p.item.id,p.item.phase ?? phases.get(p.item.id));
          if (current !== p.item.id) output(text,p.item.id);
          else if (text.startsWith(last)) output(text.slice(last.length),p.item.id);
        } else if (method === 'turn/completed' && p.turn?.id === turn) {
          if (p.turn.status !== 'completed') {
            if (diagnostic) console.log(p.turn.error?.codexErrorInfo);
            const info = p.turn.error?.codexErrorInfo;
            if (info && typeof info==='object' && Object.values(info).some(detail=>detail?.httpStatusCode===429))
              throw new Error('rateLimitExceeded');
            throw new Error(['usageLimitExceeded', 'contextWindowExceeded', 'unauthorized', 'rateLimitExceeded'].includes(info)
              ? info : 'turn_failed');
          }
          if (bridge?.required) throw new Error('tool_choice_unfulfilled');
          if (!size) throw new Error('empty_result');
          return usage;
        }
      }
    }
    signal.throwIfAborted();
    throw new Error('codex_exited');
  } finally {
    signal.removeEventListener('abort', stop);
    lines.close();
    child.stdin.end();
    const timer = setTimeout(stop, 1000);
    await closed;
    clearTimeout(timer);
    // Never recurse into anything a subprocess might have left behind.
    try { rmdirSync(cwd); } catch { /* Keep nonempty temp directories. */ }
  }
}
