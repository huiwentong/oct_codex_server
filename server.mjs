import { createServer } from 'node:https';
import { Readable } from 'node:stream';
import { createGunzip,createBrotliDecompress,createInflate,createZstdDecompress } from 'node:zlib';
import { compatibilityHeaders } from './compat.mjs';
import { isIPv4 } from 'node:net';
import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ask } from './codex.mjs';
import { bearerCredential, createKeys } from './keys.mjs';
import { ApiError, checkModel, parseRequest } from './requests.mjs';
import { json, id, createOutput } from './outputs.mjs';
import { createRecords } from './records.mjs';
import { createScheduler } from './scheduler.mjs';
import { createUsage } from './usage.mjs';
import { createSessions } from './sessions.mjs';

const routes = new Map([
  ['/v1/responses', 'responses'],
  ['/v1/responses/compact', 'compact'],
  ['/v1/chat/completions', 'chat'],
  ['/v1/completions', 'completions'],
]);

const decompress = new Map([['gzip',createGunzip],['br',createBrotliDecompress],['deflate',createInflate],['zstd',createZstdDecompress]]);
async function input(req, maxBytes) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
    throw new ApiError(415, 'Expected application/json.', null, 'unsupported_media_type');
  const tooLarge = new ApiError(413, 'Request body too large.', null, 'request_too_large');
  const encoding = (req.headers['content-encoding'] || 'identity').trim().toLowerCase();
  if (encoding !== 'identity' && !decompress.has(encoding))
    throw new ApiError(415,'Unsupported request encoding.',null,'unsupported_content_encoding');
  if (encoding==='identity' && maxBytes && Number(req.headers['content-length']) > maxBytes) throw tooLarge;
  // Decode incrementally so a large body doesn't need a second full binary copy.
  const decoder = new TextDecoder('utf-8', {fatal:true});
  let length = 0;
  let source = '';
  try {
    const incoming = req.iterator({destroyOnReturn:false});
    const sourceBytes = encoding==='identity' ? incoming :
      Readable.from(incoming,{objectMode:false}).compose(decompress.get(encoding)());
    for await (const chunk of sourceBytes) {
      length += chunk.length;
      if (maxBytes && length > maxBytes) throw tooLarge;
      source += decoder.decode(chunk,{stream:true});
    }
    source += decoder.decode();
    return JSON.parse(source);
  } catch (err) {
    if (err instanceof RangeError || err.code === 'ERR_STRING_TOO_LONG') throw tooLarge;
    if (encoding!=='identity' && !(err instanceof ApiError))
      throw new ApiError(400,'Invalid compressed JSON request.',null,'invalid_json');
    if (err instanceof SyntaxError || err.code === 'ERR_ENCODING_INVALID_ENCODED_DATA')
      throw new ApiError(400,'Invalid JSON in request body.',null,'invalid_json');
    throw err;
  }
}

function translateError(err, aborted) {
  if (err instanceof ApiError) return err;
  if (aborted) return new ApiError(503, 'The request was cancelled.', null, 'cancelled', 'server_error');
  if (err.message === 'model_unavailable')
    return new ApiError(404, 'Codex could not select the model bound to this key.', 'model', 'model_not_found');
  if (['usageLimitExceeded','rateLimitExceeded'].includes(err.message))
    return new ApiError(429, 'Upstream Codex rate or usage limit reached.', null, 'rate_limit_exceeded', 'rate_limit_error');
  if (err.message === 'contextWindowExceeded')
    return new ApiError(400, 'Model context limit exceeded.', null, 'context_length_exceeded');
  const reasons = new Map([
    ['login_required','Sign in to Codex with ChatGPT on the host.'],
    ['thread_isolation_failed','Unable to confirm thread isolation.'],
    ['unauthorized','The model session needs to be renewed on the host.'],
  ]);
  return new ApiError(502, reasons.get(err.message) ?? 'The model did not complete the request.', null, 'server_error', 'server_error');
}

export function clientFilter(address, additionalClients = []) {
  if (!isIPv4(address) || !Array.isArray(additionalClients) ||
      additionalClients.some(ip => typeof ip !== 'string' || !isIPv4(ip) || !ip.startsWith('192.168.')))
    throw new Error('invalid_client_address');
  const subnet = address.slice(0,address.lastIndexOf('.') + 1);
  const extra = new Set(additionalClients);
  return ip => typeof ip === 'string' && isIPv4(ip) && (ip.startsWith(subnet) || extra.has(ip));
}

export function createPersonalServer(options, infer = ask) {
  const {pfx,address,executable,additionalClients,report,maxRequestBytes = 0} = options;
  const keys = createKeys(options);
  if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes < 0) throw new Error('invalid_request_limit');
  const permitted = clientFilter(address,additionalClients);
  const records = createRecords();
  const usage=createUsage(options.runtime);
  const sessions=createSessions(options);
  const scheduler = createScheduler(options.maxConcurrent,options.maxQueued);
  const health = () => ({status:'ok',...scheduler.stats(),maxRequestBytes,inferenceTimeout:null});
  const server = createServer({
    pfx, minVersion:'TLSv1.2', handshakeTimeout:8000, maxHeaderSize:16384,
    headersTimeout:10000, requestTimeout:15000, keepAliveTimeout:5000,
  }, async (req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('x-request-id',id('req_'));
    let output, ticket, heartbeat, lease, metrics;
    const controller = new AbortController();
    try {
      const {hash,preview} = bearerCredential(req);
      const [target,query] = req.url.split('?',2);
      const path = target.endsWith('/') ? target.slice(0,-1) : target;
      const params = new URLSearchParams(query);
      const method = req.method;
      if (path.startsWith('/admin/')) {
        const result = await keys.manage(req,path,hash,() => input(req,4096),keyId => {
          records.purge(keyId);
          scheduler.revoke(keyId);
          sessions.purge(keyId);
          usage.purge(keyId);
        },()=>({...health(),idleSessions:sessions.size}),usage);
        if (!res.destroyed) json(res,200,result);
        return;
      }
      const binding = keys.resolve(hash,preview);
      const keyId = binding.id;
      const model = {id:binding.model,object:'model',created:binding.created,owned_by:'openai'};
      if (method === 'GET' && path === '/healthz')
        return json(res,200,{...health(),model:binding.model});
      if (method === 'GET' && path === '/v1/models') return json(res,200,{object:'list',data:[model]});
      if (method === 'GET' && path.startsWith('/v1/models/')) {
        checkModel(path.slice('/v1/models/'.length),binding.model);
        return json(res,200,model);
      }
      const saved = method==='POST' ? null : records.handle(method,path,params,keyId);
      if (saved) {
        if (saved.deleted) sessions.purge(keyId,saved.id);
        return json(res,200,saved);
      }
      if (params.size) throw new ApiError(400,'Unsupported query parameter.',params.keys().next().value,'unsupported_parameter');
      if (!routes.has(path)) throw new ApiError(404,'Unknown API endpoint.',null,'not_found');
      if (method !== 'POST') throw new ApiError(405,'Use POST for this endpoint.',null,'method_not_allowed');
      ticket = scheduler.admit(keyId,controller);
      res.once('close', () => { if (!res.writableFinished) controller.abort(); });
      const body=await input(req,maxRequestBytes);
      const request = parseRequest(routes.get(path),body,
        (id,item) => item ? records.item(id,keyId) : records.lookup(id,keyId),binding);
      compatibilityHeaders(res,request);
      if (res.destroyed) return;
      controller.signal.throwIfAborted();
      // No overall generation deadline. Disconnect, revocation and shutdown still cancel work.
      res.setTimeout(0);
      output = createOutput(res,request);
      if (request.stream) heartbeat = setInterval(output.keepAlive,12000).unref();
      const queuedAt=Date.now();
      const slot=scheduler.acquire(ticket);
      if (!ticket.running) res.setHeader('x-codex-queue-position',scheduler.stats().queued);
      await slot;
      controller.signal.throwIfAborted();
      if (!res.headersSent) res.setHeader('x-codex-queue-wait-ms',Date.now()-queuedAt);
      metrics={failed:true};
      if (infer===ask) lease=sessions.checkout(executable,request,keyId,body.prompt_cache_key,metrics);
      const raw=metrics.raw=await (lease ? lease.run(controller.signal,output.emit)
        : infer(executable,request.job,controller.signal,output.emit));
      if (res.destroyed) return;
      controller.signal.throwIfAborted();
      const {result,text} = output.finish(raw);
      metrics.failed=false;
      records.save(request,result,text,keyId);
      lease?.save(result,text,raw);
    } catch (err) {
      if (res.destroyed) return;
      const { status,detail } = translateError(err,controller.signal.aborted);
      if (res.headersSent) return output.fail(detail);
      if (!req.complete) { res.setHeader('Connection','close'); req.resume(); }
      if (status === 401) res.setHeader('WWW-Authenticate','Bearer');
      if (status === 429 || detail.code === 'queue_full') {
        res.setHeader('Retry-After',status === 429 ? '15' : '3');
        res.setHeader('x-codex-limit-source',status === 429 ? 'upstream' : 'local_queue');
      }
      json(res,status,{error:detail});
    } finally {
      clearInterval(heartbeat);
      lease?.release();
      if (metrics && !ticket.revoked) usage.record(ticket.keyId,metrics);
      if (ticket) scheduler.release(ticket);
    }
  });
  server.maxConnections = Math.max(20,scheduler.stats().maxConcurrent+scheduler.stats().maxQueued+6);
  server.on('connection',socket => {
    if (!permitted(socket.remoteAddress)) {
      report?.(socket.remoteAddress,'source_denied');
      socket.destroy();
    }
  });
  server.on('tlsClientError',(error,socket) => {
    if (permitted(socket.remoteAddress)) report?.(socket.remoteAddress,error.code || 'handshake_failed');
  });
  server.on('secureConnection',socket => report?.(socket.remoteAddress,'connected',socket.getProtocol()));
  server.on('close',()=>{records.close();sessions.close();});
  server.shutdown = () => {
    scheduler.shutdown();
    sessions.close();
    server.close();
    server.closeAllConnections();
  };
  return server;
}

async function main() {
  let inputData = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) inputData += chunk;
  const config = JSON.parse(inputData);
  inputData = '';
  const { address, port, additionalClients, maxRequestBytes, maxConcurrent, maxQueued,
    maxIdleSessions,sessionIdleSeconds,autoCompactTokens } = JSON.parse(readFileSync(new URL('./settings.json', import.meta.url), 'utf8'));
  if (!/^192\.168\.16\.\d{1,3}$/.test(address) || !Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error('invalid_endpoint');
  const { runtime, executable } = config;
  const ready = join(runtime, 'listening.json');
  const stop = join(runtime, 'stop');
  const server = createPersonalServer({
    pfx: Buffer.from(config.pfx, 'base64'), migration:config.migration, address, executable,
    additionalClients, maxRequestBytes, maxConcurrent, maxQueued, runtime, issuerHash:Buffer.from(config.issuerHash,'base64'),
    maxIdleSessions,sessionIdleSeconds,autoCompactTokens,
    report(ip,status,tls) {
      if (!ip || ip === address) return;
      // Only the most recent remote TLS outcome, never headers, keys or content.
      const outcome = { time:new Date().toISOString(),ip,status,tls };
      try { writeFileSync(join(runtime,'last-connection.json'),JSON.stringify(outcome)); } catch {}
    },
  });
  delete config.pfx;
  await ask(executable, null, AbortSignal.timeout(35000), () => {});
  server.listen({ host: address, port, exclusive: true }, () => {
    writeFileSync(ready, JSON.stringify({ pid: process.pid, address, port }));
    const timer = setInterval(() => {
      if (!existsSync(stop)) return;
      clearInterval(timer);
      unlinkSync(stop);
      unlinkSync(ready);
      server.shutdown();
    }, 500);
  });
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(err => {
    console.error('Startup failed:', /^[a-z_0-9]+$/.test(err.message) ? err.message : err.code || 'check_configuration');
    process.exitCode = 1;
  });
}
