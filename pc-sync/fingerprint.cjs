'use strict';
const crypto=require('node:crypto');
const fields=['_id','status','type','title','subtitle','category','eventName','roundName','bookOrder','catalogOrder','sequenceNo','levelNo','redPlayer','blackPlayer','result','initialFen','moves','totalMoves','branches','comments','branchComments','recordKind','sourceNotice','sourceUrl','sourceDate','sourceUpdatedAt','sourceTitle','tags','opening','sourceId','movesChinese'];
function canonical(x){
 if(Array.isArray(x))return x.map(canonical);
 if(x&&typeof x==='object')return Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])]));
 return x;
}
function hash(r){const p=Object.fromEntries(fields.filter(k=>r[k]!==undefined).map(k=>[k,r[k]]));return crypto.createHash('sha256').update(JSON.stringify(canonical(p))).digest('hex');}
module.exports={hash};
