import React,{useEffect,useState} from 'react';
import {apiRequest,isAndroidApp} from './api-request';

// Tracks whether the POS server and its PostgreSQL database are reachable, based on real requests.
export type Connection='online'|'server-down'|'database-down';
let state:Connection='online',checking:Promise<Connection>|null=null;
const listeners=new Set<(c:Connection)=>void>();
function set(next:Connection){if(next===state)return;state=next;listeners.forEach(l=>l(next))}

export async function checkConnection():Promise<Connection>{
 if(checking)return checking;
 checking=(async()=>{
  try{
   if(isAndroidApp()){const r=await apiRequest('/auth/me',{method:'GET',headers:{}});return r.status>=500?'database-down':'online'}
   const r=await fetch('/health',{cache:'no-store'});return r.ok?'online':'database-down';
  }catch{return 'server-down'}
 })().then(c=>{set(c);return c}).finally(()=>{checking=null});
 return checking;
}
/** Call after every API response (or network failure) so the indicator reflects reality. */
export function reportRequest(ok:boolean){if(ok)set('online');else void checkConnection()}
export function friendlyNetworkError(){return Error('Cannot reach the pharmacy server. Check that it is running; prepared counters can keep selling from Offline counter.')}

export function useConnection(){
 const[c,setC]=useState<Connection>(state);
 useEffect(()=>{listeners.add(setC);const back=()=>void checkConnection();window.addEventListener('online',back);window.addEventListener('offline',back);
  return()=>{listeners.delete(setC);window.removeEventListener('online',back);window.removeEventListener('offline',back)}},[]);
 // While disconnected, keep checking so the app recovers by itself.
 useEffect(()=>{if(c==='online')return;const t=window.setInterval(()=>void checkConnection(),10000);return()=>window.clearInterval(t)},[c]);
 return c;
}

export function ConnectionIndicator(){
 const c=useConnection();
 return <span className={'conn-indicator '+c} role="status"><span className="live-dot" aria-hidden="true"/>{c==='online'?'Online server':c==='database-down'?'Database unavailable':'Server unreachable'}</span>;
}

export function ConnectionBanner({page}:{page:string}){
 const c=useConnection(),[busy,setBusy]=useState(false);
 if(c==='online'||page==='offline')return null;
 return <div className="conn-banner" role="alert">
  <div><strong>{c==='database-down'?'The pharmacy database is not responding.':'The pharmacy server cannot be reached.'}</strong>
   <span> Online sales, stock and reports are paused and will resume automatically when the connection returns. If this counter was prepared before the outage, keep selling cash sales from the Offline counter.</span></div>
  <div className="conn-actions">{!isAndroidApp()&&<a className="button" href="#offline">Open Offline counter</a>}
   <button type="button" className="button secondary" disabled={busy} onClick={async()=>{setBusy(true);await checkConnection();setBusy(false)}}>{busy?'Checking…':'Retry now'}</button></div>
 </div>;
}
