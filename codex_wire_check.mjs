// Smoke test of the installed Codex CLI against synthetic replies. No real
// provider credentials or model request. Only the fixed text(37) can be called.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { zstdDecompressSync,gunzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { parseRequest } from './requests.mjs';
import { createOutput } from './outputs.mjs';
import { compatibilityHeaders } from './compat.mjs';

const model = process.argv[2] ?? 'gpt-5.6-luna';
const cwd = mkdtempSync(join(tmpdir(),'codex-wire-cwd-'));
const env = {...process.env};
for (const name of Object.keys(env)) if (/CODEX|OPENAI|_PROXY|API_KEY|TOKEN|SECRET/i.test(name)) delete env[name];
env.CODEX_HOME = mkdtempSync(join(tmpdir(),'codex-wire-home-'));
const stats={inputTokens:123,outputTokens:17,totalTokens:140,cachedInputTokens:0,cacheWriteInputTokens:0,reasoningOutputTokens:0};
let requests=0, failure;
const server = createServer(async (req,res)=>{
  if (req.url!=='/v1/responses') return res.writeHead(404).end();
  try {
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    const unpack = new Map([['zstd',zstdDecompressSync],['gzip',gunzipSync]]).get(req.headers['content-encoding']);
    const raw = Buffer.concat(chunks);
    const body = JSON.parse((unpack ? unpack(raw) : raw).toString('utf8'));
    console.log('request',++requests,Object.keys(body).sort().join(','));
    const request = parseRequest('responses',body,undefined,{model});
    assert.ok(request.stream);
    compatibilityHeaders(res,request);
    const output = createOutput(res,request);
    if (requests===1) {
      const bridge=request.job.bridge;
      const spec=bridge.tools.find(t=>t.description.startsWith('Client tool functions.exec.'));
      assert.ok(spec,'Expected functions.exec in the Codex tool declarations');
      const call=bridge.decode({name:spec.name,arguments:JSON.stringify({input:'text(37)'}),call_id:'call_wire_fixture'});
      assert.equal(call.type,'custom_tool_call');
      output.emit('Testing the constant.',{itemId:'comment',phase:'commentary'});
      output.finish({...stats,calls:[call]});
    } else {
      assert.equal(requests,2);
      const result=request.all.find(m=>m.type==='custom_tool_call_output' && m.call_id==='call_wire_fixture');
      assert.ok(result && JSON.stringify(result.output).includes('37'),'Missing client tool output');
      output.emit('WIRE_',{itemId:'final',phase:'final_answer'});
      output.emit('OK',{itemId:'final',phase:'final_answer'});
      output.finish(stats);
    }
  } catch (err) {
    failure ??= err;
    if (!res.headersSent) res.writeHead(400,{'content-type':'application/json'});
    res.end(JSON.stringify({error:{message:'Wire test failed',type:'invalid_request_error'}}));
  }
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
try {
  const url='http://127.0.0.1:'+server.address().port+'/v1';
  const provider='model_providers.wire={name="wire",base_url="'+url+'",wire_api="responses",requires_openai_auth=false,supports_websockets=false,request_max_retries=0,stream_max_retries=0}';
  const cli=spawn(process.env.CODEX_PATH ?? 'codex.exe',[
    'exec','--skip-git-repo-check','--ephemeral','--sandbox','read-only','-m',model,
    '-c','model_provider="wire"','-c',provider,'-c','service_tier="fast"','-c','model_verbosity="high"',
    '-c','model_reasoning_effort="high"','-c','model_reasoning_summary="detailed"',
    'Run functions.exec with text(37) only and reply WIRE_OK. No other tools or operations.',
  ],{cwd,env,windowsHide:true,timeout:50000});
  cli.stdin.end();
  cli.stderr.resume();
  let result='';
  cli.stdout.on('data',chunk=>result+=chunk);
  const [code]=await once(cli,'close');
  if (failure) throw failure;
  assert.equal(code,0);
  assert.equal(requests,2);
  assert.ok(result.includes('WIRE_OK'));
  console.log('OK: native Codex request, SSE phases, custom tool, result replay, final answer');
} finally {
  server.close();
  server.closeAllConnections();
}
