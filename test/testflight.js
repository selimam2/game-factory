import assert from 'node:assert/strict';
import {provision} from '../lib/testflight.js';
const id='a'.repeat(24),slug='game-1234';
const values={APP_STORE_CONNECT_KEY_IDENTIFIER:'test-id',APP_STORE_CONNECT_PRIVATE_KEY:'test-private',
  CERTIFICATE_PRIVATE_KEY:'test-cert',APP_STORE_CONNECT_ISSUER_ID:'test-issuer'};
const opts={slug,owner:'studio',team:'trusted',token:'test-token',values};
const app={id,team_id:'trusted',repository:{url:'https://github.com/studio/game-1234'}};
const groups=[],vars=[],writes=[];
let visible=false,fail=true;
async function request(url,options) {
  assert.equal(options.redirect,'error');
  assert.equal(options.headers['x-auth-token'],'test-token');
  const path=new URL(url).pathname.slice('/api/v3/'.length);
  const json=data=>Response.json({data});
  if(path==='user/apps') return json(visible?[{id}]:[]);
  if(path==='apps/'+id) return json(app);
  if(options.method==='POST') writes.push(path);
  if(path==='apps/'+id+'/variable-groups'){
    if(options.body) groups.push({id:'group',...JSON.parse(options.body)});
    return json(groups);
  }
  assert.equal(path,'variable-groups/group/variables');
  if(options.body){
    const body=JSON.parse(options.body);
    assert.equal(body.secure,true);
    if(fail) {fail=false;return new Response('test-private',{status:503});}
    for(const {name,value} of body.variables){
      assert.equal(value,values[name]);
      vars.push({name,secure:true});
    }
  }
  return json(vars);
}
const run=overrides=>provision({...opts,...overrides},request);
assert.match((await run()).status,/Waiting/);
visible=true;
for(const options of [{team:'different'},{owner:'different'},{remote:'https://github.com.evil/studio/game-1234'}])
  assert.equal((await run(options)).appId,undefined);
assert.deepEqual(writes,[]);
await assert.rejects(run(),e=>!e.message.includes('test-private'));
assert.equal(groups.length,1);
vars.push({name:'CERTIFICATE_PRIVATE_KEY',secure:true});
const result=await run({remote:'git@github.com:studio/game-1234.git'});
assert.equal(result.appId,id);
assert.equal(vars.length,4);
assert.ok(!JSON.stringify(result).includes('test-private'));
await run({appId:id});
assert.equal(writes.length,3);
vars[0].secure=false;
assert.match((await run()).status,/insecure/);
assert.equal(writes.length,3);
console.log('TestFlight discovery, trust checks, retry, partial recovery and idempotency passed');
