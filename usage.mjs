import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const tokenFields = ['inputTokens','cachedInputTokens','cacheWriteInputTokens',
  'outputTokens','reasoningOutputTokens','totalTokens'];
const count = n => Number.isSafeInteger(n) && n >= 0;

export function tokenCounts(raw) {
  if (!raw) return null;
  const fields = Object.fromEntries(tokenFields.map(k=>[k,raw[k] ?? (k==='cacheWriteInputTokens'?0:null)]));
  if (!tokenFields.every(k=>count(fields[k])) || fields.cachedInputTokens>fields.inputTokens ||
      fields.reasoningOutputTokens>fields.outputTokens) return null;
  return fields;
}

// A reused thread reports lifetime totals. Never charge earlier turns again.
export function turnDelta(total, baseline, last) {
  const current=tokenCounts(total);
  if (!current) return tokenCounts(last);
  if (!baseline) return current;
  const previous=tokenCounts(baseline);
  if (!previous) return tokenCounts(last);
  return tokenCounts(Object.fromEntries(tokenFields.map(k=>[k,current[k]-previous[k]]))) ?? tokenCounts(last);
}

const counters=['requests','failed','missing','reused','compactions',...tokenFields];
const blank=()=>Object.fromEntries(counters.map(k=>[k,0]));
function day(now) {
  const dt=new Date(now);
  return [dt.getFullYear(),dt.getMonth()+1,dt.getDate()].map(n=>String(n).padStart(2,'0')).join('-');
}
function summary(row) {
  return {...row,uncachedTokens:row.inputTokens-row.cachedInputTokens,
    hitRate:row.inputTokens ? row.cachedInputTokens/row.inputTokens : null};
}

// Only key IDs, dates and counters ever reach the file. Each request is counted
// once, independently of streaming, response storage or client disconnection.
export function createUsage(runtime, clock=Date.now) {
  const file=runtime && join(runtime,'key-usage.json');
  let rows={}, since=clock(), saved=true, writable=true;
  if (file && existsSync(file)) {
    try {
      const data=JSON.parse(readFileSync(file,'utf8'));
      if (data.version!==1 || !count(data.since) || !data.rows || Array.isArray(data.rows) ||
          typeof data.rows!=='object' || Object.entries(data.rows).some(([id,row])=>
            !/^key_[\w-]{16}$/.test(id) || typeof row.day!=='string' ||
            ![row.today,row.total].every(v=>counters.every(k=>count(v[k]))))) throw Error();
      rows=data.rows;
      since=data.since;
    } catch {
      writable=saved=false; // Preserve the damaged file. Continue serving with an explicit warning.
    }
  }
  function persist() {
    if (!file || !writable) return;
    try {
      const tmp=file+'.'+randomUUID()+'.tmp';
      writeFileSync(tmp,JSON.stringify({version:1,since,rows}),{flag:'wx',flush:true,mode:0o600});
      renameSync(tmp,file);
      saved=true;
    } catch { saved=false; }
  }
  function record(id,{raw,failed,reused,compactions=0}) {
    const date=day(clock());
    const row=rows[id] ??= {day:date,today:blank(),total:blank()};
    if (row.day!==date) {row.day=date;row.today=blank();}
    const use=tokenCounts(raw);
    for (const bucket of [row.today,row.total]) {
      bucket.requests++;
      if (failed) bucket.failed++;
      if (reused) bucket.reused++;
      bucket.compactions+=compactions;
      if (use) for (const k of tokenFields) bucket[k]+=use[k];
      else bucket.missing++;
    }
    persist();
  }
  function report(keys) {
    const date=day(clock());
    return {since,date,saved,data:keys.map(key=>{
      const row=rows[key.id];
      return {...key,today:summary(row?.day===date?row.today:blank()),total:summary(row?.total??blank())};
    })};
  }
  function purge(id) {
    if (Object.hasOwn(rows,id)) {delete rows[id];persist();}
  }
  return {record,report,purge};
}
