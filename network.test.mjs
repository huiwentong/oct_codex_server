import {test} from 'node:test';
import assert from 'node:assert/strict';
import {clientFilter,networkPlan,subnet,unicast} from './network.mjs';
import {prepare} from './setup.mjs';

const eth={ip:'10.20.5.90',prefix:23,index:12,metric:25,physical:true,gateway:true,profile:'DomainAuthenticated'};
const vpn={ip:'172.27.0.1',prefix:30,index:3,metric:1,physical:false,gateway:true,profile:'Private'};
const base={address:eth.ip,port:8787,allowedSubnets:['10.20.4.0/23'],additionalClients:['172.20.0.7']};

test('CIDR is numeric across octet boundaries, including /31 and /32',()=>{
  const permit=clientFilter(eth.ip,base.additionalClients,[...base.allowedSubnets,'172.16.0.0/12','203.0.113.12/31','203.0.113.81/32']);
  for (const ip of ['10.20.4.0','10.20.5.255','172.16.0.0','172.31.255.255','203.0.113.12','203.0.113.13','203.0.113.81']) assert.ok(permit(ip));
  for (const ip of ['10.20.3.255','10.20.6.0','172.32.0.1','172.15.255.255','203.0.113.11','203.0.113.14','203.0.113.80','::1','10.20.04.1',undefined]) assert.ok(!permit(ip));
  assert.equal(subnet('192.168.233.239',19).cidr,'192.168.224.0/19');
});

test('explicit allowlist replaces the inferred LAN, keeping host management available',()=>{
  const permit=clientFilter(eth.ip,['172.24.1.1'],['10.0.2.128/25']);
  assert.ok(permit('10.0.2.135') && permit('172.24.1.1') && permit(eth.ip));
  assert.ok(!permit('10.20.5.91') && !permit('172.24.1.2'));
  assert.deepEqual(networkPlan({...base,allowedSubnets:[],additionalClients:[]}).remote,[]);
  assert.equal(clientFilter(eth.ip,[],[])('10.20.5.91'),false);
  assert.deepEqual(networkPlan({...base,allowedSubnets:['10.0.0.8/32','10.0.0.8/32']}).remote,['10.0.0.8','172.20.0.7']);
});

test('invalid endpoints, partial addresses, malformed CIDRs and wildcard profiles fail closed',()=>{
  for (const ip of ['0.0.0.0','localhost','::','127.0.0.1','169.254.0.2','10.1.02.3','224.0.0.1','255.255.255.255',null]) {
    assert.ok(!unicast(ip));
    assert.throws(()=>networkPlan({...base,address:ip}));
    assert.throws(()=>networkPlan({...base,additionalClients:[ip]}));
  }
  for (const sub of ['0.0.0.0/0','*','10.0.0.0/33','10.2.0.10/24','10.0.0.0/-1','10.0.0.0/8\n','::1/128','10.0.0.0','10.0.0.0/08',null]) {
    assert.throws(()=>networkPlan({...base,allowedSubnets:[sub]}));
    assert.throws(()=>clientFilter(eth.ip,[],[sub]));
  }
  for (const changes of [{port:'8787'},{port:22},{port:65536},{port:1234.2},{allowedSubnets:null},
    {additionalClients:'*'},{firewallProfiles:[]},{firewallProfiles:['Any']},{firewallProfiles:'Domain'}]) {
    assert.throws(()=>networkPlan({...base,...changes}));
  }
});

test('fresh install chooses a real interface, physical prefix, profile and custom port',()=>{
  const adapters=[vpn,{...eth,ip:'10.9.0.4',gateway:false,metric:2},{...eth,ip:'10.9.1.9',metric:40},eth];
  const fresh=prepare({adapters,port:10001});
  assert.equal(fresh.plan.address,eth.ip);
  assert.equal(fresh.plan.port,10001);
  assert.deepEqual(fresh.plan.remote,['10.20.4.0/23']);
  assert.deepEqual(fresh.plan.firewallProfiles,['Domain']);
  assert.equal(fresh.settings.sessionIdleSeconds,600);
  assert.equal(fresh.confirmPublic,false);
  assert.deepEqual(prepare({adapters,address:vpn.ip}).plan.remote,['172.27.0.0/30']);
  assert.ok(prepare({adapters:[{...eth,profile:'Public'}]}).confirmPublic);
  assert.throws(()=>prepare({adapters:[]}));
  assert.throws(()=>prepare({adapters,address:'10.255.9.1'}));
});

test('reinstallation respects old access boundaries, key settings and manual restrictions',()=>{
  const adapters=[eth,vpn];
  const old={address:eth.ip,port:9999,maxConcurrent:3,maxQueued:5,additionalClients:['172.20.3.2']};
  const upgraded=prepare({adapters},old);
  assert.ok(upgraded.changed && !upgraded.fresh);
  assert.deepEqual(upgraded.plan.remote,['10.20.5.0/24','172.20.3.2']);
  assert.deepEqual(upgraded.settings,{...old,allowedSubnets:['10.20.5.0/24'],firewallProfiles:['Domain']});
  const edited={...upgraded.settings,allowedSubnets:[],firewallProfiles:['Domain','Private']};
  const again=prepare({adapters},edited);
  assert.ok(!again.changed);
  assert.deepEqual(again.settings,edited);
  assert.throws(()=>prepare({adapters,address:vpn.ip},edited));
  assert.throws(()=>prepare({adapters:[vpn]},edited));
  assert.throws(()=>prepare({adapters},{...edited,maxConcurrent:0}));
});
