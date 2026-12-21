import pg from 'pg';
import {EventEmitter} from 'node:events';
import {Router,RequestHandler,Response} from 'express';
import {Actor} from './services';
import {pool} from './db';

// One dedicated LISTEN connection per API process fans committed stock changes out to SSE clients.
const bus=new EventEmitter();bus.setMaxListeners(0);
let listener:pg.Client|null=null,starting:Promise<void>|null=null,retry:NodeJS.Timeout|null=null;
function ensureListener(){
 if(listener||starting)return starting||Promise.resolve();
 starting=(async()=>{
  const client=new pg.Client({connectionString:process.env.DATABASE_URL});
  client.on('notification',msg=>{try{const p=JSON.parse(msg.payload||'{}');if(p.branch_id)bus.emit(p.branch_id,p)}catch{}});
  const lost=()=>{if(listener!==client)return;listener=null;client.end().catch(()=>{});bus.emit('*reset');if(!retry)retry=setTimeout(()=>{retry=null;if(bus.listenerCount('*reset'))void ensureListener().catch(()=>{})},3000)};
  client.on('error',lost);client.on('end',lost);
  await client.connect();await client.query('LISTEN stock_live');listener=client;
 })().finally(()=>{starting=null});
 return starting;
}

const n=(v:unknown)=>Number(v)||0;
export async function liveStockSnapshot(a:Actor){
 const db=await pool.connect();
 try{
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const items=(await db.query(`SELECT m.id,m.name,m.strength,m.form,m.base_unit,m.reorder_level,
    COALESCE(sum(b.quantity) FILTER (WHERE b.status='AVAILABLE' AND b.expiry>=current_date),0)::bigint on_hand,
    COALESCE(sum(b.quantity) FILTER (WHERE b.status<>'AVAILABLE' OR b.expiry<current_date),0)::bigint blocked,
    COALESCE(sum(b.quantity) FILTER (WHERE b.status='AVAILABLE' AND b.expiry BETWEEN current_date AND current_date+30),0)::bigint expiring_30,
    COALESCE(sum(b.quantity*b.cost_paisa) FILTER (WHERE b.status='AVAILABLE' AND b.expiry>=current_date),0)::bigint cost_value_paisa,
    (SELECT max(mv.created_at) FROM movements mv JOIN batches bb ON bb.id=mv.batch_id WHERE bb.medicine_id=m.id) last_change
   FROM medicines m LEFT JOIN batches b ON b.medicine_id=m.id AND b.branch_id=m.branch_id
   WHERE m.branch_id=$1 AND m.active GROUP BY m.id ORDER BY m.name LIMIT 2000`,[a.branch_id])).rows
   .map(r=>({...r,on_hand:n(r.on_hand),blocked:n(r.blocked),expiring_30:n(r.expiring_30),cost_value_paisa:n(r.cost_value_paisa),reorder_level:n(r.reorder_level)}));
  const movements=(await db.query(`SELECT mv.id,mv.type,mv.quantity_base,mv.reason,mv.created_at,b.batch_code,m.id medicine_id,m.name medicine,m.base_unit,u.name actor
   FROM movements mv JOIN batches b ON b.id=mv.batch_id JOIN medicines m ON m.id=b.medicine_id LEFT JOIN users u ON u.id=mv.actor_id
   WHERE mv.branch_id=$1 ORDER BY mv.created_at DESC,mv.id DESC LIMIT 60`,[a.branch_id])).rows;
  const today=(await db.query(`SELECT COALESCE(sum(-quantity_base) FILTER (WHERE quantity_base<0),0)::bigint units_out,COALESCE(sum(quantity_base) FILTER (WHERE quantity_base>0),0)::bigint units_in,count(*)::int changes
   FROM movements WHERE branch_id=$1 AND (created_at AT TIME ZONE 'Asia/Karachi')::date=(now() AT TIME ZONE 'Asia/Karachi')::date`,[a.branch_id])).rows[0];
  await db.query('COMMIT');
  return{generated_at:new Date().toISOString(),items,movements,today:{units_out:n(today.units_out),units_in:n(today.units_in),changes:n(today.changes)}};
 }catch(e){await db.query('ROLLBACK').catch(()=>{});throw e}finally{db.release()}
}

export function liveStockRoutes(permit:(p:string)=>RequestHandler){const r=Router(),actor=(res:Response)=>res.locals.actor as Actor;
 r.get('/live/stock',permit('catalog:read'),async(_req,res)=>{res.json(await liveStockSnapshot(actor(res)))});
 r.get('/live/stream',permit('catalog:read'),async(req,res)=>{const a=actor(res);await ensureListener();
  res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store','Connection':'keep-alive','X-Accel-Buffering':'no'});res.write('retry: 3000\n\nevent: ready\ndata: {}\n\n');
  const onChange=(p:unknown)=>res.write('event: stock\ndata: '+JSON.stringify(p)+'\n\n'),onReset=()=>res.write('event: reset\ndata: {}\n\n');
  bus.on(a.branch_id,onChange);bus.on('*reset',onReset);
  const ping=setInterval(()=>res.write(': ping\n\n'),20000);
  // Close periodically so the browser reconnects and the session is re-validated by the normal auth middleware.
  const rotate=setTimeout(()=>res.end(),5*60000);
  req.on('close',()=>{clearInterval(ping);clearTimeout(rotate);bus.off(a.branch_id,onChange);bus.off('*reset',onReset)});
 });
 return r;
}
