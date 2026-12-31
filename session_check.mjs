// Explicit, low-effort native smoke test. Uses only a synthetic conversation.
// Never reads a local API key or sends files, environment data or real tool calls.
import assert from 'node:assert/strict';
import { createSessions } from './sessions.mjs';
import { parseRequest } from './requests.mjs';
import { createOutput } from './outputs.mjs';
import { openCodex } from './codex.mjs';
import { tokenCounts } from './usage.mjs';

if (process.argv[2]!=='--live') throw Error('Pass --live to run three short model requests.');
const model=process.argv[3]??'gpt-5.6-luna';
const tools=[{type:'function',name:'lookup_color',description:'Get the test color. No parameters.',
  parameters:{type:'object',properties:{},additionalProperties:false}}];
const history=[], controller=new AbortController();
const timeout=setTimeout(()=>controller.abort(),120000);
const pool=createSessions({openWorker:(exe,opts)=>openCodex(exe,{...opts,diagnostic:process.argv.includes('--events')})});
async function step(n) {
  const request=parseRequest('responses',{input:history,model,tools,store:false,reasoning:{effort:'low'}},null,{model});
  const output=createOutput({writeHead(){},end(){}},request);
  const metrics={};
  const lease=pool.checkout(process.env.CODEX_PATH??'codex.exe',request,'fixture','smoke',metrics);
  try {
    assert.equal(metrics.reused,n!==1);
    const raw=await lease.run(controller.signal,output.emit);
    const {result,text}=output.finish(raw);
    lease.save(result,text,raw);
    console.log('step',n,'reused',metrics.reused,'calls',raw.calls?.length??0,'usage',tokenCounts(raw));
    assert.ok(tokenCounts(raw));
    history.push(...result.output);
    return {calls:raw.calls??[],text};
  } finally {lease.release();}
}
try {
  history.push({role:'user',content:'Call lookup_color exactly once now. Then reply only with the color from the tool.'});
  const {calls}=await step(1);
  assert.equal(calls.length,1);
  assert.equal(calls[0].name,'lookup_color');
  history.push({type:'function_call_output',call_id:calls[0].call_id,output:'PURPLE82'});
  assert.match((await step(2)).text,/PURPLE82/i);
  history.push({role:'user',content:'Repeat only the previous color from memory, no tool.'});
  assert.match((await step(3)).text,/PURPLE82/i);
  console.log('OK: native tool and user continuation on one ephemeral Codex thread');
} finally {pool.close();clearTimeout(timeout);}
