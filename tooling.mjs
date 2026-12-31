import { invalid } from './errors.mjs';
import { createHash } from 'node:crypto';
import { imagePart, textFilePart } from './image-input.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nameOf = (value, field) => {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) invalid(field,'Invalid tool name.');
  return value;
};
function str(value, field) {
  if (typeof value !== 'string') invalid(field,'Expected a string.','invalid_type');
  return value;
}

const empty = {type:'object',properties:{},additionalProperties:false};
const custom = {type:'object',properties:{input:{type:'string'}},required:['input'],additionalProperties:false};
const hosted = new Set(['web_search','web_search_preview','web_search_preview_2025_03_11','image_generation',
  'tool_search','file_search','computer_use_preview','computer','code_interpreter']);
const qualified = tool => tool.namespace ? tool.namespace + '.' + tool.name : tool.name;

// Only descriptions and schemas reach Codex. Never install a client-supplied runtime or MCP server.
export function clientTools(body, extra, chat, ignored = new Set()) {
  const all = new Map();
  const advertised = [];
  let skipped = false;
  function register(spec, field, namespace, prefix = '') {
    const search = !chat && spec?.type==='tool_search' && spec.execution==='client';
    if (!object(spec) || (!search && !['function','custom'].includes(spec.type))) invalid(field,'Expected a function or custom tool.');
    const type = spec.type;
    const def = chat ? spec[type] ?? spec : spec;
    const name = search ? 'tool_search' : nameOf(def?.name,field+'.name');
    const entry = {name,type,namespace};
    const key = qualified(entry);
    if (all.has(key)) {
      // Codex can replay the same declarations on every turn. Never let
      // a historical declaration overwrite a tool from the current request.
      if (field.startsWith('input[') && all.get(key).type===type) return;
      invalid(field,'Duplicate tool name.');
    }
    let description = prefix + str(def.description ?? '',field+'.description');
    if (def.strict != null && typeof def.strict !== 'boolean') invalid(field+'.strict','Expected a boolean.');
    let inputSchema = def.parameters ?? (search
      ? {type:'object',properties:{query:{type:'string'}},required:['query'],additionalProperties:false}
      : empty);
    if (search) description ||= 'Discover client tools by search query.';
    if (type === 'custom') {
      inputSchema = custom;
      description += '\nPass the exact raw text to the input field, without Markdown fences.';
      const format = def.format;
      if (format && format.type !== 'text') {
        const grammar = chat ? format.grammar : format;
        if (format.type !== 'grammar' || !['lark','regex'].includes(grammar?.syntax))
          invalid(field+'.format','Expected text or a Lark or regex grammar.');
        description += '\nFollow this ' + grammar.syntax + ' grammar:\n' + str(grammar.definition,field+'.format.definition');
      }
    }
    if (!object(inputSchema) || (inputSchema.type && inputSchema.type !== 'object'))
      invalid(field+'.parameters','Expected an object schema.');
    // Private aliases avoid reserved built-in names (including shell and apply_patch).
    const suffix = createHash('sha256').update(key).digest('hex').slice(0,16);
    const alias = 'client_' + key.replace('.','_').slice(0,40) + '_' + suffix;
    entry.spec = {type:'function',name:alias,description:'Client tool ' + key + '. ' + description,inputSchema};
    all.set(key,entry);
  }
  for (const [list,path] of [[body.tools ?? [],'tools'], ...extra]) {
    if (!Array.isArray(list)) invalid(path,'Expected an array of tool declarations.','invalid_type');
    list.forEach((tool,i) => {
      const field = path+'['+i+']';
      if (!chat && tool?.type === 'namespace') {
        const namespace = nameOf(tool.name,field+'.name');
        if (!Array.isArray(tool.tools) || !tool.tools.length) invalid(field+'.tools','Expected tools in this namespace.');
        const prefix = str(tool.description ?? '',field+'.description') + '\n';
        tool.tools.forEach((t,j) => register(t,field+'.tools['+j+']',namespace,prefix));
      } else if (!chat && hosted.has(tool?.type) && !(tool.type==='tool_search' && tool.execution==='client')) {
        ignored.add('tools.'+tool.type);
        skipped = true;
        return;
      } else register(tool,field);
      if (path === 'tools') advertised.push(tool);
    });
  }

  const choice = body.tool_choice ?? 'auto';
  let entries = [...all.values()];
  let required = choice === 'required';
  function select(target) {
    if (!object(target)) invalid('tool_choice','Select a declared client tool.');
    if (!['tool_search','function','custom'].includes(target.type)) invalid('tool_choice','Expected a client tool.');
    const spec = chat ? target[target.type] ?? target : target;
    if (!object(spec)) invalid('tool_choice','Select a declared client tool.');
    const key = target.type==='tool_search' ? 'tool_search' : qualified(spec);
    const selected = all.get(key);
    if (!selected || selected.type !== target.type) invalid('tool_choice','Select a declared client tool.');
    return selected;
  }
  if (choice === 'none') entries = [];
  else if (object(choice)) {
    if (choice.type==='allowed_tools') {
      const subset = chat ? choice.allowed_tools ?? choice : choice;
      if (!Array.isArray(subset.tools) || !subset.tools.length || !['auto','required'].includes(subset.mode))
        invalid('tool_choice','Provide allowed tools and a selection mode.');
      entries = [...new Set(subset.tools.map(select))];
      required = subset.mode==='required';
    } else {
      entries = [select(choice)];
      required = true;
    }
  } else if (!['auto','required'].includes(choice)) invalid('tool_choice','Unsupported tool choice.');
  if (!entries.length && (required || (skipped && choice !== 'none')))
    invalid('tools','Declare at least one client function or custom tool. Hosted tools are unavailable.','unsupported_value');

  const byAlias = new Map(entries.map(t=>[t.spec.name,t]));
  const parallel = body.parallel_tool_calls !== false;
  const limit = parallel ? body.max_tool_calls ?? Infinity : 1;
  const guidance = [
    required ? 'You must call a supplied client tool in this turn before answering.' : '',
    Number.isFinite(limit) && entries.length ? 'Make at most '+limit+' tool call(s) this turn.' : '',
  ].filter(Boolean).join('\n');
  function historyItem(item) {
    if (item.role) return {type:'message',role:item.role === 'system' ? 'developer' : item.role,
      ...(item.phase ? {phase:item.phase} : {}),
      content:item.content ?? [{type:item.role === 'assistant' ? 'output_text' : 'input_text',text:item.text}]};
    const {call_id} = item;
    if (item.type === 'tool_search_output') return {type:'function_call_output',call_id,output:JSON.stringify(item.tools)};
    if (item.type.endsWith('_output')) return {type:'function_call_output',call_id,output:item.output};
    const entry = all.get(item.type==='tool_search_call'?'tool_search':qualified(item));
    if (item.type==='tool_search_call') return {type:'function_call',call_id,
      name:entry?.spec.name ?? 'prior_tool_search',arguments:JSON.stringify(item.arguments)};
    const name = entry?.spec.name ?? ('prior_' + qualified(item).replace('.','_')).slice(0,64);
    return {type:'function_call',call_id,name,arguments:item.type === 'custom_tool_call'
      ? JSON.stringify({input:item.input}) : item.arguments};
  }
  function decode(item) {
    const entry = byAlias.get(item.name);
    if (!entry || item.namespace || typeof item.call_id !== 'string' || !item.call_id)
      throw new Error('unexpected_tool_request');
    const args = JSON.parse(item.arguments);
    if (!object(args)) throw new Error('invalid_tool_arguments');
    if (entry.type==='tool_search') return {type:'tool_search_call',call_id:item.call_id,arguments:args,execution:'client'};
    const base = {call_id:item.call_id,name:entry.name,...(entry.namespace ? {namespace:entry.namespace} : {})};
    if (entry.type === 'function') return {...base,type:'function_call',arguments:item.arguments};
    if (typeof args.input !== 'string') throw new Error('invalid_tool_arguments');
    return {...base,type:'custom_tool_call',input:args.input};
  }
  return {tools:entries.map(t=>t.spec),advertised,parallel,limit,required,guidance,historyItem,decode};
}

function toolItem(item, path) {
  const {type,call_id} = item;
  if (!str(call_id,path+'.call_id').trim()) invalid(path+'.call_id','Missing call ID.');
  if (type.endsWith('_output')) {
    let output = item.output;
    if (Array.isArray(output)) {
      const parts = output.map((part,i)=>{
        const field = path+'.output['+i+']';
        const attachment = textFilePart(part,field) ?? imagePart(part,field);
        if (attachment) return attachment;
        if (part?.type==='input_audio') {
          if (typeof part.audio_url!=='string' || !/^data:audio\/(wav|mpeg|mp3|mp4|m4a|webm|ogg);base64,[a-z0-9+/]+={0,2}$/i.test(part.audio_url))
            invalid(field+'.audio_url','Use inline base64 audio in a supported container.');
          return {type:'input_audio',audio_url:part.audio_url};
        }
        if (!['text','input_text','output_text'].includes(part?.type))
          invalid(field+'.type','Expected a text or image tool result.','unsupported_value');
        return {type:'input_text',text:str(part.text,field+'.text')};
      });
      if (parts.some(p=>p.type !== 'input_text')) return {type,call_id,output:parts};
      output = parts.map(p=>p.text).join('');
    }
    return {type,call_id,output:str(output,path+'.output')};
  }
  const name = nameOf(item.name,path+'.name');
  const namespace = item.namespace == null ? {} : {namespace:nameOf(item.namespace,path+'.namespace')};
  const field = type === 'function_call' ? 'arguments' : 'input';
  return {type,call_id,name,...namespace,[field]:str(item[field],path+'.'+field)};
}

export function parseItems(raw, response, parseMessage) {
  const extra = [];
  let legacyCall;
  const items = raw.flatMap((item,i) => {
    const path = (response ? 'input' : 'messages') + '[' + i + ']';
    if (response) {
      if (item?.type === 'additional_tools' || item?.type==='configuration_update') {
        if (item.type==='configuration_update' && item.tools==null) return [];
        extra.push([item.tools,path+'.tools']);
        return [];
      }
      if (item?.type === 'tool_search_call' || item?.type === 'tool_search_output') {
        const call_id = str(item.call_id,path+'.call_id');
        if (!call_id) invalid(path+'.call_id','Expected a tool search call ID.');
        if (item.type==='tool_search_call') {
          if (!object(item.arguments)) invalid(path+'.arguments','Expected tool search arguments.');
          return [{type:item.type,call_id,arguments:item.arguments,execution:'client'}];
        }
        if (!Array.isArray(item.tools)) invalid(path+'.tools','Expected a tool list.');
        extra.push([item.tools,path+'.tools']);
        return [{type:item.type,call_id,tools:item.tools,execution:'client'}];
      }
      if (['reasoning','reasoning_deadline'].includes(item?.type)) return [];
      if (item?.type==='current_time_reminder') return [{role:'developer',text:'Client time: '+str(item.current_time,path+'.current_time')}];
      if (['clock_call','shell_call','local_shell_call','apply_patch_call'].includes(item?.type)) {
        // Historical, client-side operations only. No shell or patch operation runs here.
        const args=item.action ?? item.operation ?? {};
        return [toolItem({type:'function_call',call_id:item.call_id ?? item.id,
          name:item.type.slice(0,-5),arguments:JSON.stringify(args)},path)];
      }
      if (['clock_call_output','shell_call_output','local_shell_call_output','apply_patch_call_output'].includes(item?.type)) {
        const output=typeof item.output==='string' ? item.output : JSON.stringify(item.output ?? {status:item.status});
        return [toolItem({type:'function_call_output',call_id:item.call_id ?? item.id,output},path)];
      }
      if (['function_call','custom_tool_call','function_call_output','custom_tool_call_output'].includes(item?.type))
        return [toolItem(item,path)];
    } else {
      if (item?.role==='assistant' && item.function_call!=null) {
        legacyCall={name:item.function_call.name,id:'call_legacy_'+i};
        const call=toolItem({...item.function_call,type:'function_call',call_id:legacyCall.id},path);
        return item.content ? [parseMessage({role:'assistant',content:item.content},i,false),call] : [call];
      }
      if (item?.role==='function') {
        if (!legacyCall || item.name!==legacyCall.name) invalid(path+'.name','Expected the previous function name.');
        const output=toolItem({type:'function_call_output',call_id:legacyCall.id,output:item.content},path);
        legacyCall=null;
        return [output];
      }
      if (item?.role === 'tool')
        return [toolItem({type:'function_call_output',call_id:item.tool_call_id,output:item.content},path)];
      if (item?.role === 'assistant' && item.tool_calls != null) {
        if (!Array.isArray(item.tool_calls) || !item.tool_calls.length) invalid(path+'.tool_calls','Expected tool calls.');
        const calls = item.tool_calls.map((call,j)=>{
          const field = path+'.tool_calls['+j+']';
          if (!['function','custom'].includes(call?.type)) invalid(field,'Expected a function or custom call.');
          return toolItem({...call[call.type],type:call.type === 'function' ? 'function_call' : 'custom_tool_call',
            call_id:call.id},field);
        });
        if (item.content) calls.unshift(parseMessage({role:item.role,content:item.content},i,false));
        return calls;
      }
    }
    return [parseMessage(item,i,response)];
  });
  return {items,extra};
}

export function validateCalls(items, field) {
  const pending = new Map();
  const seen = new Set();
  for (const item of items) {
    if (item.role) continue;
    if (item.type.endsWith('_output')) {
      const call = pending.get(item.call_id);
      const expected = call?.type === 'tool_search_call' ? 'tool_search_output' : call?.type+'_output';
      if (!call || (field === 'input' && item.type !== expected))
        invalid(field,'Tool output must match an earlier call of the same type and call_id.');
      pending.delete(item.call_id);
    } else {
      if (seen.has(item.call_id)) invalid(field,'Duplicate tool call_id.');
      pending.set(item.call_id,item);
      seen.add(item.call_id);
    }
  }
  if (pending.size) invalid(field,'Provide a tool result for each outstanding call_id.');
}
