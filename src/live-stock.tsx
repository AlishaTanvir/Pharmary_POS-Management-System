import React,{useEffect,useMemo,useRef,useState} from 'react';
import {isAndroidApp} from './api-request';

type Api=(path:string,method?:string,body?:unknown)=>Promise<any>;
type Item={id:string;name:string;strength:string;form:string;base_unit:string;reorder_level:number;on_hand:number;blocked:number;expiring_30:number;cost_value_paisa:number;last_change:string|null};
type Movement={id:string;type:string;quantity_base:number;reason:string;created_at:string;batch_code:string;medicine_id:string;medicine:string;base_unit:string;actor:string|null};
type Snapshot={generated_at:string;items:Item[];movements:Movement[];today:{units_out:number;units_in:number;changes:number}};
type Filter='all'|'low'|'out'|'expiring';

const rupees=(p:number)=>'Rs '+(p/100).toLocaleString('en-PK',{maximumFractionDigits:0});
const time=(s:string)=>new Date(s).toLocaleTimeString('en-PK',{hour:'2-digit',minute:'2-digit',second:'2-digit'});
const label=(t:string)=>t.replace(/_/g,' ').toLowerCase().replace(/^./,c=>c.toUpperCase());

export function LiveStock({api}:{api:Api}){
 const[snap,setSnap]=useState<Snapshot|null>(null),[status,setStatus]=useState<'connecting'|'live'|'polling'|'offline'>('connecting'),[error,setError]=useState(''),[filter,setFilter]=useState<Filter>('all'),[search,setSearch]=useState(''),[flash,setFlash]=useState<Set<string>>(new Set());
 const prev=useRef<Map<string,number>>(new Map()),timer=useRef<number|undefined>(undefined),inFlight=useRef(false),again=useRef(false);

 async function refresh(){
  if(inFlight.current){again.current=true;return}
  inFlight.current=true;
  try{
   const d:Snapshot=await api('/live/stock');setError('');
   const changed=new Set<string>();
   if(prev.current.size)for(const i of d.items){const before=prev.current.get(i.id);if(before!==undefined&&before!==i.on_hand)changed.add(i.id)}
   prev.current=new Map(d.items.map(i=>[i.id,i.on_hand]));setSnap(d);
   if(changed.size){setFlash(changed);window.setTimeout(()=>setFlash(new Set()),2500)}
  }catch(e){setError(e instanceof Error?e.message:'Unable to load stock.')}
  finally{inFlight.current=false;if(again.current){again.current=false;void refresh()}}
 }
 // Many movements commit together (one sale touches several batches); coalesce them into one refresh.
 const schedule=()=>{window.clearTimeout(timer.current);timer.current=window.setTimeout(()=>void refresh(),250)};

 useEffect(()=>{
  void refresh();
  if(isAndroidApp()||typeof EventSource==='undefined'){setStatus('polling');const t=window.setInterval(()=>void refresh(),5000);return()=>window.clearInterval(t)}
  const es=new EventSource('/api/live/stream');
  es.addEventListener('ready',()=>{setStatus('live');schedule()});
  es.addEventListener('stock',schedule);es.addEventListener('reset',schedule);
  es.onerror=()=>setStatus(es.readyState===EventSource.CLOSED?'offline':'connecting');
  return()=>{es.close();window.clearTimeout(timer.current)};
 },[]);

 const stats=useMemo(()=>{const items=snap?.items||[];return{
  products:items.length,
  out:items.filter(i=>i.on_hand<=0).length,
  low:items.filter(i=>i.on_hand>0&&i.on_hand<=i.reorder_level).length,
  expiring:items.filter(i=>i.expiring_30>0).length,
  value:items.reduce((s,i)=>s+i.cost_value_paisa,0)}},[snap]);

 const rows=useMemo(()=>{const q=search.trim().toLowerCase();return(snap?.items||[]).filter(i=>
  (filter==='all'||(filter==='out'&&i.on_hand<=0)||(filter==='low'&&i.on_hand>0&&i.on_hand<=i.reorder_level)||(filter==='expiring'&&i.expiring_30>0))&&
  (!q||i.name.toLowerCase().includes(q))).sort((a,b)=>(a.on_hand-a.reorder_level)-(b.on_hand-b.reorder_level))},[snap,filter,search]);

 const state=(i:Item)=>i.on_hand<=0?['out','Out of stock']:i.on_hand<=i.reorder_level?['low','Reorder']:['ok','In stock'];
 const statusText={connecting:'Connecting…',live:'Live',polling:'Auto-refresh 5s',offline:'Disconnected'}[status];

 return <div className="live-stock">
  <div className="toolbar live-head">
   <div><h2>Live stock monitor</h2><span className="muted">Updates the moment a sale, receipt, return, count or transfer changes stock{snap&&<> · last update {time(snap.generated_at)}</>}</span></div>
   <span className={'live-pill '+status} role="status"><span className="dot" aria-hidden="true"/>{statusText}</span>
  </div>
  {error&&<div className="error" role="alert">{error}</div>}
  <div className="live-tiles">
   <button className={'live-tile'+(filter==='all'?' on':'')} onClick={()=>setFilter('all')}><span>Products</span><strong>{stats.products}</strong><small>{rupees(stats.value)} at cost</small></button>
   <button className={'live-tile bad'+(filter==='out'?' on':'')} onClick={()=>setFilter('out')}><span>Out of stock</span><strong>{stats.out}</strong><small>no sellable units</small></button>
   <button className={'live-tile warn'+(filter==='low'?' on':'')} onClick={()=>setFilter('low')}><span>At/below reorder</span><strong>{stats.low}</strong><small>needs purchasing</small></button>
   <button className={'live-tile warn'+(filter==='expiring'?' on':'')} onClick={()=>setFilter('expiring')}><span>Expiring ≤ 30 days</span><strong>{stats.expiring}</strong><small>products affected</small></button>
   <div className="live-tile"><span>Today's movement</span><strong>{snap?.today.changes??0}</strong><small>−{snap?.today.units_out??0} out · +{snap?.today.units_in??0} in</small></div>
  </div>
  <div className="live-grid">
   <section className="panel">
    <div className="panel-body live-table-head"><h3>Stock levels</h3><input type="search" placeholder="Filter medicines" aria-label="Filter medicines" value={search} onChange={e=>setSearch(e.target.value)}/></div>
    <div className="scroll"><table><thead><tr><th>MEDICINE</th><th>ON HAND</th><th>REORDER AT</th><th>EXPIRING ≤30D</th><th>BLOCKED</th><th>STATUS</th></tr></thead>
     <tbody>{rows.map(i=>{const[k,t]=state(i);return <tr key={i.id} className={flash.has(i.id)?'live-flash':''}>
      <td><strong>{i.name}</strong> <span className="muted">{i.strength} {i.form}</span></td>
      <td><strong>{i.on_hand.toLocaleString()}</strong> <span className="muted">{i.base_unit}s</span><div className="live-bar" aria-hidden="true"><i className={k} style={{width:Math.min(100,i.reorder_level?i.on_hand/(i.reorder_level*3)*100:100)+'%'}}/></div></td>
      <td>{i.reorder_level}</td><td>{i.expiring_30||'—'}</td><td>{i.blocked||'—'}</td>
      <td><span className={'live-badge '+k}>{t}</span></td></tr>})}
      {snap&&!rows.length&&<tr><td colSpan={6} className="muted">No medicines match this view.</td></tr>}</tbody></table></div>
   </section>
   <section className="panel">
    <div className="panel-body"><h3>Recent stock changes</h3></div>
    <ol className="live-feed">{(snap?.movements||[]).map(m=><li key={m.id} className={flash.has(m.medicine_id)?'live-flash':''}>
     <span className={'live-qty '+(m.quantity_base<0?'neg':'pos')}>{m.quantity_base>0?'+':''}{m.quantity_base}</span>
     <div><strong>{m.medicine}</strong> <span className="muted">batch {m.batch_code}</span><br/><small className="muted">{label(m.type)} · {m.actor||'system'} · {time(m.created_at)}</small></div></li>)}
     {snap&&!snap.movements.length&&<li className="muted">No stock movements yet.</li>}</ol>
   </section>
  </div>
 </div>;
}
