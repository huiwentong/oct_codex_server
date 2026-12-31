import { ApiError } from './errors.mjs';

// Limit in-memory requests before reading bodies. Admit to the inference queue
// only after upload/validation so a slow uploader cannot occupy an inference slot.
export function createScheduler(maxConcurrent=2,maxQueued=12) {
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent<1 || maxConcurrent>32 ||
      !Number.isSafeInteger(maxQueued) || maxQueued<0 || maxQueued>256) throw new Error('invalid_queue_settings');
  const jobs = new Set();
  const waiting = [];
  let active=0;
  let closing=false;

  function stats() {
    return {busy:jobs.size>0,active,queued:waiting.length,receiving:jobs.size-active-waiting.length,
      maxConcurrent,maxQueued};
  }
  function admit(keyId,controller) {
    if (closing || jobs.size>=maxConcurrent+maxQueued)
      throw new ApiError(503,'All local inference slots and queue positions are occupied. Retry later.',
        null,'queue_full','server_error');
    const ticket={keyId,controller,running:false};
    jobs.add(ticket);
    return ticket;
  }
  function pump() {
    while (!closing && waiting.length && active<maxConcurrent) {
      const ticket=waiting.shift();
      ticket.controller.signal.removeEventListener('abort',ticket.cancel);
      ticket.running=true;
      active++;
      ticket.start();
    }
  }
  function acquire(ticket) {
    const {signal}=ticket.controller;
    signal.throwIfAborted();
    return new Promise((resolve,reject)=>{
      ticket.start=resolve;
      ticket.cancel=()=>{
        const index=waiting.indexOf(ticket);
        if (index>=0) waiting.splice(index,1);
        reject(signal.reason);
      };
      signal.addEventListener('abort',ticket.cancel,{once:true});
      waiting.push(ticket);
      pump();
    });
  }
  function release(ticket) {
    if (!jobs.delete(ticket)) return;
    if (ticket.running) active--;
    pump();
  }
  function revoke(keyId) {
    for (const ticket of jobs) if (ticket.keyId===keyId) {
      ticket.revoked=true;
      ticket.controller.abort();
    }
  }
  function shutdown() {
    closing=true;
    for (const ticket of jobs) ticket.controller.abort();
  }
  return {stats,admit,acquire,release,revoke,shutdown};
}
