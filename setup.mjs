import { existsSync, lstatSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { settingsPath, networkPlan, subnet, readJson, unicast } from './network.mjs';

const template = new URL('./settings.example.json',import.meta.url);

export function prepare(input,previous,defaults=readJson(template)) {
  const fresh=previous===undefined;
  if (!fresh && (!previous || typeof previous!=='object' || Array.isArray(previous)))
    throw Error('Invalid settings.json. No settings changed.');
  if (!fresh && ((input.address && input.address!==previous.address) ||
      (input.port && input.port!==previous.port)))
    throw Error('Existing settings.json has priority. Edit it to change address or port.');
  const wanted=fresh?input.address:previous.address;
  const choices=input.adapters.filter(n=>unicast(n.ip) && (!wanted || wanted===n.ip));
  choices.sort((a,b)=>Number(b.physical)-Number(a.physical) ||
    Number(b.gateway)-Number(a.gateway) || a.metric-b.metric || a.index-b.index || a.ip.localeCompare(b.ip));
  const nic=choices[0];
  if (!nic) throw Error(wanted ?
    'Configured address is not assigned locally. Check settings.json and the network adapter.' :
    'No active IPv4 network adapter found. Check your LAN connection.');
  const settings=fresh?{...defaults,address:nic.ip,port:input.port||defaults.port,
    allowedSubnets:[subnet(nic.ip,nic.prefix).cidr],additionalClients:[]}:{...previous};
  const profile=nic.profile==='DomainAuthenticated'?'Domain':nic.profile;
  if (fresh || settings.firewallProfiles===undefined) {
    settings.firewallProfiles=['Domain','Private','Public'].includes(profile)?[profile]:['Domain','Private'];
  }
  const plan=networkPlan(settings);
  if (settings.allowedSubnets===undefined) settings.allowedSubnets=plan.allowedSubnets;
  for (const [k,lo,hi] of [['maxRequestBytes',0,Number.MAX_SAFE_INTEGER],['maxConcurrent',1,32],
    ['maxQueued',0,256],['maxIdleSessions',0,64],['sessionIdleSeconds',0,86400],
    ['autoCompactTokens',0,Number.MAX_SAFE_INTEGER]]) {
    if (settings[k]!==undefined && (!Number.isSafeInteger(settings[k]) || settings[k]<lo || settings[k]>hi))
      throw Error('Invalid setting: '+k);
  }
  return {settings,plan,profile,index:nic.index,prefix:nic.prefix,physical:nic.physical,
    fresh,changed:fresh || previous.allowedSubnets===undefined || previous.firewallProfiles===undefined,
    confirmPublic:plan.remote.length>0 && plan.firewallProfiles.includes('Public') &&
      (fresh || previous.firewallProfiles===undefined)};
}

function main() {
  const input=JSON.parse(readFileSync(0,'utf8').replace(/^\uFEFF/,''));
  if (existsSync(settingsPath) && !lstatSync(settingsPath).isFile()) throw Error('Unsafe settings.json path.');
  const previous=existsSync(settingsPath)?readJson(settingsPath):undefined;
  const {settings,...summary}=prepare(input,previous);
  if (process.argv[2]==='--write' && summary.changed) {
    if (summary.confirmPublic && !input.publicConfirmed) throw Error('Public profile not confirmed.');
    const target=settingsPath+'.'+randomUUID()+'.tmp';
    writeFileSync(target,JSON.stringify(settings,null,2)+'\n',{flag:'wx',mode:0o600,flush:true});
    renameSync(target,settingsPath);
  }
  process.stdout.write(JSON.stringify(summary));
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  try {main();}
  catch(err) {
    console.error(err instanceof SyntaxError?'Invalid JSON. Check settings.json.':err.message);
    process.exitCode=1;
  }
}
