import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:https';
import { once } from 'node:events';
import { gzipSync,zstdCompressSync,brotliCompressSync,deflateSync } from 'node:zlib';
import { checkThread, MODEL, threadSettings } from './codex.mjs';
import { createPersonalServer, clientFilter } from './server.mjs';
import { parseRequest } from './requests.mjs';
import { createScheduler } from './scheduler.mjs';
import { createOutput } from './outputs.mjs';
import { bearerCredential, createKeys } from './keys.mjs';
import { createHash, randomBytes } from 'node:crypto';
const parseChat = body => parseRequest('chat',body);
test('queue cancellation frees capacity, revocation aborts only matching tickets, shutdown drains waiters',async()=>{
  const queue=createScheduler(1,2);
  const take=key=>queue.admit(key,new AbortController());
  const a=take('a'),b=take('b'),c=take('a');
  await queue.acquire(a);
  const pb=queue.acquire(b),pc=queue.acquire(c);
  assert.equal(queue.stats().queued,2);
  b.controller.abort();
  await assert.rejects(pb,{name:'AbortError'});
  queue.release(b);
  const d=take('d');
  const pd=queue.acquire(d);
  queue.revoke('a');
  await assert.rejects(pc,{name:'AbortError'});
  assert.ok(a.controller.signal.aborted && !d.controller.signal.aborted);
  queue.release(c);
  queue.release(a);
  await pd;
  const last=take('z');
  const pl=queue.acquire(last);
  queue.shutdown();
  await assert.rejects(pl,{name:'AbortError'});
  assert.ok(d.controller.signal.aborted);
  queue.release(last);queue.release(d);
  assert.equal(queue.stats().busy,false);
});

test('SSE heartbeat during a wait does not duplicate the envelope or become assistant text',()=>{
  for (const kind of ['responses','chat']) {
    const request=parseRequest(kind,{model:MODEL,stream:true,...(kind==='chat'?input:{input:'test'})});
    let data='';
    const sink={writeHead(){assert.ok(!this.headersSent);this.headersSent=true;},
      write(piece){data+=piece;},end(piece=''){data+=piece;}};
    const out=createOutput(sink,request);
    out.keepAlive();out.keepAlive();
    out.emit('hello');
    assert.equal(out.finish().text,'hello');
    assert.equal(data.match(/: keep-alive/g).length,2);
    if (kind==='responses') assert.equal(data.match(/event: response\.created/g).length,1);
    else assert.equal(data.match(/"role":"assistant"/g).length,1);
  }
});
const picture = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';

test('allow only the configured extra client outside the listening subnet', () => {
  const addr = '192.168.16.10';
  assert.equal(clientFilter(addr)('192.168.15.20'),false);
  const permit = clientFilter(addr,['192.168.15.20']);
  for (const ip of ['192.168.15.20',addr,'192.168.16.11']) assert.equal(permit(ip),true);
  for (const ip of ['192.168.15.19','192.168.15.21','192.168.160.1','10.1.2.3',undefined])
    assert.equal(permit(ip),false);
  for (const ip of ['192.168.15.0/24','*','192.168.15.256','0.0.0.0'])
    assert.throws(() => clientFilter(addr,[ip]));
  assert.ok(clientFilter(addr,['10.0.0.33'])('10.0.0.33'));
});

const input = { model:MODEL, messages: [{ role: 'user', content: '你好' }] };
const lookup = {type:'function',name:'lookup',description:'Test status',strict:true,
  parameters:{type:'object',properties:{key:{type:'string'}},required:['key'],additionalProperties:false}};
const rawTool = {type:'custom',name:'exec',format:{type:'grammar',syntax:'regex',definition:'[A-Z]+'}};
test('tool choice restricts the dynamic tool set and cannot enable server built-ins', () => {
  const body = {model:MODEL,input:'hello',tools:[lookup,rawTool,{type:'web_search'}]};
  const parse = options => parseRequest('responses',{...body,...options}).job.bridge;
  const bridge = parse({tool_choice:{type:'function',name:'lookup'},parallel_tool_calls:false});
  assert.equal(bridge.required,true);
  assert.equal(bridge.parallel,false);
  assert.equal(bridge.tools.length,1);
  assert.deepEqual(bridge.tools[0].inputSchema,lookup.parameters);
  assert.throws(()=>bridge.decode({name:'shell',call_id:'fake',arguments:'{}'}),/unexpected_tool_request/);
  assert.deepEqual(parse({tool_choice:'none'}).tools,[]);
  for (const invalid of [{tool_choice:{type:'function',name:'unknown'}},{tools:[lookup,lookup]},
    {tools:[{type:'mcp',server_url:'http://localhost'}]},{tools:[{type:'web_search'}]},
    {input:[{type:'function_call_output',call_id:'unknown',output:'test'}]}])
    assert.throws(()=>parse(invalid),{status:400});
});
test('text-only chat retains message roles and accepts long histories', () => {
  assert.equal(parseChat(input).job.prompt, '你好');
  const history = [{ role:'user',content:'Q' }, { role:'assistant',content:'A' }, ...input.messages];
  assert.deepEqual(parseChat({model:MODEL,messages:history}).job.history, [{role:'user',text:'Q'}, {role:'assistant',text:'A'}]);
  for (const body of [null, {}, { messages:[] }, { ...input, stream:'true' },
    { ...input, model:'override' }, { ...input, cwd:'C:/' }, { ...input, tools:[{type:'function'}] },
    { model:MODEL, messages:[{role:'user',content:[{type:'localImage'}]}] },
    { model:MODEL, messages:[{role:'assistant',content:''}] }]) assert.throws(() => parseChat(body));
  const messages = Array.from({length:100}, () => input.messages[0]);
  assert.equal(parseChat({model:MODEL,messages}).job.history.length,99);
  const instructions = 'x'.repeat(100000);
  assert.equal(parseRequest('responses',{model:MODEL,input:'hi',instructions}).job.instructions.length,100000);
});

test('non-user endings preserve the complete input without manufacturing a user turn', () => {
  for (const kind of ['chat','responses']) {
    for (const role of ['assistant','system','developer']) {
      const field = kind === 'chat' ? 'messages' : 'input';
      for (const prefix of [[],input.messages]) {
        const messages = [...prefix,{role,content:'last'}];
        const {job} = parseRequest(kind,{model:MODEL,[field]:messages});
        assert.equal(job.prompt,null);
        assert.deepEqual(job.history,messages.map(({role,content})=>({role,text:content})));
        const mapped = job.history.map(job.bridge.historyItem);
        assert.equal(mapped.at(-1).role,role === 'system' ? 'developer' : role);
        assert.equal(mapped.at(-1).content[0].text,'last');
      }
    }
  }
  const parse = values => parseRequest('responses',{model:MODEL,...values});
  const instructionsOnly = parse({instructions:'Reply OK',input:[]});
  assert.equal(instructionsOnly.job.prompt,null);
  assert.equal(instructionsOnly.job.instructions,'Reply OK');
  for (const items of [[],[{type:'reasoning',summary:[]}],[{type:'additional_tools',tools:[lookup]}],
    [{role:'unknown',content:'x'}],[{type:'function_call',name:'lookup',call_id:'call_1',arguments:'{}'}]])
    assert.throws(()=>parse({input:items}),{status:400});
});

test('typed history, inline text attachments and inert client-side actions',()=>{
  const file={type:'input_file',filename:'note.txt',file_data:'data:text/plain;base64,'+Buffer.from('备注').toString('base64')};
  const parse=items=>parseRequest('responses',{model:MODEL,input:items}).job;
  assert.match(parse([{role:'user',content:[file]}]).prompt,/备注/);
  assert.throws(()=>parse([{role:'user',content:[{type:'input_file',file_url:'file:///local'}]}]),{status:400});
  const history=parse([{role:'user',content:'start'},
    {type:'clock_call',call_id:'t'},{type:'clock_call_output',call_id:'t',output:'00:00'},
    {type:'shell_call',call_id:'s',action:{commands:['example']}},
    {type:'shell_call_output',call_id:'s',output:[{stdout:'result',stderr:''}]},
    {type:'apply_patch_call',call_id:'p',operation:{type:'update_file',path:'test',diff:'example'}},
    {type:'apply_patch_call_output',call_id:'p',status:'completed',output:'ok'},
    {type:'current_time_reminder',current_time:'now'},
    {type:'function_call',name:'read',call_id:'f',arguments:'{}'},
    {type:'function_call_output',call_id:'f',output:[file]}]);
  assert.deepEqual(history.bridge.tools,[]);
  const raw=history.history.map(history.bridge.historyItem);
  assert.match(raw.at(-1).output,/备注/);
  assert.deepEqual(raw.filter(item=>item.type==='function_call').map(item=>item.name),
    ['prior_clock','prior_shell','prior_apply_patch','prior_read']);
  const audio={type:'input_audio',audio_url:'data:audio/wav;base64,AAAA'};
  const audioJob=parse([{type:'function_call',name:'sound',call_id:'a',arguments:'{}'},
    {type:'function_call_output',call_id:'a',output:[audio]}]);
  assert.deepEqual(audioJob.history.at(-1).output,[audio]);
});

test('fail closed unless Codex confirms a read-only isolated ephemeral thread', () => {
  const expected = threadSettings('temp');
  assert.deepEqual(expected.environments, []);
  assert.deepEqual(expected.dynamicTools, []);
  const safe = { ...expected, thread:{ id:'test', ephemeral:true }, sandbox:{ type:'readOnly' } };
  checkThread(safe);
  assert.equal(threadSettings('temp','','model-b').model,'model-b');
  assert.throws(() => checkThread(safe,'model-b'),/model_unavailable/);
  for (const change of [{ isolatedDynamicTools:false }, { isolatedDynamicTools:undefined },
    { thread:{id:'test'} }, { sandbox:{type:'workspaceWrite'} }, { modelProvider:'other' },
    { approvalPolicy:'on-request' }]) assert.throws(() => checkThread({ ...safe, ...change }));
});

test('issuer requires host address and a separate credential, grants persist without plaintext', async t => {
  const runtime = mkdtempSync(join(tmpdir(),'codex-keys-'));
  const file = join(runtime,'model-keys.json');
  t.after(() => {
    if (existsSync(file)) unlinkSync(file);
    rmdirSync(runtime);
  });
  const address = '127.0.0.1';
  const options = {address,runtime,issuerHash:randomBytes(32),
    loadModels:async () => [{model:'model-b',effort:'low',efforts:['low','medium']}]};
  const request = {method:'POST',socket:{remoteAddress:address}};
  const read = async () => ({model:'model-b'});
  const keys = createKeys(options);
  await assert.rejects(keys.manage({...request,socket:{remoteAddress:'127.0.0.2'}},'/admin/keys',options.issuerHash,read),{status:401});
  await assert.rejects(keys.manage(request,'/admin/keys',randomBytes(32),read),{status:401});
  const item = await keys.manage(request,'/admin/keys',options.issuerHash,read);
  const hash = createHash('sha256').update(item.api_key).digest();
  const preview = item.api_key.slice(0,13)+'****'+item.api_key.slice(-4);
  assert.equal(item.preview,preview);
  assert.ok(!readFileSync(file,'utf8').includes(item.api_key));
  const reloaded = createKeys(options);
  const list = await reloaded.manage({...request,method:'GET'},'/admin/keys',options.issuerHash);
  assert.equal(list.data[0].preview,preview);
  assert.equal(list.data[0].model,item.model);
  assert.equal(reloaded.resolve(hash).model,'model-b');
  await reloaded.manage({...request,method:'DELETE'},'/admin/keys/'+item.id,options.issuerHash,null,()=>{});
  assert.throws(()=>createKeys(options).resolve(hash),{status:401});
});

test('legacy registry gains only a masked hint on authenticated use and keeps it on restart',async t=>{
  const runtime = mkdtempSync(join(tmpdir(),'codex-old-keys-'));
  const file = join(runtime,'model-keys.json');
  t.after(()=>{ if (existsSync(file)) unlinkSync(file); rmdirSync(runtime); });
  const address = '127.0.0.1';
  const options = {address,runtime,issuerHash:randomBytes(32)};
  const raw = 'sk-local-'+randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(raw).digest('hex');
  const legacy = {id:'key_0123456789abcdef',model:'older-model',created:123,hash};
  writeFileSync(file,JSON.stringify([legacy]));
  const keys = createKeys(options);
  const auth = value=>bearerCredential({headersDistinct:{authorization:['Bearer '+value]}});
  const list = k=>k.manage({method:'GET',socket:{remoteAddress:address}},'/admin/keys',options.issuerHash);
  assert.equal((await list(keys)).data[0].preview,null);
  const invalid = auth('sk-local-'+'z'.repeat(43));
  assert.throws(()=>keys.resolve(invalid.hash,invalid.preview),{status:401});
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),[legacy]);
  const good = auth(raw);
  assert.equal(keys.resolve(good.hash,good.preview).id,legacy.id);
  const preview = raw.slice(0,13)+'****'+raw.slice(-4);
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),[{...legacy,preview}]);
  assert.deepEqual((await list(createKeys(options))).data,[{id:legacy.id,model:legacy.model,created:123,preview}]);
  assert.equal(auth('invite-'+'A'.repeat(40)).preview,null);
});

test('one-time credential migration is idempotent, revocable and permits an empty registry',async t=>{
  const runtime=mkdtempSync(join(tmpdir(),'codex-key-upgrade-'));
  const file=join(runtime,'model-keys.json'),source=join(runtime,'access.dpapi'),retired=source+'.retired';
  t.after(()=>{
    for (const path of [file,source,retired]) if (existsSync(path)) unlinkSync(path);
    rmdirSync(runtime);
  });
  const token='sk-local-'+randomBytes(32).toString('hex');
  const cred=bearerCredential({headersDistinct:{authorization:['Bearer '+token]}});
  const original={id:'key_XXXXXXXXXXXXXXXX',model:'other',hash:randomBytes(32).toString('hex'),created:100};
  writeFileSync(file,JSON.stringify([original]));
  writeFileSync(source,'mock protected bytes');
  const address='127.0.0.1',issuerHash=randomBytes(32);
  const options={address,issuerHash,runtime,loadModels:async()=>[{model:MODEL,effort:'medium'}],
    migration:{hash:cred.hash.toString('hex'),preview:cred.preview,created:123}};
  const admin=(keys,method,path)=>keys.manage({method,socket:{remoteAddress:address}},path,issuerHash,
    async()=>({model:MODEL}),()=>{},()=>({status:'ok'}));
  const list=keys=>admin(keys,'GET','/admin/keys');
  const keys=createKeys(options);
  assert.equal(existsSync(source),false);
  assert.equal(existsSync(retired),true);
  assert.equal(readFileSync(file,'utf8').includes(token),false);
  const {data}=await list(keys);
  assert.equal(data.length,2);
  assert.equal(data[0].id,original.id);
  assert.equal(data[1].preview,cred.preview);
  assert.equal(data[1].model,MODEL);
  assert.equal(data[1].created,123);
  assert.match(data[1].id,/^key_[\w-]{16}$/);
  assert.equal(keys.resolve(cred.hash).id,data[1].id);
  assert.equal(parseRequest('responses',{input:'hello'},null,keys.resolve(cred.hash)).job.model,MODEL);
  assert.throws(()=>keys.resolve(issuerHash),{status:401});
  // Simulate interruption after registry commit and before source retirement.
  unlinkSync(retired);
  writeFileSync(source,'mock protected bytes');
  const retry=createKeys(options);
  assert.deepEqual((await list(retry)).data,data);
  for (const entry of data) await admin(retry,'DELETE','/admin/keys/'+entry.id);
  assert.throws(()=>retry.resolve(cred.hash),{status:401});
  const empty=createKeys(options);
  assert.deepEqual(await list(empty),{data:[]});
  assert.deepEqual(await admin(empty,'GET','/admin/health'),{status:'ok',keyCount:0});
  assert.throws(()=>empty.resolve(cred.hash),{status:401});
  const replacement=await admin(empty,'POST','/admin/keys');
  assert.notEqual(replacement.api_key,token);
  assert.deepEqual((await list(empty)).data.map(x=>x.id),[replacement.id]);
});

function certificate(name) {
  const gitSSL = 'C:/Program Files/Git/mingw64/bin/openssl.exe';
  const exe = existsSync(gitSSL) ? gitSSL : 'openssl';
  const options = { windowsHide:true, stdio:['pipe','pipe','pipe'] };
  const pem = execFileSync(exe, ['req','-x509','-newkey','rsa:2048','-nodes','-subj','/CN='+name,
    '-days','1','-addext','subjectAltName=IP:127.0.0.1','-keyout','-','-out','-'],options);
  const pfx = execFileSync(exe, ['pkcs12','-export','-passout','pass:'],{ ...options,input:pem });
  return { pfx, cert:pem.toString().match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)[0] };
}

test('offline HTTPS with a temporary server certificate and API key', async t => {
  const host = certificate('host');
  const runtime=mkdtempSync(join(tmpdir(),'codex-test-api-'));
  const registryFile=join(runtime,'model-keys.json');
  t.after(()=>{
    for (const file of [registryFile,join(runtime,'key-usage.json')]) if(existsSync(file))unlinkSync(file);
    rmdirSync(runtime);
  });
  const issuer = randomBytes(32).toString('hex');
  const owner = {authorization:'Bearer '+issuer};
  const issuerHash = createHash('sha256').update(issuer).digest();
  const loadModels = async () => [{model:MODEL,effort:'medium',efforts:['low','medium','high','xhigh']},
    {model:'model-b',effort:'low',efforts:['low','high']}];
  const stats = {inputTokens:22,outputTokens:6,totalTokens:28,cachedInputTokens:3,reasoningOutputTokens:1,cacheWriteInputTokens:5};
  let seen;
  let count = 0;
  let release;
  const started = Promise.withResolvers();
  const fake = async (_, job, signal, emit) => {
    const {prompt} = seen = job;
    count++;
    if (prompt==='phase-test') {
      emit('checking',{itemId:'one',phase:'commentary'});
      emit('final',{itemId:'two',phase:'final_answer'});
      return stats;
    }
    if (prompt==='stop-test') {emit('begin<ST');emit('OP>after');return stats;}
    if (prompt==='json-test') { emit('{"ok":');emit('true}');return stats; }
    if (prompt==='find-tool') return {...stats,calls:[job.bridge.decode({
      name:job.bridge.tools[0].name,arguments:'{"query":"test"}',call_id:'call_discovery'})]};
    if (prompt === 'call' || prompt === 'preface') {
      if (prompt === 'preface') emit('Checking');
      return {...stats,calls:job.bridge.tools.map((tool,i)=>job.bridge.decode({
        name:tool.name,arguments:i ? '{"input":"ABC"}' : '{"key":"apple"}',call_id:'call_'+i,
        internal_chat_message_metadata_passthrough:'private',
      }))};
    }
    if (prompt === 'slow-inference') {
      await new Promise((resolve,reject) => {
        const timer = setTimeout(resolve,145000);
        signal.addEventListener('abort',() => { clearTimeout(timer); reject(new Error('interrupted')); },{once:true});
      });
    }
    if (prompt === 'wait') {
      started.resolve();
      await new Promise(resolve => { release = resolve; });
    }
    if (prompt === 'secret') throw new Error('upstream confidential information');
    if (prompt === 'limited') throw new Error('rateLimitExceeded');
    emit('你好');
    if (prompt === 'failafter') throw new Error('confidential');
    emit('。');
    return stats;
  };
  const options={pfx:host.pfx,runtime,issuerHash,loadModels,address:'127.0.0.1',executable:'never'};
  const issued=await createKeys(options).manage({method:'POST',socket:{remoteAddress:'127.0.0.1'}},
    '/admin/keys',issuerHash,async()=>({model:MODEL}));
  const key=issued.api_key;
  const authorization='Bearer '+key;
  const server = createPersonalServer(options,fake);
  server.listen(0, '127.0.0.1');
  await once(server,'listening');
  t.after(() => server.shutdown());
  function send(body, route='/v1/chat/completions', headers={}, method=body ? 'POST' : 'GET', target=server) {
    return new Promise((resolve,reject) => {
      const r = request({ host:'127.0.0.1', port:target.address().port, path:route, agent:false,
        method, ca:host.cert, headers:{'content-type':'application/json',authorization,...headers} },
        res => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', chunk => { text += chunk; });
          res.on('end', () => resolve({ status:res.statusCode, text, headers:res.headers }));
          res.on('error', reject);
        });
      r.setTimeout(process.env.CODEX_LONG_TEST ? 165000 : 5000, () => r.destroy(new Error('test timeout')));
      r.on('error', reject);
      if (Array.isArray(body)) {
        for (const piece of body) r.write(piece);
        r.end();
      } else r.end(typeof body === 'string' ? body : body && JSON.stringify(body));
    });
  }
  await t.test('reject missing, incorrect and query-string keys', async () => {
    for (const header of ['', 'Basic key','Bearer invalid','Bearer ' + key + '0']) {
      const r = await send(input,'/v1/chat/completions?key='+key,{authorization:header});
      assert.equal(r.status,401);
      assert.equal(r.headers['www-authenticate'],'Bearer');
      assert.equal(JSON.parse(r.text).error.code,'invalid_api_key');
      assert.ok(!r.text.includes(key));
    }
    const noAuth = await new Promise((resolve,reject) => {
      request({host:'127.0.0.1',port:server.address().port,ca:host.cert,path:'/v1/models'},res=>{
        res.resume(); resolve(res.statusCode);
      }).on('error',reject).end();
    });
    assert.equal(noAuth,401);
    assert.equal(count,0);
  });
  await t.test('authenticated health, models and route restrictions', async () => {
    assert.equal(JSON.parse((await send(null, '/healthz')).text).status, 'ok');
    assert.equal(JSON.parse((await send(null, '/v1/models')).text).data[0].id, MODEL);
    assert.equal((await send(input, '/thread/start')).status, 404);
    assert.equal((await send({ ...input, config:{} })).status, 400);
    assert.equal((await send(input, undefined, {'content-type':'text/plain'})).status,415);
    assert.equal(JSON.parse((await send('{')).text).error.code,'invalid_json');
    assert.equal((await send(null,'/v1/models/no-such-model')).status,404);
    assert.equal(JSON.parse((await send(null,'/healthz')).text).maxRequestBytes,0);
    assert.equal(count, 0);
  });
  await t.test('gateway cache hints are never forwarded as raw data or echoed',async () => {
    const hints = {prompt_cache_key:'private-value',prompt_cache_retention:'in_memory',client_metadata:{tag:'private-tag'}};
    for (const [kind,route,data] of [
      ['responses','/v1/responses',{input:'hello',store:false}],
      ['chat','/v1/chat/completions',{messages:input.messages}],
      ['completions','/v1/completions',{prompt:'hello'}],
    ]) {
      for (const stream of [false,true]) {
        const body = {model:MODEL,...data,stream,...hints};
        const parsed = parseRequest(kind,body);
        for (const key of Object.keys(hints)) assert.ok(!Object.hasOwn(parsed.body,key));
        const reply = await send(body,route);
        assert.equal(reply.status,200,route);
        assert.ok(reply.text.includes('你好'));
        assert.ok(!reply.text.includes('private-'));
        assert.ok(!JSON.stringify(seen).includes('private-'));
      }
      const bad = await send({model:MODEL,...data,...hints,unknown_option:true},route);
      assert.equal(bad.status,400);
      assert.equal(JSON.parse(bad.text).error.param,'unknown_option');
    }
  });
  await t.test('one-use application, model routing and record isolation across individual keys',async () => {
    const post = (body,headers) => send(body,'/admin/keys',headers);
    const issue = {model:'model-b'};
    assert.equal((await post(issue,{})).status,401);
    assert.equal((await send(null,'/v1/models',owner)).status,401);
    assert.equal((await post({model:'unknown'},owner)).status,400);
    const ticket = JSON.parse((await send({},'/admin/invitations',owner)).text);
    const grant = {authorization:'Bearer '+ticket.code};
    assert.equal((await send(null,'/admin/keys',grant)).status,403);
    assert.equal(JSON.parse((await send(null,'/admin/models',grant)).text).owner,false);
    const attempts = await Promise.all([post(issue,grant),post(issue,grant)]);
    assert.deepEqual(attempts.map(x=>x.status).sort(),[200,401]);
    const a = JSON.parse(attempts.find(x=>x.status===200).text);
    const b = JSON.parse((await post(issue,owner)).text);
    assert.ok(a.api_key && b.api_key && a.api_key!==b.api_key);
    const first = {authorization:'Bearer '+a.api_key};
    const second = {authorization:'Bearer '+b.api_key};
    const registry = JSON.parse((await send(null,'/admin/keys',owner)).text);
    const listing = registry.data;
    assert.equal(listing.length,3);
    assert.ok(!listing.some(x=>x.api_key || x.hash));
    assert.equal(Object.hasOwn(registry,'primary'),false);
    assert.equal(listing[0].id,issued.id);
    assert.equal((await send(null,'/admin/health')).status,401);
    assert.equal(JSON.parse((await send(null,'/admin/health',owner)).text).keyCount,3);
    for (const item of [a,b]) {
      const entry = listing.find(row=>row.id===item.id);
      assert.equal(entry.model,issue.model);
      assert.equal(entry.preview,item.api_key.slice(0,13)+'****'+item.api_key.slice(-4));
      assert.ok(!JSON.stringify(registry).includes(item.api_key));
    }
    assert.equal((await send(null,'/admin/keys',first)).status,401);
    assert.equal((await send(null,'/admin/keys/primary',owner,'DELETE')).status,404);
    assert.equal((await post(issue,first)).status,401);
    assert.deepEqual(JSON.parse((await send(null,'/v1/models',first)).text).data.map(m=>m.id),['model-b']);
    assert.equal((await send(null,'/v1/models/'+MODEL,first)).status,404);
    assert.equal((await send(input,'/v1/chat/completions',first)).status,404);
    const chat = JSON.parse((await send({...input,...issue,store:true},'/v1/chat/completions',first)).text);
    assert.equal(chat.model,'model-b');
    assert.equal(seen.model,'model-b');
    assert.equal(seen.effort,'low');
    const adjusted = await send({ ...input,...issue,reasoning_effort:'xhigh'},'/v1/chat/completions',first);
    assert.equal(adjusted.status,200);
    assert.equal(adjusted.headers['x-codex-adjusted-parameters'],'reasoning_effort');
    assert.equal(seen.effort,'high');
    assert.equal((await send({ ...input,...issue,reasoning_effort:'unsupported'},'/v1/chat/completions',first)).status,400);
    const response = JSON.parse((await send({input:'hello'},'/v1/responses',first)).text);
    assert.equal(response.model,'model-b');
    assert.equal((await send(null,'/admin/usage',first)).status,401);
    const report=JSON.parse((await send(null,'/admin/usage',owner)).text);
    assert.ok(!JSON.stringify(report).includes(a.api_key));
    const mine=report.data.find(k=>k.id===a.id);
    assert.equal(mine.total.requests,3);
    assert.equal(mine.total.inputTokens,66);
    assert.equal(mine.today.cachedInputTokens,9);
    assert.equal(mine.today.hitRate,9/66);
    assert.equal(report.data.find(k=>k.id===b.id).total.hitRate,null);
    const pref='/admin/keys/'+a.id;
    assert.equal((await send({effort:'high'},pref,first)).status,401);
    assert.equal((await send({effort:'medium'},pref,owner)).status,400);
    assert.equal((await send({effort:'high',model:'other'},pref,owner)).status,400);
    assert.equal((await send({effort:'high'},pref,owner)).status,200);
    assert.equal((await send({input:'hello',stream:true},'/v1/responses',first)).status,200);
    assert.equal(seen.effort,'high');
    assert.equal((await send({input:'hello',reasoning:{effort:'low'}},'/v1/responses',first)).status,200);
    assert.equal(seen.effort,'low');
    const chatPath = '/v1/chat/completions/'+chat.id;
    const respPath = '/v1/responses/'+response.id;
    for (const other of [second,{}]) {
      for (const path of [chatPath,chatPath+'/messages',respPath,respPath+'/input_items'])
        assert.equal((await send(null,path,other)).status,404);
      assert.equal(JSON.parse((await send(null,'/v1/chat/completions',other)).text).data.length,0);
      assert.equal((await send(null,respPath,other,'DELETE')).status,404);
    }
    assert.equal((await send({...issue,input:'continue',previous_response_id:response.id},'/v1/responses',second)).status,404);
    const ref = {type:'item_reference',id:response.output[0].id};
    const replay = {...issue,input:[ref,{role:'user',content:'continue'}],store:false};
    assert.equal((await send(replay,'/v1/responses',second)).status,404);
    assert.equal((await send(replay,'/v1/responses',first)).status,200);
    assert.deepEqual(seen.history,[{role:'assistant',text:'你好。'}]);
    assert.equal((await send(null,respPath,first)).status,200);
    assert.equal((await send(null,'/admin/keys/'+a.id,owner,'DELETE')).status,200);
    assert.ok(!readFileSync(join(runtime,'key-usage.json'),'utf8').includes(a.id));
    assert.ok(!JSON.parse((await send(null,'/admin/usage',owner)).text).data.some(k=>k.id===a.id));
    assert.deepEqual(JSON.parse((await send(null,'/admin/keys',owner)).text).data.map(row=>row.id),[issued.id,b.id]);
    assert.equal((await send(null,'/v1/models',first)).status,401);
    assert.equal((await send(null,'/v1/models',second)).status,200);
    assert.equal((await send(null,'/v1/models')).status,200);
  });
  await t.test('HTTPS: stored and stateless continuation, SSE usage, idle eviction and key isolation',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'codex-http-reuse-'));
    const options2={...options,runtime:dir};
    const grants=createKeys(options2);
    const issue=()=>grants.manage({method:'POST',socket:{remoteAddress:options.address}},
      '/admin/keys',issuerHash,async()=>({model:MODEL}));
    const a=await issue(),b=await issue();
    const first={authorization:'Bearer '+a.api_key},second={authorization:'Bearer '+b.api_key};
    const lengths=[];
    const isolated=createPersonalServer({...options2,openWorker:()=>({
      alive:true,close(){this.alive=false;},
      run(job,signal,emit) {lengths.push(job.history.length);emit('word');return stats;}
    })});
    isolated.listen(0,'127.0.0.1');
    await once(isolated,'listening');
    const call=(body,headers=first,route='/v1/responses',method=body?'POST':'GET')=>send(body,route,headers,method,isolated);
    try {
      const initial=JSON.parse((await call({input:'a'})).text);
      const next=await call({input:'next',previous_response_id:initial.id,stream:true});
      assert.equal(next.status,200);
      const completed=next.text.split('\n').filter(l=>l.startsWith('data: ')).map(l=>JSON.parse(l.slice(6))).at(-1).response;
      assert.equal(completed.usage.total_tokens,stats.totalTokens);
      const messages=[{role:'user',content:'a'},...initial.output,{role:'user',content:'next'},...completed.output,{role:'user',content:'again'}];
      assert.equal((await call({input:messages,store:false},second)).status,200);
      assert.deepEqual(lengths,[0,0,4]);
      const report=JSON.parse((await call(null,owner,'/admin/usage')).text);
      assert.equal(report.data[0].total.requests,2);
      assert.equal(report.data[0].total.reused,1);
      assert.equal(report.data[1].total.reused,0);
      assert.equal(report.data[0].total.totalTokens,2*stats.totalTokens);
      const idle=async()=>JSON.parse((await call(null,owner,'/admin/health')).text).idleSessions;
      assert.equal(await idle(),2);
      assert.equal((await call(null,first,'/v1/responses/'+completed.id,'DELETE')).status,200);
      assert.equal(await idle(),1);
      assert.equal((await call(null,owner,'/admin/keys/'+b.id,'DELETE')).status,200);
      assert.equal(await idle(),0);
    } finally {
      isolated.shutdown();
      for (const f of ['key-usage.json','model-keys.json']) if (existsSync(join(dir,f))) unlinkSync(join(dir,f));
      rmdirSync(dir);
    }
  });
  await t.test('12 MiB of actual UTF-8 text reaches inference intact on all text endpoints', async () => {
    const large = '汉'.repeat(4 * 1024 * 1024);
    assert.equal(Buffer.byteLength(large),12 * 1024 * 1024);
    const chat = { model:MODEL, messages:[{role:'user',content:large}] };
    assert.equal((await send(chat)).status,200);
    assert.ok(seen.prompt === large);
    const data = Buffer.from(JSON.stringify({model:MODEL,input:large,store:false}));
    const split = data.indexOf('汉') + 1;
    const chunks = [data.subarray(0,split),data.subarray(split)];
    assert.equal((await send(chunks,'/v1/responses')).status,200);
    assert.ok(seen.prompt === large);
    assert.equal((await send({model:MODEL,prompt:large},'/v1/completions')).status,200);
    assert.ok(seen.prompt === large);
  });
  await t.test('an optional positive cap counts UTF-8 bytes for fixed and chunked requests', async () => {
    const body = JSON.stringify(input);
    const limited = createPersonalServer({
      ...options,maxRequestBytes:Buffer.byteLength(body)
    },fake);
    limited.listen(0,'127.0.0.1');
    await once(limited,'listening');
    try {
      const post = payload => send(payload,undefined,{},'POST',limited);
      assert.equal((await post(body)).status,200);
      assert.equal((await post(body+' ')).status,413);
      assert.equal((await post([body,' '])).status,413);
      assert.equal((await post([body])).status,200);
    } finally { limited.shutdown(); }
  });
  await t.test('Responses retains mixed content in order, including input[3].content[2] and cached images',async () => {
    const route = '/v1/responses';
    const image = {type:'input_image',image_url:picture,detail:'high'};
    const parts = [{type:'input_text',text:'before'},{type:'input_text',text:'middle'},image,
      {type:'input_text',text:'after'},{...image,detail:'original'}];
    const items = [0,1,2].map(i=>({role:'developer',content:'context '+i}));
    items.push({role:'user',content:parts});
    const first = await send({model:MODEL,input:items},route);
    assert.equal(first.status,200);
    assert.equal(seen.prompt,null);
    assert.deepEqual(seen.history.map(seen.bridge.historyItem).at(-1).content,parts);
    const id = JSON.parse(first.text).id;
    const rows = JSON.parse((await send(null,route+'/'+id+'/input_items')).text).data;
    assert.deepEqual(rows[0].content,parts);
    const next = await send({model:MODEL,previous_response_id:id,input:'what was in the image?',stream:true,store:false},route);
    assert.equal(next.status,200);
    assert.ok(next.text.includes('response.completed'));
    assert.deepEqual(seen.history[3].content,parts);
    assert.equal((await send({model:MODEL,input:[{role:'user',content:[image]}],store:false},route)).status,200);
    assert.deepEqual(seen.history[0].content,[image]);
  });
  await t.test('image results work for functions, custom tools and Chat image_url parts',async () => {
    const route = '/v1/responses';
    const image = {type:'input_image',image_url:picture,detail:'auto'};
    const output = [{type:'input_text',text:'capture'},image];
    for (const type of ['function_call','custom_tool_call']) {
      const call = {type,call_id:'call_img',name:'capture',...(type === 'function_call' ? {arguments:'{}'} : {input:'frame'})};
      const history = Array.from({length:46},()=>({role:'user',content:'context'}));
      const res = await send({model:MODEL,input:[...history,call,{type:type+'_output',call_id:call.call_id,output}]},route);
      assert.equal(res.status,200);
      assert.deepEqual(seen.history.map(seen.bridge.historyItem)[47],{type:'function_call_output',call_id:call.call_id,output});
      const rows = JSON.parse((await send(null,route+'/'+JSON.parse(res.text).id+'/input_items')).text).data;
      assert.deepEqual(rows[0].output,output);
    }
    const messages = [{role:'user',content:[{type:'text',text:'Identify'},{type:'image_url',image_url:{url:picture,detail:'low'}}]}];
    assert.equal((await send({model:MODEL,messages})).status,200);
    assert.deepEqual(seen.history[0].content,[{type:'input_text',text:'Identify'},{...image,detail:'low'}]);
    messages.push({role:'assistant',tool_calls:[{type:'function',id:'c',function:{name:'capture',arguments:'{}'}}]},
      {role:'tool',tool_call_id:'c',content:[{type:'image_url',image_url:{url:picture}}]});
    assert.equal((await send({model:MODEL,messages})).status,200);
    assert.deepEqual(seen.history.at(-1).output,[image]);
  });
  await t.test('invalid and host-local image references fail before inference',async () => {
    const before = count;
    for (const image_url of ['file:///C:/private.png','C:\\test.png','https://127.0.0.1/test','http://localhost',
      'https://a:b@example.org/p.png','data:text/html;base64,abcd','data:image/png;base64,*!','']) {
      const pic = {type:'input_image',image_url};
      const res = await send({model:MODEL,input:[{role:'user',content:[pic]}]},'/v1/responses');
      assert.equal(res.status,400);
      assert.equal(JSON.parse(res.text).error.param,'input[0].content[0].image_url');
    }
    assert.equal(count,before);
    const image = {type:'input_image',image_url:'https://cdn.example.org/image.png'};
    const parsed = parseRequest('responses',{model:MODEL,input:[{role:'user',content:[image]}]});
    assert.equal(parsed.job.history[0].content[0].image_url,image.image_url);
  });
  await t.test('Responses and Chat accept trailing context, streamed or replayed from storage',async () => {
    const route = '/v1/responses';
    const messages = [
      {role:'user',content:'question'},
      {type:'message',role:'assistant',phase:'commentary',content:[{type:'output_text',text:'working'}]},
      {role:'developer',content:'Be brief.'},
      {type:'reasoning',summary:[]},
      {type:'additional_tools',tools:[lookup]},
    ];
    const first = await send({model:MODEL,input:messages,stream:true,prompt_cache_key:'test'},route);
    assert.equal(first.status,200);
    const events = first.text.trim().split('\n\n').map(e=>JSON.parse(e.split('\n')[1].slice(6)));
    assert.equal(events.at(-1).type,'response.completed');
    const result = events.at(-1).response;
    assert.equal(seen.prompt,null);
    assert.equal(seen.bridge.tools.length,1);
    assert.equal(seen.history.map(seen.bridge.historyItem)[1].phase,'commentary');
    const rows = JSON.parse((await send(null,route+'/'+result.id+'/input_items?order=asc')).text).data;
    assert.deepEqual(rows.map(r=>r.role),['user','assistant','developer']);
    assert.equal(rows[1].phase,'commentary');
    const follow = {model:MODEL,previous_response_id:result.id,store:false};
    assert.equal((await send({...follow,input:[{role:'system',content:'A new instruction.'}]},route)).status,200);
    assert.deepEqual(seen.history.map(i=>i.role),['user','assistant','developer','assistant','system']);
    assert.equal(seen.prompt,null);
    assert.equal((await send({...follow,input:[]},route)).status,200);
    assert.equal(seen.history.length,4);
    assert.equal((await send({...follow,input:[{type:'reasoning',summary:[]}]},route)).status,200);
    const answer = JSON.parse((await send(input)).text).choices[0].message;
    const chat = await send({...input,messages:[...input.messages,answer]});
    assert.equal(chat.status,200);
    assert.equal(seen.prompt,null);
    assert.deepEqual(seen.history.at(-1),{role:'assistant',text:answer.content});
  });
  await t.test('Responses tools, cached continuation and output validation',async () => {
    const route = '/v1/responses';
    const first = await send({model:MODEL,input:'call',tools:[lookup],tool_choice:'required',
      prompt_cache_key:'private-key',client_metadata:{tag:'private-tag'},include:['reasoning.encrypted_content']},route);
    assert.equal(first.status,200);
    assert.ok(!first.text.includes('private'));
    const item = JSON.parse(first.text);
    assert.equal(item.output.length,1);
    const call = item.output[0];
    assert.equal(call.type,'function_call');
    assert.equal(call.name,'lookup');
    assert.deepEqual(JSON.parse(call.arguments),{key:'apple'});
    const out = {type:'function_call_output',call_id:call.call_id,output:[{type:'input_text',text:'OK'}]};
    const next = {model:MODEL,input:[out],previous_response_id:item.id};
    for (const bad of [{...out,call_id:'other'},{...out,type:'custom_tool_call_output'}])
      assert.equal((await send({...next,input:[bad]},route)).status,400);
    const reply = JSON.parse((await send(next,route)).text);
    assert.equal(reply.output[0].content[0].text,'你好。');
    assert.equal(seen.history.at(-2).call_id,call.call_id);
    assert.equal(seen.history.at(-1).output,'OK');
    assert.equal(seen.prompt,null);
    const appended = await send({...next,input:[out,{role:'developer',content:'Answer briefly.'}]},route);
    assert.equal(appended.status,200);
    assert.equal(seen.prompt,null);
    assert.equal(seen.history.at(-2).output,'OK');
    assert.equal(seen.history.at(-1).role,'developer');
    const rows = JSON.parse((await send(null,route+'/'+reply.id+'/input_items?order=asc')).text).data;
    assert.deepEqual(rows.map(r=>r.type),['message','function_call','function_call_output']);
  });
  await t.test('Codex inline tools, custom calls, parallel SSE and full replay',async () => {
    const route = '/v1/responses';
    const inline = {type:'additional_tools',role:'developer',tools:[lookup,{type:'namespace',name:'functions',tools:[rawTool]}]};
    const body = {model:MODEL,input:[inline,{role:'user',content:'preface'}],store:false,parallel_tool_calls:true,
      stream:true,text:{verbosity:'low'},reasoning:{context:'all_turns',summary:'auto'}};
    const sse = await send(body,route);
    assert.equal(sse.status,200);
    const events = sse.text.trim().split('\n\n').map(e=>JSON.parse(e.split('\n')[1].slice(6)));
    assert.ok(events.every((e,i)=>e.sequence_number===i));
    const output = events.at(-1).response.output;
    assert.deepEqual(output.map(i=>i.type),['message','function_call','custom_tool_call']);
    assert.equal(output[2].namespace,'functions');
    assert.equal(events.find(e=>e.type==='response.custom_tool_call_input.delta').delta,'ABC');
    assert.equal(events.find(e=>e.type==='response.function_call_arguments.done').arguments,output[1].arguments);
    assert.deepEqual(events.filter(e=>e.type==='response.output_item.done').map(e=>e.item),output);
    const results = output.slice(1).map(c=>({type:c.type+'_output',call_id:c.call_id,output:'done'}));
    const replay = await send({...body,stream:false,input:[...body.input,...output,...results]},route);
    assert.equal(replay.status,200);
    const raw = seen.history.map(seen.bridge.historyItem);
    assert.equal(raw.at(-3).name,seen.bridge.tools[1].name);
    assert.equal(raw.at(-3).arguments,'{"input":"ABC"}');
    assert.equal(raw.at(-1).call_id,'call_1');
    const only = await send({...body,input:[inline,{role:'user',content:'call'}]},route);
    assert.ok(!only.text.includes('response.output_text'));
  });
  await t.test('Chat tool calls, stream and role tool replay',async () => {
    const body = {model:MODEL,messages:[{role:'user',content:'call'}],tools:[{type:'function',function:lookup}]};
    const first = JSON.parse((await send(body)).text).choices[0];
    assert.equal(first.finish_reason,'tool_calls');
    assert.equal(first.message.content,null);
    const call = first.message.tool_calls[0];
    assert.equal(call.function.name,'lookup');
    const next = await send({...body,messages:[...body.messages,first.message,{role:'tool',tool_call_id:call.id,content:'OK'}]});
    assert.equal(next.status,200);
    assert.equal(seen.history.at(-1).output,'OK');
    const sse = await send({...body,stream:true});
    const chunks = sse.text.trim().split('\n\n').slice(0,-1).map(c=>JSON.parse(c.slice(6)).choices[0]);
    assert.equal(chunks[1].delta.tool_calls[0].function.arguments,call.function.arguments);
    assert.equal(chunks.at(-1).finish_reason,'tool_calls');
  });
  await t.test('JSON and SSE include only the final reply', async () => {
    const plain = await send(input);
    assert.equal(JSON.parse(plain.text).choices[0].message.content, '你好。');
    const sse = await send({ ...input,stream:true });
    assert.ok(sse.text.endsWith('data: [DONE]\n\n'));
    const chunks = sse.text.trim().split('\n\n').slice(0,-1).map(s => JSON.parse(s.slice(6)).choices[0]);
    assert.equal(chunks.map(c => c.delta.content || '').join(''), '你好。');
    assert.equal(chunks.at(-1).finish_reason, 'stop');
  });
  await t.test('Responses events, typed history, usage, retrieve and delete', async () => {
    const route = '/v1/responses';
    const body = {model:MODEL,input:[{role:'user',content:[{type:'input_text',text:'hi'}]}],
      instructions:'Be concise.',stream:true,reasoning:{effort:'low'}};
    const r = await send(body,route);
    assert.match(r.headers['x-request-id'],/^req_/);
    const events = r.text.trim().split('\n\n').map(raw => {
      const [type,data] = raw.split('\n');
      const event = JSON.parse(data.slice(6));
      assert.equal(type,'event: ' + event.type);
      return event;
    });
    assert.deepEqual(events.map(e=>e.type), ['created','in_progress','output_item.added','content_part.added',
      'output_text.delta','output_text.delta','output_text.done','content_part.done','output_item.done','completed'].map(s=>'response.'+s));
    assert.ok(events.every((e,i)=>e.sequence_number===i));
    const result = events.at(-1).response;
    assert.equal(result.output[0].content[0].text,'你好。');
    assert.deepEqual(result.usage.input_tokens_details,{cached_tokens:3,cache_write_tokens:5});
    assert.equal(seen.instructions,'Be concise.');
    assert.equal(seen.effort,'low');
    const url = route+'/'+result.id;
    assert.deepEqual(JSON.parse((await send(null,url)).text),result);
    const items = JSON.parse((await send(null,url+'/input_items')).text);
    assert.deepEqual(items.data[0].content,[{type:'input_text',text:'hi'}]);
    const next = {model:MODEL,input:'bye',previous_response_id:result.id,store:false};
    const follow = JSON.parse((await send(next,route)).text);
    assert.equal(seen.instructions,'');
    assert.deepEqual(seen.history,[{role:'user',text:'hi'},{role:'assistant',text:'你好。'}]);
    assert.equal((await send(null,route+'/'+follow.id)).status,404);
    assert.equal(JSON.parse((await send(null,url,{},'DELETE')).text).deleted,true);
    assert.equal((await send(next,route)).status,404);
  });
  await t.test('stored chats support listing, pagination, input messages and deletion', async () => {
    const route = '/v1/chat/completions';
    const stored = { ...input,store:true,metadata:{group:'alpha'} };
    const first = JSON.parse((await send(stored)).text);
    const second = JSON.parse((await send(stored)).text);
    const q = route+'?limit=1&metadata%5Bgroup%5D=alpha';
    const list = JSON.parse((await send(null,q)).text);
    assert.equal(list.first_id,first.id);
    assert.ok(list.has_more);
    assert.equal(JSON.parse((await send(null,q+'&after='+first.id)).text).last_id,second.id);
    assert.equal(JSON.parse((await send(null,route+'/'+first.id+'/messages')).text).data[0].role,'user');
    assert.equal((await send(null,route+'/'+first.id+'/messages',{},'DELETE')).status,404);
    assert.equal(JSON.parse((await send(null,route+'/'+first.id,{},'DELETE')).text).object,'chat.completion.deleted');
    assert.equal((await send(null,route+'/'+first.id)).status,404);
  });
  await t.test('Chat SSE final usage, typed content and strict output schema', async () => {
    const schema = {type:'object',properties:{},additionalProperties:false};
    const chunks = (await send({...input,stream:true,stream_options:{include_usage:true},
      response_format:{type:'json_schema',json_schema:{name:'item',strict:true,schema}},
      messages:[{role:'user',content:[{type:'text',text:'hello'}]}]})).text.trim().split('\n\n').slice(0,-1)
      .map(raw=>JSON.parse(raw.slice(6)));
    assert.equal(seen.prompt,'hello');
    assert.deepEqual(seen.schema,schema);
    assert.ok(chunks.slice(0,-1).every(c=>c.usage===null));
    assert.deepEqual(chunks.at(-1).choices,[]);
    assert.equal(chunks.at(-1).usage.total_tokens,28);
  });
  await t.test('four request encodings, decoded limit and bad compressed input',async()=>{
    const bytes=Buffer.from(JSON.stringify(input));
    for (const [name,compress] of [['zstd',zstdCompressSync],['gzip',gzipSync],['br',brotliCompressSync],['deflate',deflateSync]]) {
      const r=await send([compress(bytes)],'/v1/chat/completions/',{'content-encoding':name});
      assert.equal(r.status,200,name);
      assert.equal(seen.prompt,'你好');
    }
    assert.equal((await send(['bad'],undefined,{'content-encoding':'gzip'})).status,400);
    assert.equal((await send(input,undefined,{'content-encoding':'other'})).status,415);
    const limited=createPersonalServer({...options,maxRequestBytes:32},fake);
    limited.listen(0,'127.0.0.1');
    await once(limited,'listening');
    try {assert.equal((await send([gzipSync(bytes)],undefined,{'content-encoding':'gzip'},'POST',limited)).status,413);}
    finally {limited.shutdown();}
  });
  await t.test('Codex fast mode, provider hints, typed history and distinct phase events',async()=>{
    const data={model:MODEL,service_tier:'priority',stream:true,store:true,
      input:[{type:'message',role:'assistant',status:'incomplete',phase:'commentary',
        content:[{type:'output_text',text:'partial',annotations:[{type:'url_citation'}]}]},
        {type:'message',role:'user',content:[{type:'input_text',text:'phase-test',prompt_cache_breakpoint:{mode:'explicit'}}]}],
      reasoning:{effort:'xhigh',summary:'detailed',context:'all_turns'},text:{verbosity:'high'},
      prompt_cache_options:{mode:'auto'},include:['reasoning.encrypted_content','web_search_call.action.sources'],
      stream_options:{include_usage:true,include_obfuscation:true},max_output_tokens:2048,
      context_management:[{type:'compaction',compact_threshold:64000}],safety_identifier:'external-id'};
    const res=await send(data,'/v1/responses');
    assert.equal(res.status,200);
    assert.match(res.headers['x-codex-ignored-parameters'],/service_tier/);
    assert.doesNotMatch(res.text,/external-id/);
    assert.match(res.headers['x-codex-adjusted-parameters'],/max_output_tokens/);
    const events=res.text.trim().split('\n\n').map(e=>JSON.parse(e.split('\n')[1].slice(6)));
    const outputs=events.at(-1).response.output;
    assert.deepEqual(outputs.map(e=>e.phase),['commentary','final_answer']);
    assert.deepEqual(events.filter(e=>e.type==='response.output_item.done').map(e=>e.item),outputs);
    assert.deepEqual(events.filter(e=>e.type==='response.output_text.delta').map(e=>e.output_index),[0,1]);
    assert.ok(events.every((e,i)=>e.sequence_number===i));
    const saved=events.at(-1).response;
    assert.equal((await send({model:MODEL,input:'again',previous_response_id:saved.id},'/v1/responses')).status,200);
    assert.deepEqual(seen.history.slice(-2).map(e=>e.phase),['commentary','final_answer']);
  });
  await t.test('tool search, repeated declarations, configured tool subset and replay',async()=>{
    const tools=[{type:'tool_search',execution:'client'}];
    const body={model:MODEL,tools,input:'find-tool',tool_choice:{type:'tool_search'}};
    const response=JSON.parse((await send(body,'/v1/responses')).text);
    assert.equal(response.output[0].type,'tool_search_call');
    assert.deepEqual(response.output[0].arguments,{query:'test'});
    const next={model:MODEL,previous_response_id:response.id,tools:[...tools,lookup],
      tool_choice:{type:'allowed_tools',mode:'required',tools:[{type:'function',name:'lookup'}]},
      input:[{type:'tool_search_output',call_id:'call_discovery',execution:'client',tools:[lookup]},
        {type:'additional_tools',tools:[lookup]},{type:'configuration_update',tools:[lookup]}]};
    assert.equal((await send(next,'/v1/responses')).status,200);
    assert.equal(seen.bridge.required,true);
    assert.equal(seen.bridge.tools.length,1);
    assert.match(seen.bridge.tools[0].name,/lookup/);
    const wire=seen.history.map(seen.bridge.historyItem);
    assert.equal(wire.at(-1).call_id,'call_discovery');
    assert.equal(wire.at(-1).type,'function_call_output');
  });
  await t.test('compact responses can be replayed, JSON objects and stop strings across deltas',async()=>{
    const result=JSON.parse((await send({model:MODEL,input:'history'},'/v1/responses/compact')).text);
    assert.equal(result.object,'response.compaction');
    assert.equal(result.usage.total_tokens,28);
    assert.equal((await send({model:MODEL,input:[...result.output,{role:'user',content:'next'}]},'/v1/responses')).status,200);
    assert.equal(seen.history[0].text,'你好。');
    const obj=await send({model:MODEL,input:'json-test',text:{format:{type:'json_object'}}},'/v1/responses');
    assert.deepEqual(JSON.parse(JSON.parse(obj.text).output[0].content[0].text),{ok:true});
    for (const stream of [false,true]) {
      const reply=await send({model:MODEL,messages:[{role:'user',content:'stop-test'}],stop:['<STOP>'],stream});
      assert.equal(reply.status,200);
      assert.ok(reply.text.includes('begin') && !reply.text.includes('<ST') && !reply.text.includes('after'));
    }
  });
  await t.test('legacy Chat function_call and corresponding function result, plus relaxed JSON schema',async()=>{
    const body={model:MODEL,messages:[{role:'user',content:'call'}],functions:[lookup],function_call:{name:'lookup'}};
    const first=JSON.parse((await send(body)).text).choices[0];
    assert.equal(first.finish_reason,'function_call');
    assert.equal(first.message.function_call.name,'lookup');
    const follow=await send({...body,function_call:'none',messages:[...body.messages,first.message,
      {role:'function',name:'lookup',content:'value'}]});
    assert.equal(follow.status,200);
    assert.equal(seen.history.at(-1).output,'value');
    assert.equal(seen.bridge.tools.length,0);
    const format={type:'json_schema',name:'test',schema:{type:'object',properties:{ok:{type:'boolean'}}}};
    const json=await send({model:MODEL,input:'json-test',text:{format}},'/v1/responses');
    assert.equal(json.headers['x-codex-adjusted-parameters'],'text.format');
    assert.equal(JSON.parse(json.text).output[0].content[0].text,'{"ok":true}');
  });
  await t.test('legacy text completions and model-specific errors', async () => {
    const body = {model:MODEL,prompt:'hello'};
    const r = JSON.parse((await send(body,'/v1/completions')).text);
    assert.equal(r.object,'text_completion');
    assert.equal(r.choices[0].text,'你好。');
    const valid = await send({...input,temperature:0.3});
    assert.equal(valid.status,200);
    assert.equal(valid.headers['x-codex-ignored-parameters'],'temperature');
    const error = JSON.parse((await send({...input,temperature:3})).text).error;
    assert.deepEqual(Object.keys(error).sort(),['code','message','param','type']);
    assert.equal(error.param,'temperature');
    const bad = await send({model:MODEL,input:'failafter',stream:true},'/v1/responses');
    assert.ok(bad.text.includes('event: response.failed'));
    assert.ok(!bad.text.includes('confidential') && !bad.text.includes('event: response.completed'));
  });
  await t.test('queue is FIFO, reports depth, distinguishes local saturation from upstream throttling',async()=>{
    const hold=Promise.withResolvers(),calls=[];
    const local=createPersonalServer({...options,maxConcurrent:2,maxQueued:2},
      async(_,job,signal,emit)=>{
        calls.push(job.prompt);
        if (job.prompt.startsWith('hold')) await hold.promise;
        emit(job.prompt);
        return stats;
      });
    local.listen(0,'127.0.0.1');
    await once(local,'listening');
    const run=prompt=>send({model:MODEL,prompt},'/v1/completions',{},'POST',local);
    async function waitFor(active,queued) {
      for (let i=0;i<50;i++) {
        const health=JSON.parse((await send(null,'/healthz',{},'GET',local)).text);
        if (health.active===active && health.queued===queued) return;
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      assert.fail('Queue state not reached');
    }
    try {
      const a=run('hold-A'),b=run('hold-B');
      await waitFor(2,0);
      const c=run('third');
      await waitFor(2,1);
      const d=run('fourth');
      await waitFor(2,2);
      const full=await run('overflow');
      assert.equal(full.status,503);
      assert.equal(JSON.parse(full.text).error.code,'queue_full');
      assert.equal(full.headers['x-codex-limit-source'],'local_queue');
      hold.resolve();
      const results=await Promise.all([a,b,c,d]);
      assert.ok(results.every(result=>result.status===200));
      assert.deepEqual(calls.slice(2),['third','fourth']);
      assert.equal(results[3].headers['x-codex-queue-position'],'2');
      await waitFor(0,0);
    } finally {hold.resolve();local.shutdown();}
    const limited=await send({model:MODEL,input:'limited'},'/v1/responses');
    assert.equal(limited.status,429);
    assert.equal(limited.headers['x-codex-limit-source'],'upstream');
    assert.equal(JSON.parse(limited.text).error.code,'rate_limit_exceeded');
  });
  await t.test('two simultaneous requests complete, and upstream errors stay private', async () => {
    const first = send({model:MODEL,messages:[{role:'user',content:'wait'}]});
    await started.promise;
    try { assert.equal((await send(input)).status, 200); }
    finally { release(); }
    assert.equal((await first).status, 200);
    const bad = await send({model:MODEL,messages:[{role:'user',content:'secret'}]});
    assert.equal(bad.status, 502);
    assert.ok(!bad.text.includes('confidential'));
    assert.equal((await send(input)).status, 200);
  });
  if (process.env.CODEX_LONG_TEST) await t.test('a 145-second inference finishes without a deadline',async () => {
    const start = Date.now();
    const reply = await send({model:MODEL,input:'slow-inference',store:false},'/v1/responses');
    assert.ok(Date.now() - start > 140000);
    assert.equal(reply.status,200);
    assert.equal(JSON.parse(reply.text).status,'completed');
  });
});
