import { ApiError, invalid } from './requests.mjs';
import { id } from './outputs.mjs';

function page(rows, params, descending, filter = false) {
  const limit = params.get('limit') ?? '20';
  if (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 100)
    invalid('limit', 'Expected an integer from 1 to 100.');
  const order = params.get('order') ?? (descending ? 'desc' : 'asc');
  if (!['asc','desc'].includes(order)) invalid('order', 'Expected asc or desc.');
  for (const [key,value] of params) {
    if (['limit','order','after'].includes(key)) continue;
    if (filter && key === 'model') rows = rows.filter(row => row.model === value);
    else if (filter && /^metadata\[[^\]]+\]$/.test(key))
      rows = rows.filter(row => row.metadata?.[key.slice(9,-1)] === value);
    else invalid(key, 'Unsupported query parameter.', 'unsupported_parameter');
  }
  if (order === 'desc') rows.reverse();
  if (params.has('after')) {
    const i = rows.findIndex(row => row.id === params.get('after'));
    if (i === -1) invalid('after', 'Unknown cursor.');
    rows = rows.slice(i + 1);
  }
  const data = rows.slice(0,Number(limit));
  return {object:'list',data,first_id:data[0]?.id ?? null,last_id:data.at(-1)?.id ?? null,has_more:rows.length > data.length};
}

function inputItem(item) {
  if (!item.role) return {id:id('item_'),status:'completed',...item};
  const {role,text} = item;
  const part = role === 'assistant' ? {type:'output_text',text,annotations:[],logprobs:[]} : {type:'input_text',text};
  return {id:id('msg_'),type:'message',role,status:'completed',content:item.content ?? [part],...(item.phase ? {phase:item.phase} : {})};
}

// Bound the process-wide store and scope every operation to one key.
export function createRecords() {
  const cache = new Map();
  function expire() {
    for (const [key,record] of cache) if (record.until <= Date.now()) cache.delete(key);
  }
  const sweep = setInterval(expire,60000).unref();
  function lookup(key,keyId) {
    expire();
    const row = cache.get(key);
    return row?.keyId === keyId ? row : undefined;
  }
  function purge(keyId) {
    for (const [id,row] of cache) if (row.keyId === keyId) cache.delete(id);
  }
  function item(id,keyId) {
    expire();
    for (const row of cache.values()) {
      if (row.keyId!==keyId || row.kind!=='responses') continue;
      const match = row.result.output.find(v=>v.id===id) ?? row.inputs.find(v=>v.id===id);
      if (match) return match;
    }
  }
  function save(request, result, text, keyId) {
    if (!request.store) return;
    expire();
    if (cache.size >= 64) cache.delete(cache.keys().next().value);
    const inputs = request.kind === 'responses' ? request.all.map(inputItem) :
      request.body.messages.map((message,i) => ({...message,id:result.id+'-'+i,content_parts:null,refusal:null}));
    const messages = [...request.all];
    if (request.kind === 'responses') {
      for (const item of result.output) messages.push(item.type==='message'
        ? {role:'assistant',text:item.content[0].text,...(item.phase ? {phase:item.phase} : {})} : item);
    } else if (text) messages.push({role:'assistant',text});
    cache.set(result.id,{keyId,kind:request.kind,result,inputs,until:Date.now()+1800000,
      messages});
  }
  function handle(method,path,params,keyId) {
    if (method !== 'GET' && method !== 'DELETE') return;
    if (path === '/v1/chat/completions' && method === 'GET') {
      expire();
      return page([...cache.values()].filter(row=>row.keyId===keyId && row.kind==='chat').map(row=>row.result),params,false,true);
    }
    const match = /^\/v1\/(responses|chat\/completions)\/([a-zA-Z0-9_-]+)(?:\/(input_items|messages))?$/.exec(path);
    if (!match) return;
    const record = lookup(match[2],keyId);
    const kind = match[1] === 'responses' ? 'responses' : 'chat';
    if (!record || record.kind !== kind)
      throw new ApiError(404,'No stored response found.',null,'not_found');
    if (match[3]) {
      if (method !== 'GET' || match[3] !== (kind === 'responses' ? 'input_items' : 'messages'))
        throw new ApiError(404,'Unknown API endpoint.',null,'not_found');
      return page([...record.inputs],params,kind === 'responses');
    }
    for (const [key,value] of params) {
      if (kind === 'responses' && key === 'stream' && value === 'false') continue;
      invalid(key,'Unsupported query parameter.', 'unsupported_parameter');
    }
    if (method === 'GET') return record.result;
    cache.delete(match[2]);
    return {id:match[2],object:record.result.object+'.deleted',deleted:true};
  }
  return { save,handle,lookup,item,purge,close:() => {clearInterval(sweep);cache.clear();} };
}
