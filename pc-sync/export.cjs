'use strict';
const fs=require('node:fs'),path=require('node:path');
const out=path.resolve(process.argv[2]||'.sync-private/pc-snapshot');
let token='',expires=0;
async function oidc(){
 if(Date.now()<expires)return token;
 const u=new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);u.searchParams.set('audience','dashi-pc-sync');
 const r=await fetch(u,{headers:{Authorization:'Bearer '+process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN},signal:AbortSignal.timeout(20000)});
 if(!r.ok)throw Error('OIDC '+r.status);
 token=(await r.json()).value;expires=Date.now()+120000;return token;
}
async function page(kind,after,limit){
 const u=new URL('https://dashiqipu.cn/pc-sync-export');u.searchParams.set('kind',kind);u.searchParams.set('limit',limit);if(after)u.searchParams.set('after',after);
 for(let i=0;i<3;i++){
  try{
   const r=await fetch(u,{headers:{'X-Dashi-OIDC':await oidc()},signal:AbortSignal.timeout(35000)});
   if(!r.ok)throw Error('export HTTP '+r.status);
   const d=await r.json();if(!Array.isArray(d.rows)||!(d.next===null||typeof d.next==='string'))throw Error('invalid response');
   return d;
  }catch(e){if(i===2)throw e;await new Promise(r=>setTimeout(r,1000*(i+1)));}
 }
}
async function read(kind){
 let after='',limit=30;const rows=[],seen=new Set();
 for(;;){
  let d;try{d=await page(kind,after,limit);}catch(e){if(limit>1){limit=Math.max(1,Math.floor(limit/2));continue;}throw e;}
  for(const row of d.rows){if(!row._id||seen.has(row._id))throw Error('duplicate id');seen.add(row._id);rows.push(row);}
  if(!d.next)break;if(d.next===after)throw Error('cursor stalled');after=d.next;
 }
 return rows;
}
(async()=>{
 const manuals=await read('manuals'),events=await read('events');
 if(manuals.length<16000||events.length<100)throw Error('unexpectedly small snapshot');
 fs.mkdirSync(out,{recursive:true});
 for(const [name,data] of [['manuals.json',manuals],['events.json',events],['report.json',{completedAt:new Date().toISOString(),manuals:manuals.length,events:events.length}]])fs.writeFileSync(path.join(out,name),JSON.stringify(data));
 console.log('Exported',manuals.length,'manuals and',events.length,'public events');
})().catch(e=>{console.error(e.message);process.exitCode=1;});
