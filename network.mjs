import { isIPv4 } from 'node:net';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const settingsPath = fileURLToPath(new URL('./settings.json',import.meta.url));
export const readJson = path => JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));

export function unicast(ip) {
  if (typeof ip!=='string' || !isIPv4(ip)) return false;
  const first=Number(ip.split('.')[0]);
  return first>0 && first<224 && first!==127 && !ip.startsWith('169.254.');
}

const asNumber = ip => ip.split('.').reduce((n,v)=>n*256+Number(v),0);
const format = n => [24,16,8,0].map(shift=>(n>>>shift)&255).join('.');
export function subnet(ip,bits) {
  if (!isIPv4(ip) || !Number.isInteger(bits) || bits<1 || bits>32)
    throw Error('An IPv4 address and prefix length 1 through 32 are required.');
  const size=2**(32-bits);
  const base=Math.floor(asNumber(ip)/size)*size;
  return {cidr:format(base)+'/'+bits,base,end:base+size};
}
function rangesFor(address,additionalClients,allowedSubnets) {
  // Deployed legacy files implied the listener's /24. An explicit [] never does.
  const ranges=allowedSubnets===undefined ? [subnet(address,24).cidr] : allowedSubnets;
  if (!Array.isArray(ranges) || !Array.isArray(additionalClients))
    throw Error('allowedSubnets and additionalClients must be arrays.');
  const blocks=ranges.map(entry=>{
    if (typeof entry!=='string' || !/^([0-9.]+)\/([1-9][0-9]?)$/.test(entry))
      throw Error('allowedSubnets requires IPv4 CIDRs such as 10.20.0.0/16.');
    const [ip,bits]=entry.split('/');
    const range=subnet(ip,Number(bits));
    if (entry!==range.cidr) throw Error('Use the network address in allowedSubnets: '+range.cidr);
    return range;
  });
  if (!additionalClients.every(unicast))
    throw Error('additionalClients requires individual unicast IPv4 addresses.');
  return {blocks,clients:new Set(additionalClients)};
}

export function clientFilter(address,additionalClients=[],allowedSubnets) {
  if (!isIPv4(address)) throw Error('Invalid listener IPv4 address.');
  const {blocks,clients}=rangesFor(address,additionalClients,allowedSubnets);
  return ip=>{
    if (typeof ip!=='string' || !isIPv4(ip)) return false;
    if (ip===address || clients.has(ip)) return true;
    const n=asNumber(ip);
    return blocks.some(r=>n>=r.base && n<r.end);
  };
}

// Both Windows Firewall and the TLS listener consume the same parsed policy.
export function networkPlan(settings) {
  const {address,port,allowedSubnets,additionalClients=[],firewallProfiles=['Domain','Private']}=settings;
  if (!unicast(address)) throw Error('address must be a local unicast IPv4 address.');
  if (!Number.isInteger(port) || port<1024 || port>65535) throw Error('port must be an integer from 1024 to 65535.');
  const {blocks,clients}=rangesFor(address,additionalClients,allowedSubnets);
  if (!Array.isArray(firewallProfiles) || !firewallProfiles.length ||
      !firewallProfiles.every(p=>['Domain','Private','Public'].includes(p)))
    throw Error('firewallProfiles must contain Domain, Private or Public.');
  const subnets=[...new Set(blocks.map(r=>r.cidr))];
  const remote=[...new Set([...subnets.map(s=>s.replace(/\/32$/,'')),...clients])].filter(ip=>ip!==address);
  return {address,port,allowedSubnets:subnets,additionalClients:[...clients],
    firewallProfiles:[...new Set(firewallProfiles)],remote};
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  try { console.log(JSON.stringify(networkPlan(readJson(settingsPath)))); }
  catch(err) {
    console.error('Check settings.json. '+(err instanceof SyntaxError?'Invalid JSON.':err.message));
    process.exitCode=1;
  }
}
