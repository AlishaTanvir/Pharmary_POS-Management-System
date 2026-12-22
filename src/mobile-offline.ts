import {apiRequest} from './api-request';
import {offlineQuote,type OfflineSnapshot} from '../server/offline-domain';

/*
 On-device offline counter for the Android app. It answers the same /local/* calls as the Windows
 counter service, but keeps the snapshot and the sales outbox on the phone (app-private storage).
 Sales are posted with the device secret, so they sync even if the login session expired meanwhile.
*/
type Sale={event_id:string;event:any;input_hash:string;status:'PENDING'|'SYNCED'|'CONFLICT';attempts:number;message:string;sale_id:string|null};
type Store={snapshot:OfflineSnapshot;secret:string;phase:'ACTIVE'|'CLOSING'|'FINISHED';remaining:Record<string,number>;clock:number;sales:Sale[]};
const KEY='pharmacy-phone-offline',ENABLED='pharmacy-phone-offline-enabled';

function load():Store|null{try{const v=localStorage.getItem(KEY);return v?JSON.parse(v):null}catch{return null}}
function save(s:Store|null){if(s)localStorage.setItem(KEY,JSON.stringify(s));else localStorage.removeItem(KEY)}
export const phoneOfflineEnabled=()=>{try{return localStorage.getItem(ENABLED)==='1'}catch{return false}};
export function setPhoneOfflineEnabled(on:boolean){localStorage.setItem(ENABLED,on?'1':'0')}
export const phoneStore=load;
const digest=(v:unknown)=>JSON.stringify(v);
const fail=(message:string):never=>{throw Error(message)};

export function installSnapshot(snapshot:OfflineSnapshot,secret:string){
 const old=load();if(old&&old.phase!=='FINISHED'&&old.sales.length)fail('Offline sales on this phone must sync first.');
 save({snapshot,secret,phase:'ACTIVE',remaining:Object.fromEntries(snapshot.batches.map(b=>[b.id,b.quantity])),clock:Date.parse(snapshot.issued_at),sales:[]});
}
export function clearPhoneStore(){const s=load();if(s&&s.sales.some(x=>x.status!=='SYNCED'))fail('Offline sales on this phone have not synced yet.');save(null)}

function quote(s:Store,input:any){
 if(s.phase!=='ACTIVE')fail('Offline preparation is not active. Reconnect to finish it.');
 if(Date.now()<s.clock-60000)fail('Clock moved backwards. Reconnect before posting.');
 return offlineQuote(s.snapshot,s.remaining,input,new Date().toISOString());
}
function post(input:any){
 const s=load()??fail('This phone is not prepared for offline sales.');
 const old=s.sales.find(x=>x.event_id===input.idempotency_key);
 if(old){if(old.input_hash!==digest(input))fail('Checkout key reused with different details.');return old.event}
 if(input.cash_paisa===undefined)fail('Enter full cash tender.');
 const q=quote(s,input),soldAt=new Date().toISOString();
 const event={version:1,device_id:s.snapshot.device_id,event_id:input.idempotency_key,sold_at:soldAt,input,receipt:{number:`${s.snapshot.invoice_prefix}-${input.idempotency_key}`,subtotal_paisa:q.subtotal_paisa,tax_paisa:q.tax_paisa,total_paisa:q.total_paisa,change_paisa:q.change_paisa,allocations:q.lines.flatMap(l=>l.allocations.map(b=>({medicine_id:l.medicine_id,batch_code:b.batch_code!,expiry:b.expiry,quantity_base:b.quantity_base})))}};
 s.sales.unshift({event_id:event.event_id,event,input_hash:digest(input),status:'PENDING',attempts:0,message:'',sale_id:null});
 s.remaining=q.remaining;s.clock=Date.now();save(s);
 return event;
}

async function device(path:string,s:Store,body:unknown){
 const res=await apiRequest('/sync'+path,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+s.secret},body});
 const value=await res.json().catch(()=>({}));
 if(!res.ok){const e=Error(value.error||'Sync failed.') as Error&{status?:number};e.status=res.status;throw e}
 return value;
}
let syncing=false;
/** Posts pending sales once each. Network failures leave them pending for the next attempt. */
export async function syncPhone(){
 if(syncing)return{busy:true};syncing=true;let count=0;
 try{
  const s=load();if(!s)return{count:0};
  const pending=s.sales.filter(x=>x.status==='PENDING').reverse();if(!pending.length)return{count:0};
  await device('/reserve',s,{device_id:s.snapshot.device_id,events:s.sales.slice().reverse().map(x=>x.event)});
  for(const item of pending){
   try{const r=await device('/events',s,{device_id:s.snapshot.device_id,event:item.event});
    const cur=load()!,row=cur.sales.find(x=>x.event_id===item.event_id)!;row.status=r.status==='ACCEPTED'?'SYNCED':'CONFLICT';row.message=r.message||'';row.sale_id=r.sale_id||null;row.attempts++;save(cur);count++}
   catch(e){const cur=load()!,row=cur.sales.find(x=>x.event_id===item.event_id)!;row.attempts++;row.message=(e as Error).message;save(cur);break}
  }
  return{count};
 }finally{syncing=false}
}
/** Releases the server session once every sale is synced. */
export async function finishPhone(){
 const s=load();if(!s)return;
 if(s.sales.some(x=>x.status!=='SYNCED'))fail('Sync all sales and review conflicts before finishing.');
 if(s.phase==='ACTIVE'){s.phase='CLOSING';save(s)}
 await device('/finish',s,{device_id:s.snapshot.device_id});
 s.phase='FINISHED';save(s);
}

/** Same contract as the Windows local counter service (/api/local/*). */
export async function phoneLocal(path:string,method='GET',body?:any){
 const s=load();
 switch(path){
  case '/status':return{prepared:!!s,phase:s?.phase??null};
  case '/state':if(!s)fail('Turn on phone offline mode while online first.');return{snapshot:s!.snapshot,state:{phase:s!.phase,remaining:s!.remaining,clock:s!.clock},sales:s!.sales};
  case '/unlock':case '/lock':return{ok:true};
  case '/quote':return quote(s??fail('This phone is not prepared for offline sales.'),body);
  case '/sales':return post(body);
  case '/sync':return syncPhone();
  case '/finish':await finishPhone();return{ok:true};
  case '/recover':return{recovered:false};
 }
 return fail(`Unsupported offline request ${method} ${path}.`);
}
