// Minimal App Store Connect API client (https://developer.apple.com/documentation/appstoreconnectapi).
// Auth: the team key the factory already keeps for TestFlight (data/testflight.dpapi, see lib/testflight.js).
import {createSign,createPrivateKey,createHash} from 'node:crypto';

const BASE=process.env.ASC_API_BASE||'https://api.appstoreconnect.apple.com';

export function token({keyId,issuerId,privateKey},ttl=900){
  const b64=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
  const now=Math.floor(Date.now()/1000);
  const head=b64({alg:'ES256',kid:keyId,typ:'JWT'}), body=b64({iss:issuerId,iat:now,exp:now+ttl,aud:'appstoreconnect-v1'});
  const sig=createSign('SHA256').update(head+'.'+body)
    .sign({key:createPrivateKey(privateKey),dsaEncoding:'ieee-p1363'}).toString('base64url');
  return head+'.'+body+'.'+sig;
}

export const fromSigning=values=>({keyId:values.APP_STORE_CONNECT_KEY_IDENTIFIER,
  issuerId:values.APP_STORE_CONNECT_ISSUER_ID,privateKey:values.APP_STORE_CONNECT_PRIVATE_KEY});

export class AscError extends Error {
  constructor(method,path,status,errors){
    super(`App Store Connect ${method} ${path}: ${status} ${(errors||[]).map(e=>e.detail||e.title).join('; ')}`);
    Object.assign(this,{status,errors});
  }
}

/** creds: {keyId, issuerId, privateKey} or {jwt} (tests). request: fetch-compatible. */
export function asc(creds,request=fetch){
  let jwt=creds.jwt, exp=0;
  const auth=()=>{
    if(creds.jwt) return creds.jwt;
    if(Date.now()/1000>exp-60){ jwt=token(creds); exp=Date.now()/1000+900; }
    return jwt;
  };
  async function call(method,path,body){
    const r=await request(BASE+path,{method,headers:{authorization:'Bearer '+auth(),
      'content-type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(60000)});
    const text=await r.text();
    let json=null; try{json=text?JSON.parse(text):null}catch{}
    if(!r.ok) throw new AscError(method,path,r.status,json?.errors);
    return json;
  }
  const flat=d=>d&&({id:d.id,type:d.type,...d.attributes,_rel:d.relationships});
  const api={
    call,
    /** One resource, or null on 404. */
    async one(path){
      try{ return flat((await call('GET',path)).data); }
      catch(e){ if(e.status===404) return null; throw e; }
    },
    /** Every page of a collection. */
    async all(path){
      const out=[];
      let next=path+(path.includes('?')?'&':'?')+'limit=200';
      for(let i=0;next&&i<50;i++){
        const j=await call('GET',next);
        out.push(...(j.data||[]).map(flat));
        next=j.links?.next?j.links.next.replace(BASE,''):null;
      }
      return out;
    },
    async create(type,attributes,relationships,included){
      const data={type,...(attributes?{attributes}:{}),...(relationships?{relationships:rel(relationships)}:{})};
      return flat((await call('POST','/v1/'+type,{data,...(included?{included}:{})})).data);
    },
    async update(type,id,attributes,relationships){
      const data={type,id,...(attributes?{attributes}:{}),...(relationships?{relationships:rel(relationships)}:{})};
      return flat((await call('PATCH','/v1/'+type+'/'+id,{data})).data);
    },
    /** Reserve, upload and commit an asset (screenshots, review screenshots). */
    async upload(type,relationships,fileName,bytes){
      const reserved=await api.create(type,{fileName,fileSize:bytes.length},relationships);
      for(const op of reserved.uploadOperations||[]){
        const headers=Object.fromEntries((op.requestHeaders||[]).map(h=>[h.name,h.value]));
        const r=await request(op.url,{method:op.method,headers,body:bytes.subarray(op.offset,op.offset+op.length),
          signal:AbortSignal.timeout(120000)});
        if(!r.ok) throw new AscError(op.method,'upload '+fileName,r.status);
      }
      return api.update(type,reserved.id,{uploaded:true,
        sourceFileChecksum:createHash('md5').update(bytes).digest('hex')});
    },
  };
  return api;
}

// {app: ['apps', id]} → {app: {data: {type:'apps', id}}}; arrays of pairs become to-many.
function rel(map){
  const one=([type,id])=>({type,id});
  return Object.fromEntries(Object.entries(map).map(([k,v])=>[k,{data:Array.isArray(v[0])?v.map(one):one(v)}]));
}
