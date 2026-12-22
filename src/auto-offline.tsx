import React,{FormEvent,useEffect,useRef,useState} from 'react';
import {isAndroidApp} from './api-request';
import {checkConnection,useConnection} from './connection';
import {clearPhoneStore,finishPhone,installSnapshot,phoneOfflineEnabled,phoneStore,setPhoneOfflineEnabled,syncPhone} from './mobile-offline';

type Api=(path:string,method?:string,body?:unknown)=>Promise<any>;
export type ArmState={mode:'disabled'|'armed'|'no-shift'|'manual-active'|'attention'|'conflict';message?:string;synced?:number;expires_at?:string;medicines?:number};

/**
 * Keeps this till ready for an outage and switches pages automatically:
 * online -> refresh the offline snapshot every 30 s; connection lost -> open Offline counter;
 * connection back -> sync offline sales, then return to the page the cashier was on.
 */
export function useAutoOffline({api,enabled,page}:{api:Api;enabled:boolean;page:string}){
 const conn=useConnection(),[arm,setArm]=useState<ArmState|null>(null),[notice,setNotice]=useState('');
 const returnTo=useRef<string|null>(null),busy=useRef(false),pageRef=useRef(page);pageRef.current=page;
 const active=enabled;

 async function tick(){
  if(!active||busy.current||conn!=='online')return;busy.current=true;
  try{
   const r:ArmState=isAndroidApp()?await phoneArm(api):await api('/offline/auto/arm','POST');setArm(r);
   if(returnTo.current&&r.mode!=='attention'){
    const back=returnTo.current;returnTo.current=null;
    setNotice(r.mode==='conflict'?`Back online. ${r.synced||0} offline sale(s) synced; some need review in Sync review.`:`Back online. ${r.synced||0} offline sale(s) synced.`);
    if(pageRef.current==='offline')location.hash=back;
   }
  }catch{/* connection module reports the outage */}
  finally{busy.current=false}
 }
 // Refresh while online; faster while finishing a reconnect.
 useEffect(()=>{if(!active||conn!=='online')return;void tick();const t=window.setInterval(()=>void tick(),returnTo.current?5000:30000);return()=>window.clearInterval(t)},[active,conn]);
 // Notice an outage within ~10 s even when the till is idle.
 useEffect(()=>{if(!active||conn!=='online')return;const t=window.setInterval(()=>void checkConnection(),10000);return()=>window.clearInterval(t)},[active,conn]);
 // Outage: jump to the prepared offline counter.
 useEffect(()=>{if(!active||conn==='online'||arm?.mode!=='armed')return;if(pageRef.current!=='offline'){returnTo.current=pageRef.current;location.hash='offline'}setNotice('')},[active,conn]);
 useEffect(()=>{if(!notice)return;const t=window.setTimeout(()=>setNotice(''),8000);return()=>window.clearTimeout(t)},[notice]);
 return{conn,arm,notice,offlineMode:active&&conn!=='online'&&arm?.mode==='armed',refresh:tick};
}

/** Android: sync and finish the previous phone session, then keep a fresh snapshot on the phone. */
async function phoneArm(api:Api):Promise<ArmState>{
 if(!phoneOfflineEnabled())return{mode:'disabled'};
 let s=phoneStore(),synced=0;
 if(s&&s.phase!=='FINISHED'&&s.sales.length){
  await syncPhone();s=phoneStore()!;synced=s.sales.filter(x=>x.status==='SYNCED').length;
  if(s.sales.some(x=>x.status==='CONFLICT'))return{mode:'conflict',synced,message:'Some offline sales need manager review in Sync review before this phone can prepare again.'};
  if(s.sales.some(x=>x.status!=='SYNCED'))return{mode:'attention',synced,message:'Offline sales are still being synchronized. They will retry automatically.'};
  await finishPhone();s=phoneStore();
 }
 const current=s&&s.phase==='ACTIVE'?{device_id:s.snapshot.device_id,secret:s.secret}:{};
 const r=await api('/offline/mobile/arm','POST',current);
 if(r.snapshot)installSnapshot(r.snapshot,r.secret);
 else if(r.mode!=='armed'&&phoneStore()&&!phoneStore()!.sales.some(x=>x.status!=='SYNCED'))clearPhoneStore();
 return{mode:r.mode,message:r.message,synced,expires_at:r.expires_at,medicines:r.medicines};
}

function PhoneOfflineSettings({arm,onChanged}:{arm:ArmState|null;onChanged:()=>void}){
 const[enabled,setEnabled]=useState(phoneOfflineEnabled()),[error,setError]=useState('');
 function toggle(next:boolean){setError('');
  if(!next){const s=phoneStore();if(s&&s.sales.some(x=>x.status!=='SYNCED')){setError('Offline sales on this phone have not synced yet. Wait for them to sync, then turn it off.');return}}
  setPhoneOfflineEnabled(next);setEnabled(next);onChanged()}
 const state=!enabled?'Off':arm?.mode==='armed'?`Ready: ${arm.medicines} medicines saved on this phone`:arm?.message||'Preparing…';
 return <section className="panel auto-offline-card"><div className="panel-body">
  <div className="auto-offline-head"><div><h2>Automatic offline mode (this phone)</h2><p className="muted">When the internet drops, this phone switches to offline cash sales by itself. Sales are saved on the phone and sync automatically when the internet returns.</p></div>
   <span className={'live-badge '+(enabled&&arm?.mode==='armed'?'ok':enabled?'low':'out')}>{state}</span></div>
  {error&&<p className="error" role="alert">{error}</p>}
  <button type="button" className="button secondary" onClick={()=>toggle(!enabled)}>{enabled?'Turn off on this phone':'Turn on for this phone'}</button>
  <small>Needs an open cash shift. Cash sales of unrestricted medicines only. Anyone who can open this app on the phone can make offline sales, so keep the phone locked.</small>
 </div></section>;
}

export function AutoOfflineNotice({notice,offlineMode}:{notice:string;offlineMode:boolean}){
 if(offlineMode)return <div className="auto-offline-note offline" role="status"><strong>Offline mode.</strong> Connection lost. Cash sales are saved on this device and will sync automatically when the connection returns.</div>;
 if(notice)return <div className="auto-offline-note" role="status">{notice}</div>;
 return null;
}

export function AutoOfflineSettings({api,arm,onChanged}:{api:Api;arm:ArmState|null;onChanged:()=>void}){
 const[enabled,setEnabled]=useState<boolean|null>(null),[open,setOpen]=useState(false),[pin,setPin]=useState(''),[password,setPassword]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
 useEffect(()=>{if(!isAndroidApp())api('/offline/auto').then(r=>setEnabled(r.enabled)).catch(()=>setEnabled(null))},[]);
 if(isAndroidApp())return <PhoneOfflineSettings arm={arm} onChanged={onChanged}/>;
 if(enabled===null)return null;
 async function submit(e:FormEvent,next:boolean){e.preventDefault();setBusy(true);setError('');
  try{await api('/offline/auto/settings','POST',{enabled:next,password,pin:pin||undefined});setEnabled(next);setOpen(false);setPin('');setPassword('');onChanged()}
  catch(err){setError(err instanceof Error?err.message:'Unable to save.')}finally{setBusy(false)}}
 const state=!enabled?'Off':arm?.mode==='armed'?`Ready: ${arm.medicines} medicines prepared for offline sale`:arm?.message||'Preparing…';
 return <section className="panel auto-offline-card">
  <div className="panel-body">
   <div className="auto-offline-head"><div><h2>Automatic offline mode</h2><p className="muted">When the server or database goes down, this till switches to offline cash sales by itself, and syncs them and switches back when the connection returns.</p></div>
    <span className={'live-badge '+(enabled&&arm?.mode==='armed'?'ok':enabled?'low':'out')}>{state}</span></div>
   {!open&&<button type="button" className="button secondary" onClick={()=>setOpen(true)}>{enabled?'Change PIN or turn off':'Turn on automatic offline mode'}</button>}
   {open&&<form className="auto-offline-form" onSubmit={e=>submit(e,true)}>
    <label>Offline PIN (8+ characters){enabled?' — leave blank to keep the current PIN':''}<input type="password" autoComplete="new-password" minLength={8} value={pin} onChange={e=>setPin(e.target.value)} required={!enabled}/></label>
    <label>Your password to approve<input type="password" autoComplete="current-password" value={password} onChange={e=>setPassword(e.target.value)} required/></label>
    {error&&<p className="error" role="alert">{error}</p>}
    <div className="auto-offline-actions"><button className="button" disabled={busy}>{enabled?'Save':'Turn on'}</button>
     {enabled&&<button type="button" className="button secondary" disabled={busy||!password} onClick={e=>submit(e as unknown as FormEvent,false)}>Turn off</button>}
     <button type="button" className="button secondary" onClick={()=>setOpen(false)}>Cancel</button></div>
    <small>The PIN is only asked for if the till stays offline and unused for more than 30 minutes. Offline mode allows cash sales of unrestricted medicines; discounts, credit, card payments and restricted medicines wait for the connection.</small>
   </form>}
  </div>
 </section>;
}
