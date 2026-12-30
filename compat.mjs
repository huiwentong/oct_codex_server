import {invalid} from './errors.mjs';

// Transport and generation hints that have no direct equivalent on an isolated
// app-server turn. Keep the list explicit: never pass arbitrary settings to Codex.
const hints = ['prompt_cache_key','prompt_cache_retention','prompt_cache_options','client_metadata',
  'safety_identifier','storage_routing','seed','verbosity'];
const numeric = {
  temperature:[0,2,1],top_p:[0,1,1],frequency_penalty:[-2,2,0],presence_penalty:[-2,2,0],
};
const tiers = ['auto','default','priority','flex','fast','scale'];
const efforts = ['none','minimal','low','medium','high','xhigh'];

export function normalize(kind,source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) invalid(null,'Expected a JSON object.','invalid_type');
  const response = kind==='responses';
  const body = {...source};
  const ignored = new Set(), adjusted = new Set();
  const ignore = (obj,name,prefix='')=>{
    if (obj[name]!=null) ignored.add(prefix+name);
    delete obj[name];
  };
  for (const name of Object.keys(body)) if (body[name] == null) delete body[name];
  for (const name of hints) ignore(body,name);
  for (const [name,[lo,hi,def]] of Object.entries(numeric)) {
    const value = body[name];
    if (value==null) continue;
    if (!Number.isFinite(value) || value<lo || value>hi) invalid(name,'Out of range: '+name+'.');
    if (value!==def) ignore(body,name);
    else delete body[name];
  }
  if (body.service_tier!=null) {
    if (!tiers.includes(body.service_tier)) invalid('service_tier','Invalid service tier.');
    if (!['auto','default'].includes(body.service_tier)) ignore(body,'service_tier');
  }
  for (const name of ['max_tokens','max_completion_tokens','max_output_tokens','max_tool_calls']) {
    if (body[name]!=null && (!Number.isSafeInteger(body[name]) || body[name]<1)) invalid(name,'Expected a positive integer.');
  }
  const budgets = ['max_tokens','max_completion_tokens','max_output_tokens'].filter(k=>body[k]!=null);
  const guidance = [];
  if (budgets.length) {
    const limit = Math.min(...budgets.map(k=>body[k]));
    guidance.push('Keep the answer within '+limit+' output tokens.');
    for (const name of budgets) {adjusted.add(name);delete body[name];}
  }
  if (body.logprobs===false) delete body.logprobs;
  if (body.top_logprobs===0) delete body.top_logprobs;
  if (body.logit_bias && typeof body.logit_bias==='object' && !Object.keys(body.logit_bias).length) delete body.logit_bias;
  if (body.truncation==='auto') ignore(body,'truncation');
  if (body.stream_options && typeof body.stream_options==='object' && !Array.isArray(body.stream_options)) {
    body.stream_options = {...body.stream_options};
    if (body.stream_options.include_obfuscation===true) ignore(body.stream_options,'include_obfuscation','stream_options.');
    if (response && typeof body.stream_options.include_usage==='boolean') delete body.stream_options.include_usage;
    if (!body.stream && Object.keys(body.stream_options).every(k=>['include_usage','include_obfuscation'].includes(k)))
      ignore(body,'stream_options');
  }
  const legacy = kind==='chat' && (body.functions!=null || body.function_call!=null);
  if (legacy) {
    if (body.tools || body.tool_choice || !Array.isArray(body.functions)) invalid('functions','Supply either functions or tools.');
    body.tools = body.functions.map(def=>({type:'function',function:def}));
    body.tool_choice = typeof body.function_call==='object'
      ? {type:'function',function:body.function_call} : body.function_call ?? 'auto';
    body.parallel_tool_calls=false;
    delete body.functions;
    delete body.function_call;
  }
  if (response) {
    if (typeof body.reasoning==='string') body.reasoning={effort:body.reasoning};
    if (body.reasoning_effort!=null) {
      body.reasoning ??= {};
      if (typeof body.reasoning!=='object') invalid('reasoning','Expected reasoning options.');
      body.reasoning={effort:body.reasoning_effort,...body.reasoning};
      delete body.reasoning_effort;
    }
    if (body.reasoning && typeof body.reasoning==='object' && !Array.isArray(body.reasoning)) {
      body.reasoning={...body.reasoning};
      for (const name of ['context','summary','generate_summary']) ignore(body.reasoning,name,'reasoning.');
    }
    if (body.text && typeof body.text==='object' && !Array.isArray(body.text)) {
      body.text={...body.text};
      ignore(body.text,'verbosity','text.');
    }
    if (body.image?.context_compression!=null && Object.keys(body.image).length===1) ignore(body,'image');
    if (Array.isArray(body.context_management) && body.context_management.every(c=>c?.type==='compaction'))
      ignore(body,'context_management');
    if (Array.isArray(body.include) && body.include.every(x=>typeof x==='string')) {
      if (body.include.length) ignore(body,'include'); else delete body.include;
    }
  }
  return {body,ignored,adjusted,guidance,legacy};
}

export function selectEffort(body,binding,response,adjusted) {
  const requested = body.reasoning?.effort ?? body.reasoning_effort;
  const levels = binding.efforts?.length ? binding.efforts : ['low','medium','high','xhigh'];
  if (requested==null || requested==='auto') return binding.effort ?? (levels.includes('medium')?'medium':levels[0]);
  if (levels.includes(requested)) return requested;
  const field = response ? 'reasoning.effort' : 'reasoning_effort';
  const target = efforts.indexOf(requested);
  if (target<0) invalid(field,'Unsupported reasoning effort.','unsupported_value');
  adjusted.add(field);
  const distance = e=>Math.abs(efforts.indexOf(e)-target);
  return levels.filter(e=>efforts.includes(e)).sort((a,b)=>distance(a)-distance(b))[0] ?? binding.effort ?? levels[0];
}

export function compatibilityHeaders(res,request) {
  for (const name of ['ignored','adjusted']) {
    // Only constant names from the adapter are eligible for use in HTTP headers.
    const values = [...request[name]];
    if (values.length) res.setHeader('x-codex-'+name+'-parameters',values.join(', '));
  }
}
