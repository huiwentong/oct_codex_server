import { randomUUID } from 'node:crypto';

export const id = prefix => prefix + randomUUID().replaceAll('-', '');
const now = () => Math.floor(Date.now()/1000);

export function json(res, status, data) {
  res.writeHead(status, { 'Content-Type':'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function tokens(raw, response) {
  if (!raw) return null;
  const { inputTokens, outputTokens, totalTokens, cachedInputTokens, reasoningOutputTokens, cacheWriteInputTokens } = raw;
  if (![inputTokens, outputTokens, totalTokens, cachedInputTokens, reasoningOutputTokens, cacheWriteInputTokens]
    .every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  return response ? {
    input_tokens:inputTokens, input_tokens_details:{ cached_tokens:cachedInputTokens, cache_write_tokens:cacheWriteInputTokens },
    output_tokens:outputTokens, output_tokens_details:{ reasoning_tokens:reasoningOutputTokens },
    total_tokens:totalTokens,
  } : {
    prompt_tokens:inputTokens, completion_tokens:outputTokens, total_tokens:totalTokens,
    prompt_tokens_details:{ cached_tokens:cachedInputTokens, cache_write_tokens:cacheWriteInputTokens, audio_tokens:0 },
    completion_tokens_details:{ reasoning_tokens:reasoningOutputTokens, audio_tokens:0,
      accepted_prediction_tokens:0, rejected_prediction_tokens:0 },
  };
}

export function createOutput(res, request) {
  const { kind, stream, includeUsage, body, job, format, store } = request;
  const response = kind === 'responses', chat = kind === 'chat';
  const created = now();
  const base = { id:id(response ? 'resp_' : chat ? 'chatcmpl-' : 'cmpl-'), model:job.model };
  let text = '', sequence = 0, message, pending = '', stopped = false, buffered = '';
  const items = [];
  const part = () => ({type:'output_text',annotations:[],text:message.text,logprobs:[]});
  const item = (status,content) => ({id:message.id,type:'message',role:'assistant',status,content,
    ...(message.phase ? {phase:message.phase} : {})});
  const position = () => ({output_index:items.length,item_id:message.id,content_index:0});

  function envelope(status, usage = null, error = null) {
    const done = status === 'completed';
    return {
      ...base, object:'response', created_at:created, completed_at:done ? now() : null, status,
      background:false, error, incomplete_details:null, instructions:body.instructions ?? null,
      max_output_tokens:null, max_tool_calls:body.max_tool_calls ?? null, output:done ? items : [],
      parallel_tool_calls:body.parallel_tool_calls ?? true, previous_response_id:body.previous_response_id ?? null,
      reasoning:{ effort:job.effort, summary:null }, service_tier:'default', store,
      temperature:1, text:{ format }, tool_choice:body.tool_choice ?? 'auto', tools:job.bridge.advertised, top_logprobs:0,
      top_p:1, truncation:'disabled', usage, user:body.user ?? null, metadata:body.metadata ?? {},
    };
  }
  function event(type, fields) {
    const data = { type, sequence_number:sequence++, ...fields };
    res.write('event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n');
  }
  const completion = { ...base, created, object:chat ? 'chat.completion' : 'text_completion' };
  function choice(fields, finish_reason = null) {
    return { index:0, ...fields, logprobs:null, finish_reason };
  }
  function chunk(choices, usage = null) {
    const data = { ...completion, object:chat ? 'chat.completion.chunk' : 'text_completion', choices };
    if (includeUsage) data.usage = usage;
    res.write('data: ' + JSON.stringify(data) + '\n\n');
  }
  function start() {
    res.writeHead(200, { 'Content-Type':'text/event-stream; charset=utf-8', 'X-Accel-Buffering':'no' });
    if (response) {
      event('response.created', { response:envelope('in_progress') });
      event('response.in_progress', { response:envelope('in_progress') });
    } else if (chat) chunk([choice({ delta:{ role:'assistant', content:'', refusal:null } })]);
  }
  function endMessage() {
    if (!message) return;
    const final = item('completed',[part()]);
    if (stream) {
      event('response.output_text.done',{...position(),text:message.text,logprobs:[]});
      event('response.content_part.done',{...position(),part:part()});
      event('response.output_item.done',{output_index:items.length,item:final});
    }
    items.push(final);
    message = null;
  }
  function write(piece,meta={}) {
    if (!piece || res.destroyed) return;
    if (stream && !res.headersSent) start();
    text += piece;
    if (response) {
      if (message && message.source !== meta.itemId) endMessage();
      if (!message) {
        const phase = ['commentary','final_answer'].includes(meta.phase) ? meta.phase : null;
        message = {source:meta.itemId,id:id('msg_'),text:'',phase};
        if (stream) {
          event('response.output_item.added',{output_index:items.length,item:item('in_progress',[])});
          event('response.content_part.added',{...position(),part:part()});
        }
      }
      message.text += piece;
      if (stream) event('response.output_text.delta',{...position(),delta:piece,logprobs:[]});
    } else if (stream && chat) chunk([choice({delta:{content:piece}})]);
  }
  function emit(piece,meta) {
    if (!piece || stopped) return;
    if (format.type==='json_object' || (format.type==='json_schema' && format.strict!==true)) { buffered+=piece; return; }
    if (!body.stop?.length) return write(piece,meta);
    // Retain only a suffix that might complete a stop sequence on the next delta.
    pending+=piece;
    const indices=body.stop.map(s=>pending.indexOf(s)).filter(i=>i>=0);
    if (indices.length) {
      stopped=true;
      write(pending.slice(0,Math.min(...indices)));
      pending='';
      return;
    }
    let keep=0;
    for (const stop of body.stop) {
      for (let n=Math.min(stop.length-1,pending.length);n>keep;n--) {
        if (pending.endsWith(stop.slice(0,n))) {keep=n;break;}
      }
    }
    write(pending.slice(0,pending.length-keep));
    pending=pending.slice(pending.length-keep);
  }
  function streamCall(call, output_index) {
    if (call.type==='tool_search_call') {
      event('response.output_item.added',{output_index,item:{...call,status:'in_progress'}});
      event('response.output_item.done',{output_index,item:call});
      return;
    }
    const custom = call.type === 'custom_tool_call';
    const field = custom ? 'input' : 'arguments';
    const prefix = custom ? 'response.custom_tool_call_input.' : 'response.function_call_arguments.';
    const base = {output_index, item_id:call.id};
    event('response.output_item.added',{output_index,item:{...call,status:'in_progress',[field]:''}});
    event(prefix+'delta',{...base,delta:call[field]});
    event(prefix+'done',{...base,[field]:call[field],...(custom ? {} : {name:call.name})});
    event('response.output_item.done',{output_index,item:call});
  }
  function finish(rawUsage) {
    const calls = rawUsage?.calls ?? [];
    if (pending) write(pending);
    if (buffered && !calls.length) {
      const obj = JSON.parse(buffered);
      if (!obj || Array.isArray(obj) || typeof obj!=='object') throw new Error('invalid_json_result');
      write(buffered);
    }
    if (!text && !calls.length && !stopped) throw new Error('empty_result');
    if (kind==='compact') {
      const usage=tokens(rawUsage,true);
      if (!usage) throw new Error('missing_usage');
      const result={object:'response.compaction',id:id('cmp_'),created_at:created,usage,output:[
        {type:'message',id:id('msg_'),role:'assistant',status:'completed',
          content:[{type:'output_text',annotations:[],logprobs:[],text}]}]};
      json(res,200,result);
      return {result,text};
    }
    if (stream && !res.headersSent) start();
    endMessage();
    const callIndex=items.length;
    const usage = tokens(rawUsage,response);
    const toolCalls = [];
    for (const call of calls) {
      if (call.type==='tool_search_call') {
        items.push({...call,id:id('ts_'),status:'completed'});
        continue;
      }
      const custom = call.type === 'custom_tool_call';
      items.push({...call,id:id(custom ? 'ctc_' : 'fc_'),status:'completed'});
      toolCalls.push(custom ? {id:call.call_id,type:'custom',custom:{name:call.name,input:call.input}}
        : {id:call.call_id,type:'function',function:{name:call.name,arguments:call.arguments}});
    }
    const reason = calls.length ? (request.legacy ? 'function_call' : 'tool_calls') : 'stop';
    const chatMessage = {role:'assistant',content:calls.length && !text ? null : text,refusal:null,annotations:[],
      ...(calls.length ? request.legacy ? {function_call:toolCalls[0].function} : {tool_calls:toolCalls} : {})};
    const result = response ? envelope('completed',usage) : {
      ...completion,
      choices:[choice(chat ? {message:chatMessage} : {text},reason)],
      ...(chat ? { service_tier:'default', ...(body.metadata ? { metadata:body.metadata } : {}) } : {}),
      ...(usage ? { usage } : {}),
    };
    if (!stream) json(res,200,result);
    else if (response) {
      for (let i = callIndex; i < items.length; i++) streamCall(items[i],i);
      event('response.completed', { response:result });
      res.end();
    } else {
      toolCalls.forEach((call,index)=>chunk([choice({delta:request.legacy
        ? {function_call:call.function} : {tool_calls:[{index,...call}]}})]));
      // The legacy SDK requires a non-null finish_reason on every choice.
      chunk([choice(chat ? { delta:{} } : { text }, reason)]);
      if (includeUsage && usage) chunk([],usage);
      res.end('data: [DONE]\n\n');
    }
    return { result, text };
  }
  function fail(error) {
    if (response) {
      event('response.failed', { response:envelope('failed',null,{
        code:error.type === 'rate_limit_error' ? 'rate_limit_exceeded' : 'server_error',
        message:error.message,
      }) });
      res.end();
    } else res.end('data: ' + JSON.stringify({error}) + '\n\ndata: [DONE]\n\n');
  }
  function keepAlive() {
    if (!stream || res.destroyed || res.writableEnded || res.writableNeedDrain) return;
    if (!res.headersSent) start();
    res.write(': keep-alive\n\n');
  }
  return { emit, finish, fail, keepAlive };
}
