import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createPrivateKey } from 'node:crypto';

const names = ['APP_STORE_CONNECT_KEY_IDENTIFIER','APP_STORE_CONNECT_ISSUER_ID',
  'APP_STORE_CONNECT_PRIVATE_KEY','CERTIFICATE_PRIVATE_KEY'];

export async function readSigning(file) {
  const script = `
    $ErrorActionPreference='Stop'
    Add-Type -AssemblyName System.Security
    [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect(
      [IO.File]::ReadAllBytes($env:FACTORY_SIGNING_FILE),$null,
      [Security.Cryptography.DataProtectionScope]::CurrentUser))
  `;
  const { stdout } = await promisify(execFile)('powershell.exe',
    ['-NoProfile','-NonInteractive','-Command',script],
    {windowsHide:true,timeout:10000,env:{...process.env,FACTORY_SIGNING_FILE:file}});
  const data=JSON.parse(Buffer.from(stdout.trim(),'base64').toString('utf8'));
  if (createPrivateKey(data.values[names[2]]).asymmetricKeyType!=='ec' ||
      createPrivateKey(data.values[names[3]]).asymmetricKeyType!=='rsa') throw Error();
  return data;
}

export function githubRepo(url) {
  return /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(url)?.[1].toLowerCase();
}

export async function provision({token, owner, team, values, slug, remote, appId}, request=fetch) {
  const expected=(owner+'/'+slug).toLowerCase();
  if (remote && githubRepo(remote)!==expected) return {status:'Use the trusted GitHub repo '+expected};
  const api=async (path,body)=>{
    const r=await request('https://codemagic.io/api/v3/'+path,{
      method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{'x-auth-token':token,'content-type':'application/json'},
      body:body?JSON.stringify(body):undefined
    });
    if (!r.ok) throw Error();
    if (!body) return r.json();
  };
  async function list(path) {
    const items=[];
    for(let page=1;page<=50;page++){
      const result=await api(path+(path.includes('?')?'&':'?')+'page_size=100&page='+page);
      items.push(...result.data);
      if (!(result.total_pages>page)) return items;
    }
    throw Error();
  }
  const candidates=appId?[{id:appId}]:await list('user/apps?name='+encodeURIComponent(slug));
  const matches=[];
  for(const c of candidates){
    if (!/^[a-f0-9]{24}$/i.test(c.id)) throw Error();
    const {data:a}=await api('apps/'+c.id);
    if(a.id===c.id && !a.archived && a.team_id===team && githubRepo(a.repository?.url)===expected)
      matches.push(a);
  }
  if(matches.length!==1) return {status:matches.length||appId?'Check Codemagic app, team and GitHub repo':'Waiting for Codemagic to import '+expected};
  const id=matches[0].id, path='apps/'+id+'/variable-groups';
  const groups=async()=> (await list(path)).filter(g=>g.name==='ios_signing');
  let found=await groups();
  if(!found.length){ await api(path,{name:'ios_signing'}); found=await groups(); }
  if(found.length!==1 || !/^[\w-]+$/.test(found[0].id)) throw Error();
  const vars='variable-groups/'+found[0].id+'/variables';
  const current=await list(vars);
  if(current.some(v=>names.includes(v.name)&&!v.secure)) return {status:'Resolve insecure ios_signing variables in Codemagic'};
  const missing=names.filter(name=>!current.some(v=>v.name===name));
  if(missing.length) await api(vars,{secure:true,variables:missing.map(name=>({name,value:values[name]}))});
  const verified=missing.length?await list(vars):current;
  if(!names.every(name=>verified.some(v=>v.name===name&&v.secure))) throw Error();
  return {status:'Signing variables configured',appId:id,remote:remote||'https://github.com/'+expected+'.git'};
}
