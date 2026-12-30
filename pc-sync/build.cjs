'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const base=process.cwd(),site=path.resolve('docs/pc'),snap=path.resolve('.sync-private/pc-snapshot');
const read=f=>JSON.parse(fs.readFileSync(f,'utf8'));
const rows=read(path.join(snap,'manuals.json')),events=read(path.join(snap,'events.json')),report=read(path.join(snap,'report.json'));
const groups={master_game:'games',master_opening:'books',classic:'classics',ancient_endgame:'ancient',modern_endgame:'modern',strategy:'strategy'};
const order=Object.values(groups),fields=['_id','title','subtitle','type','category','eventName','roundName','bookOrder','catalogOrder','sequenceNo','levelNo','redPlayer','blackPlayer','result','sourceDate','sourceUpdatedAt','sourceTitle','tags','opening'];
const pick=(r,keys)=>Object.fromEntries(keys.filter(k=>r[k]!==undefined).map(k=>[k,r[k]]));
const number=v=>v==null||v===''||!Number.isFinite(Number(v))?999999:Number(v);
const cmp=(a,b)=>String(a||'').localeCompare(String(b||''),'zh-CN',{numeric:true});
function shardIndex(id){let h=5381;for(let i=0;i<id.length;i++)h=((h*33)^id.charCodeAt(i))>>>0;return h%128;}
const shards=Array.from({length:128},()=>Object.create(null)),entries=[],ids=new Set();
for(const row of rows){
 if(row.status!=='published'||!groups[row.type])continue;
 if(!row._id||ids.has(row._id))throw Error('重复编号');
 ids.add(row._id);
 const group=groups[row.type],name=row.eventName||row.category||'未分类';
 entries.push({...pick(row,fields),_group:group,_collectionKey:group+'::'+name,totalMoves:(row.moves||[]).length,hasBranches:!!row.branches?.length});
 shards[shardIndex(row._id)][row._id]=row;
}
if(entries.length!==rows.filter(r=>groups[r.type]&&r.status==='published').length)throw Error('记录数异常');
entries.sort((a,b)=>order.indexOf(a._group)-order.indexOf(b._group)||(a._group==='games'?cmp(b.sourceDate,a.sourceDate):a._group==='strategy'?number(a.levelNo)-number(b.levelNo):number(a.bookOrder)-number(b.bookOrder)||cmp(a.eventName,b.eventName)||number(a.catalogOrder)-number(b.catalogOrder)||number(a.sequenceNo)-number(b.sequenceNo))||cmp(a._id,b._id));
const catalog=[],map=new Map();
for(const e of entries){
 let c=map.get(e._collectionKey);
 if(!c){c={key:e._collectionKey,group:e._group,name:e.eventName||e.category||'未分类',count:0,order:number(e.bookOrder),chapters:[],latestDate:'',firstLevel:number(e.levelNo)};map.set(c.key,c);catalog.push(c);}
 c.count++;if(cmp(e.sourceDate,c.latestDate)>0)c.latestDate=e.sourceDate;
 if(e.roundName){let ch=c.chapters.find(x=>x.name===e.roundName);if(!ch){ch={name:e.roundName,count:0,order:c.chapters.length+1};c.chapters.push(ch);}ch.count++;}
}
catalog.sort((a,b)=>order.indexOf(a.group)-order.indexOf(b.group)||(a.group==='games'?cmp(b.latestDate,a.latestDate):a.group==='strategy'?a.firstLevel-b.firstLevel:a.order-b.order)||cmp(a.name,b.name));
const byType={};entries.forEach(e=>byType[e.type]=(byType[e.type]||0)+1);
const sync={source:'wechat-cloud-published',snapshotDate:report.completedAt.slice(0,10),completedAt:report.completedAt,total:entries.length,byType,liveVerified:!(report.incompleteFields||[]).length,incompleteFields:report.incompleteFields||[],sha256:crypto.createHash('sha256').update(fs.readFileSync(path.join(snap,'manuals.json'))).update(fs.readFileSync(path.join(snap,'events.json'))).digest('hex')};
const publicEvents=events.filter(e=>e.name&&e.hidden!==true&&(!e.status||e.status==='published'||e.status==='active'||e.status==='finished'||e.status==='upcoming'||e.status==='ongoing')).map(e=>pick(e,['_id','tourId','name','place','startDate','endDate','rounds','url','source','lastSyncedAt','regulation','details','description']));
const stage=path.resolve('.sync-private/pc-stage');fs.mkdirSync(stage,{recursive:true});
const write=(f,data)=>fs.writeFileSync(path.join(stage,f),JSON.stringify(data));
write('site-data.json',{entries,catalog,bookCatalog:catalog.filter(c=>c.group==='books'),sync});
shards.forEach((s,i)=>write('rs-'+String(i).padStart(3,'0')+'.json',s));
write('events.json',publicEvents);write('live-updates.json',{source:'wechat-cloud-published',sourceGeneratedAt:report.completedAt,version:sync.sha256,manuals:[],events:[]});write('live-status.json',{status:sync.liveVerified?'success':'partial',incompleteFields:sync.incompleteFields,checkedAt:report.completedAt,sourceGeneratedAt:report.completedAt,manuals:entries.length,events:publicEvents.length,errors:[]});write('sync-report.json',{...sync,catalogs:catalog.length,events:publicEvents.length});
// Publish only after all files have been generated.
fs.mkdirSync(site,{recursive:true});
for(const file of fs.readdirSync(stage)){fs.copyFileSync(path.join(stage,file),path.join(site,file+'.tmp'));fs.renameSync(path.join(site,file+'.tmp'),path.join(site,file));}
fs.rmSync(stage,{recursive:true,force:true});
writeManifest();
console.log(JSON.stringify({records:entries.length,byType,catalogs:catalog.length,events:publicEvents.length,completedAt:report.completedAt}));

function writeManifest(){
 const manifest={schema:1,version:sync.sha256,completedAt:report.completedAt,total:entries.length};
 fs.writeFileSync(path.join(site,'manifest.json'),JSON.stringify(manifest));
 const live={source:'wechat-cloud-published',sourceGeneratedAt:report.completedAt,version:sync.sha256,manuals:[],events:[]};
 fs.writeFileSync(path.join(site,'live-updates.json'),JSON.stringify(live));
}

// Publish changes relative to the fixed snapshot already hosted on the PC site.
const {hash}=require('./fingerprint.cjs');
const baseline=require('./baseline.json'),records={},changed=new Set(),removed=[];
for(const row of rows){
 if(row.status!=='published'||!groups[row.type])continue;
 if(baseline.hashes[row._id]!==hash(row)){records[row._id]=row;changed.add(row._id);}
}
for(const id of Object.keys(baseline.hashes))if(!ids.has(id))removed.push(id);
const delta={schema:2,base:baseline.base,version:sync.sha256,sourceGeneratedAt:report.completedAt,
 entries:entries.filter(e=>changed.has(e._id)),order:entries.map(e=>e._id),records,removed,catalog,
 bookCatalog:catalog.filter(c=>c.group==='books'),events:publicEvents,sync};
fs.writeFileSync(path.join(site,'delta.json'),JSON.stringify(delta));
console.log('PC delta',changed.size,'changed,',removed.length,'removed');
