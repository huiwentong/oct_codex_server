import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdtempSync, unlinkSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSessions } from './sessions.mjs';
import { parseRequest } from './requests.mjs';
import { createUsage,turnDelta,tokenCounts } from './usage.mjs';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { openCodex } from './codex.mjs';
import { createOutput } from './outputs.mjs';

const key='key_aaaaaaaaaaaaaaaa', other='key_bbbbbbbbbbbbbbbb';
const raw={inputTokens:1200,cachedInputTokens:900,outputTokens:56,reasoningOutputTokens:10,totalTokens:1256};
const user=content=>({role:'user',content});
const answer={role:'assistant',content:'answer'};
const fn=name=>({type:'function',name,parameters:{type:'object',properties:{}}});
const binding={id:key,model:'demo',effort:'medium'};
const parse=(input,options={})=>parseRequest('responses',{input,...options},null,binding);

function harness(t,opts={}) {
  const workers=[];
  function openWorker(_,settings) {
    const worker={settings,alive:true,
      run(job,signal,emit) {worker.job=job; emit('answer');return raw;},
      close(){worker.alive=false;}};
    workers.push(worker);
    return worker;
  }
  const pool=createSessions({openWorker,...opts});
  t.after(()=>pool.close());
  function acquire(req,id=key,hint) {
    const metrics={},lease=pool.checkout('fake',req,id,hint,metrics);
    const output=createOutput({writeHead(){},end(){}},req);
    return {...lease,reused:metrics.reused,finish(custom){
      const usage=custom??lease.run(AbortSignal.timeout(1000),output.emit);
      const {result,text}=output.finish(usage);
      lease.save(result,text,usage);
      lease.release();
      return result;
    }};
  }
  return {pool,acquire,workers};
}

test('weighted usage, midnight rollover, missing reports, persistence and revocation',t=>{
  const dir=mkdtempSync(join(tmpdir(),'codex-stats-')),file=join(dir,'key-usage.json');
  t.after(()=>{if(existsSync(file))unlinkSync(file);rmdirSync(dir);});
  let now=new Date(2026,0,7,23,50).getTime();
  const open=()=>createUsage(dir,()=>now);
  const stats=open();
  stats.record(key,{raw:{...raw,private:'secret',calls:[{arguments:'secret'}]}});
  stats.record(key,{raw:{...raw,inputTokens:300,cachedInputTokens:0,totalTokens:356},reused:true,compactions:1});
  stats.record(key,{failed:true});
  assert.ok(!readFileSync(file,'utf8').includes('secret'));
  const get=store=>store.report([{id:key},{id:other}]).data;
  assert.equal(get(stats)[1].total.hitRate,null);
  const a=get(open())[0].total;
  assert.deepEqual([a.requests,a.missing,a.failed,a.compactions,a.reused],[3,1,1,1,1]);
  assert.deepEqual([a.totalTokens,a.uncachedTokens,a.hitRate],[1612,600,0.6]);
  now+=3600000;
  assert.equal(get(stats)[0].today.requests,0);
  stats.record(key,{raw});
  assert.equal(get(open())[0].today.requests,1);
  assert.equal(get(open())[0].total.requests,4);
  stats.purge(key);
  assert.equal(get(open())[0].total.requests,0);
  writeFileSync(file,'damaged');
  const isolated=open();
  isolated.record(key,{raw});
  assert.equal(isolated.report([]).saved,false);
  assert.equal(readFileSync(file,'utf8'),'damaged');
});

test('reused thread accounting uses differences, reset falls back to last, missing stays unknown',()=>{
  const next=Object.fromEntries(Object.entries(raw).map(([k,n])=>[k,3*n]));
  const d=turnDelta(next,raw);
  assert.equal(d.inputTokens,2400);
  assert.equal(d.cachedInputTokens,1800);
  assert.equal(d.reasoningOutputTokens,20);
  assert.deepEqual(turnDelta(raw,next,raw),tokenCounts(raw));
  assert.equal(turnDelta(null,next,null),null);
  assert.equal(tokenCounts({...raw,cachedInputTokens:1300}),null);
});

test('Responses continuation, stable tools, incremental injection and true branch isolation',t=>{
  const {pool,workers,acquire}=harness(t);
  const tools=[fn('zeta'),fn('alpha')], first=parse('hello',{tools});
  const result=acquire(first,key,'partition').finish();
  const previous={kind:'responses',messages:[{role:'user',text:'hello'},{role:'assistant',text:'answer'}]};
  const continuation=parseRequest('responses',{previous_response_id:result.id,input:[{role:'developer',content:'new'},user('next')],
    tools:tools.toReversed()},()=>previous,binding);
  for (const [id,hint] of [[other,'partition'],[key,'different']]) {
    const rejected=acquire(continuation,id,hint);
    assert.equal(rejected.reused,false);
    rejected.release();
  }
  const a=acquire(continuation,key,'partition');
  assert.ok(a.reused);
  const fork=acquire(continuation,key,'partition');
  assert.ok(!fork.reused);
  fork.release();
  a.finish();
  assert.deepEqual(workers[0].job.history,[{role:'developer',text:'new'}]);
  assert.equal(workers[0].job.prompt,'next');
  assert.equal(pool.size,1);
  pool.purge(other);
  assert.equal(pool.size,1);
  pool.purge(key);
  assert.equal(pool.size,0);
  assert.ok(workers.every(w=>!w.alive));
});

test('full replay requires unmodified history, settings and model, same prompt alone never suffices',t=>{
  const {acquire,workers}=harness(t);
  const initial=acquire(parse('hello')).finish();
  const history=[user('hello'),...initial.output,user('follow-up')];
  for (const req of [parse('hello'),parse([user('edited'),answer,user('next')]),
      parse(history,{instructions:'new'}),parse(history,{tools:[fn('different')]}),
      parse(history,{reasoning:{effort:'high'}}),
      parseRequest('responses',{input:history},null,{...binding,model:'other'})]) {
    const lease=acquire(req);
    assert.ok(!lease.reused);
    lease.release();
  }
  const next=acquire(parse(history));
  assert.ok(next.reused);
  next.finish();
  assert.deepEqual(workers[0].job.history,[]);
});

test('Chat streaming-like full history with store false, eviction and dead-worker fallback',t=>{
  const {pool,workers,acquire}=harness(t,{maxIdleSessions:1});
  const chat=messages=>parseRequest('chat',{messages,store:false},null,binding);
  const one=acquire(chat([user('a')])).finish();
  const two=acquire(chat([user('a'),one.choices[0].message,user('b')]));
  assert.ok(two.reused);
  two.finish();
  acquire(chat([user('x')])).finish();
  assert.equal(pool.size,1);
  assert.ok(!workers[0].alive);
  workers[1].close();
  const fresh=acquire(chat([user('x'),answer,user('y')]));
  assert.ok(!fresh.reused);
  fresh.finish();
  assert.equal(workers[2].job.history.length,2);
  pool.close();
  assert.equal(pool.size,0);
});

test('only complete tool results in the right conversation can resume a blocked turn',t=>{
  const {workers,acquire}=harness(t);
  const tools=[fn('read')];
  const calls=['a','b'].map(call_id=>({type:'function_call',call_id,name:'read',arguments:'{}'}));
  const result=acquire(parse('call',{tools})).finish({...raw,calls});
  const outputs=calls.toReversed().map(c=>({type:'function_call_output',call_id:c.call_id,output:'ok'}));
  const history=[user('call'),...result.output,...outputs];
  for (const req of [parse([...history,user('different')],{tools}),parse(history,{tools:[]})]) {
    const next=acquire(req);
    assert.ok(!next.reused);
    next.release();
  }
  const matched=acquire(parse(history,{tools}));
  assert.ok(matched.reused);
  matched.finish();
  assert.deepEqual(workers[0].job.toolResults,outputs);
});

test('auto-compaction policy, store deletion, expiration, stopped and disabled reuse',t=>{
  const {pool,acquire,workers}=harness(t,{autoCompactTokens:75000});
  const reply=acquire(parse('a')).finish();
  assert.equal(workers[0].settings.autoCompactTokens,75000);
  pool.purge(key,reply.id);
  assert.equal(pool.size,0);
  acquire(parse('b',{context_management:[{type:'compaction',compact_threshold:50000}]})).finish();
  assert.equal(workers[1].settings.autoCompactTokens,50000);
  const other=harness(t,{sessionIdleSeconds:0});
  other.acquire(parse('c')).finish();
  assert.equal(other.pool.size,0);
  const off=harness(t,{maxIdleSessions:0});
  off.acquire(parse('d')).finish();
  assert.equal(off.pool.size,0);
});

test('idle TTL expires before a new request and stopped generation is not reused', t=>{
  t.mock.timers.enable({apis:['Date'],now:1000});
  const {pool,acquire,workers}=harness(t,{sessionIdleSeconds:1});
  acquire(parse('one')).finish();
  t.mock.timers.tick(1001);
  assert.equal(pool.size,0);
  assert.equal(workers[0].alive,false);
  const req=parseRequest('chat',{messages:[user('new')],stop:'wer'},null,binding);
  acquire(req).finish();
  assert.equal(pool.size,0);
});

test('parallel tool RPCs, buffered events, cancellation and token deltas on the same thread',async t=>{
  const tools=[fn('lookup')];
  const req=parse('read both',{tools});
  const alias=req.job.bridge.tools[0].name;
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),
    stderr:new PassThrough(),exitCode:null});
  child.kill=()=>{child.exitCode=1;child.stdout.end();child.emit('close');};
  child.stdin.on('end',child.kill);
  const rpcLog=[];
  const incoming=obj=>child.stdout.write(JSON.stringify(obj)+'\n');
  const signal=AbortSignal.timeout(2000);
  const note=(method,extra)=>incoming({method,params:{threadId:'t',turnId:'u',...extra}});
  const worker=openCodex('test',{autoCompactTokens:88000,launch:(_,args)=>{
    assert.ok(args.includes('model_auto_compact_token_limit=88000'));
    return child;
  }});
  t.after(()=>worker.close());
  child.stdin.on('data',line=>{
    const {id,method,params,result}=JSON.parse(line);
    rpcLog.push({method,id,result});
    if (method==='initialize') incoming({id,result:{}});
    if (method==='account/read') incoming({id,result:{account:{type:'chatgpt'}}});
    if (method==='thread/start') incoming({id,result:{...params,thread:{id:'t',ephemeral:true},sandbox:{type:'readOnly'}}});
    if (method==='turn/start') {
      incoming({id,result:{turn:{id:'u'}}});
      for (const call_id of ['a','b']) note('rawResponseItem/completed',{item:{type:'function_call',call_id,name:alias,arguments:'{}'}});
      incoming({id:71,method:'item/tool/call',params:{threadId:'t',turnId:'u',tool:alias,callId:'a'}});
      note('rawResponse/completed',{usage:raw});
      incoming({id:72,method:'item/tool/call',params:{threadId:'t',turnId:'u',tool:alias,callId:'b'}});
    }
    if (id===72) {
      note('thread/tokenUsage/updated',{tokenUsage:{total:raw,last:raw}});
      note('thread/compacted',{});
      note('item/completed',{item:{type:'contextCompaction'}});
      note('item/agentMessage/delta',{itemId:'reply',delta:'ok'});
      note('rawResponse/completed',{usage:raw});
      note('thread/tokenUsage/updated',{tokenUsage:{total:Object.fromEntries(Object.entries(raw).map(([k,v])=>[k,2*v])),last:raw}});
      note('turn/completed',{turn:{id:'u',status:'completed'}});
    }
  });
  const one=await worker.run(req.job,signal,()=>{});
  assert.equal(one.calls.length,2);
  assert.ok(!rpcLog.some(m=>m.result));
  const next=parse([user('read both'),...one.calls,
    {type:'function_call_output',call_id:'b',output:'second'},
    {type:'function_call_output',call_id:'a',output:'first'}],{tools});
  const m={};
  let text='';
  const two=await worker.run({...next.job,toolResults:next.all.slice(-2)},signal,v=>text+=v,m);
  assert.equal(text,'ok');
  assert.equal(two.totalTokens,raw.totalTokens);
  assert.equal(m.compactions,1);
  assert.deepEqual(rpcLog.filter(r=>r.result).map(r=>[r.id,r.result.contentItems[0].text]),[[71,'first'],[72,'second']]);
  assert.equal(rpcLog.filter(r=>r.method==='turn/start').length,1);
  assert.ok(!rpcLog.some(r=>r.method==='thread/inject_items'));
  await assert.rejects(worker.run(req.job,AbortSignal.abort(),()=>{}),{name:'AbortError'});
  assert.equal(worker.alive,false);
});
