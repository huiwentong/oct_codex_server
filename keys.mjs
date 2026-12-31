import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MODEL, listModels } from './codex.mjs';
import { ApiError, invalid } from './requests.mjs';

const digest = value => createHash('sha256').update(value,'ascii').digest();
const random = n => randomBytes(n).toString('base64url');
const unauthorized = () => new ApiError(401,'Missing or incorrect credential.',null,'invalid_api_key');

// Show four characters of the random part on each side, never a whole credential.
function keyPreview(key) {
  return /^sk-local-[A-Za-z0-9_-]{43,}$/.test(key) ? key.slice(0,13)+'****'+key.slice(-4) : null;
}
const validPreview = value => typeof value === 'string' && /^sk-local-[A-Za-z0-9_-]{4}\*{4}[A-Za-z0-9_-]{4}$/.test(value);

export function bearerCredential(req) {
  const value = req.headersDistinct.authorization;
  const match = value?.length === 1 && /^Bearer +([A-Za-z0-9_-]+)$/i.exec(value[0]);
  if (!match) throw unauthorized();
  return {hash:digest(match[1]),preview:keyPreview(match[1])};
}

function publicKey({id,model,created,preview}) {
  return {id,model,created,preview:validPreview(preview) ? preview : null};
}

// Only entries in the registry authorize inference. The management credential
// is local to the host, cannot run inference, and works with an empty registry.
export function createKeys({issuerHash,runtime,executable,address,loadModels = listModels,migration}) {
  if (!Buffer.isBuffer(issuerHash) || issuerHash.length !== 32) throw new Error('invalid_key_config');
  const file = runtime && join(runtime,'model-keys.json');
  let entries = file && existsSync(file) ? JSON.parse(readFileSync(file,'utf8')) : [];
  if (!Array.isArray(entries) || entries.some(e => !/^key_[\w-]{16}$/.test(e.id) ||
      !/^[a-z0-9._-]+$/i.test(e.model) || !/^[0-9a-f]{64}$/.test(e.hash)) ||
      new Set(entries.map(e=>e.id)).size!==entries.length ||
      new Set(entries.map(e=>e.hash)).size!==entries.length) throw new Error('invalid_key_registry');
  const invitations = new Map();
  let catalog, pending, refreshAt = 0;

  function commit(next) {
    if (file) {
      const tmp = file + '.' + random(9) + '.tmp';
      writeFileSync(tmp,JSON.stringify(next,null,2),{flag:'wx',mode:0o600,flush:true});
      renameSync(tmp,file);
    }
    entries = next;
  }

  // One-time upgrade. The host supplies a digest and a masked label only.
  // Commit before retiring the protected source. If interrupted between these
  // operations, the next start finds the same digest rather than duplicating it.
  if (migration && file) {
    const source = join(runtime,'access.dpapi');
    const retired = join(runtime,'access.dpapi.retired');
    if (existsSync(source) && !existsSync(retired)) {
      const {hash,created,preview}=migration;
      if (!/^[0-9a-f]{64}$/.test(hash) || !Number.isSafeInteger(created) || !validPreview(preview))
        throw new Error('invalid_migration');
      if (!entries.some(e=>e.hash===hash)) {
        commit([...entries,{id:'key_'+random(12),model:MODEL,created,preview,hash,
          effort:'medium',efforts:['low','medium','high','xhigh']}]);
      }
      renameSync(source,retired);
    }
  }

  function resolve(hash,preview) {
    const found = entries.find(e => timingSafeEqual(hash,Buffer.from(e.hash,'hex')));
    if (!found) throw unauthorized();
    // Older registries have only a digest. Backfill on first authenticated use.
    if (!validPreview(found.preview) && validPreview(preview)) {
      const updated = {...found,preview};
      try {
        commit(entries.map(e => e === found ? updated : e));
      } catch {
        // A read-only registry should not prevent inference. Keep the hint in memory.
        found.preview = preview;
      }
      return updated;
    }
    return found;
  }

  async function models(refresh) {
    if (refresh || !catalog || refreshAt < Date.now()) {
      pending ??= loadModels(executable).then(list => {
        if (!list.length) throw new Error('empty_model_list');
        catalog = list;
        refreshAt = Date.now() + 300000;
      }).finally(() => { pending = null; });
      await pending;
    }
    return catalog;
  }

  async function manage(req,path,hash,readBody,onRevoke,health,usage) {
    const owner = req.socket.remoteAddress === address && timingSafeEqual(hash,issuerHash);
    const token = hash.toString('hex');
    for (const [code,until] of invitations) if (until <= Date.now()) invitations.delete(code);
    if (!owner && !invitations.has(token)) throw unauthorized();
    const method = req.method;
    if (path === '/admin/models' && method === 'GET') {
      return {data:await models(true),owner:!!owner};
    }
    if (path === '/admin/keys' && method === 'POST') {
      const body = await readBody();
      if (typeof body?.model !== 'string' || Object.keys(body).length !== 1)
        invalid('model','Supply only the selected model ID.');
      const spec = (await models(false)).find(m => m.model === body.model);
      if (!spec) invalid('model','Refresh the model list and choose an available model.','model_not_found');
      // Recheck after awaits. Two simultaneous requests must not reuse an invitation.
      if (!owner && !(invitations.get(token) > Date.now())) throw unauthorized();
      const key = 'sk-local-' + random(32);
      const entry = {id:'key_'+random(12),model:spec.model,created:Math.floor(Date.now()/1000),
        effort:spec.effort,efforts:spec.efforts,hash:digest(key).toString('hex'),preview:keyPreview(key)};
      commit([...entries,entry]);
      if (!owner) invitations.delete(token);
      return {...publicKey(entry),api_key:key};
    }
    if (!owner) throw new ApiError(403,'Host administration required.',null,'permission_denied');
    if (method === 'GET' && path === '/admin/usage') {
      return usage.report(entries.map(e=>({...publicKey(e),effort:e.effort,efforts:e.efforts??[]})));
    }
    if (method === 'GET' && path === '/admin/health') return {...health(),keyCount:entries.length};
    if (method === 'POST' && path === '/admin/invitations') {
      const code = 'invite-' + random(18);
      const expires = Date.now() + 600000;
      invitations.set(digest(code).toString('hex'),expires);
      return {code,expires_at:Math.floor(expires/1000)};
    }
    if (method === 'GET' && path === '/admin/keys') return {data:entries.map(publicKey)};
    const match = /^\/admin\/keys\/(key_[\w-]{16})$/.exec(path);
    if (method === 'POST' && match) {
      const body=await readBody();
      const entry=entries.find(e=>e.id===match[1]);
      if (!entry) throw new ApiError(404,'Key not found.',null,'not_found');
      if (typeof body?.effort!=='string' || Object.keys(body).length!==1 || !entry.efforts?.includes(body.effort))
        invalid('effort','Choose an effort supported by this model.');
      const updated={...entry,effort:body.effort};
      commit(entries.map(e=>e===entry?updated:e));
      return {...publicKey(updated),effort:updated.effort};
    }
    if (method === 'DELETE' && match && entries.some(e=>e.id===match[1])) {
      commit(entries.filter(e=>e.id!==match[1]));
      onRevoke(match[1]);
      return {id:match[1],deleted:true};
    }
    throw new ApiError(404,'No such key or endpoint.',null,'not_found');
  }
  return {resolve,manage};
}
