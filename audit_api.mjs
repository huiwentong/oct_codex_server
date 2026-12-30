// Test-only fixture backend for sdk_audit.py. No DAEMON, key store, subprocess or network.
import { parseRequest } from './requests.mjs';
import { createOutput } from './outputs.mjs';
import { compatibilityHeaders } from './compat.mjs';
import { ApiError } from './errors.mjs';

const usage={inputTokens:14,cachedInputTokens:0,cacheWriteInputTokens:0,outputTokens:3,reasoningOutputTokens:0,totalTokens:17};
function simulate({kind,body,mode}) {
  let data='';
  const headers={};
  const res={
    setHeader(k,v) {headers[k]=v;},
    writeHead(status,h) {Object.assign(headers,h);this.headersSent=true;},
    write(chunk) {data+=chunk;}, end(chunk=''){data+=chunk;},
  };
  try {
    const previous={kind:'responses',messages:[{role:'user',text:'prior'}]};
    const request=parseRequest(kind,body,id=>id==='resp_prior'?previous:null);
    compatibilityHeaders(res,request);
    const output=createOutput(res,request);
    const calls=[];
    if (mode==='call') {
      for (const [i,tool] of request.job.bridge.tools.entries()) {
        const args=tool.inputSchema?.properties?.input ? {input:'sample'} : {query:'sample'};
        calls.push(request.job.bridge.decode({name:tool.name,arguments:JSON.stringify(args),call_id:'call_'+i}));
      }
    } else if (mode==='phases') {
      output.emit('starting',{itemId:'m1',phase:'commentary'});
      output.emit('done',{itemId:'m2',phase:'final_answer'});
    } else output.emit(request.format.type==='json_object' ? '{"text":"ok"}' : 'ok');
    output.finish({...usage,calls});
    return {data,headers};
  } catch(err) {
    if (!(err instanceof ApiError)) throw err;
    return {error:err.detail,status:err.status};
  }
}
let source='';
process.stdin.setEncoding('utf8');
for await (const piece of process.stdin) source+=piece;
process.stdout.write(JSON.stringify(JSON.parse(source).map(simulate)));
