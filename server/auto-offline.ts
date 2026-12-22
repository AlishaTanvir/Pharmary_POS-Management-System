import type pg from 'pg';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {Router,RequestHandler,Response} from 'express';
import bcrypt from 'bcryptjs';
import {z} from 'zod';
import {pool,transaction} from './db';
import {Actor,audit} from './services';
import {BusinessError,localDate} from './domain';
import {activeShift} from './production-services';
import {receiptProfile} from './readiness-services';
import {localStore} from './local-store';
import {OfflineSnapshot,offlineQuote,offlineEvent} from './offline-domain';
import {authenticateDevice,finishDevice,tokenHash} from './offline-service';

/*
 Automatic offline mode for a single till.
 - While online the till holds NO central reservation: online selling is unaffected. A snapshot of all
   sellable unrestricted stock and prices is refreshed (only when it changed) into the local SQLite store.
 - When the server/database is unreachable the browser switches to the existing local Offline counter,
   already unlocked by a local session issued at the last refresh.
 - On reconnect, before any offline sale is synchronized, exactly the units those sales used are reserved
   (capped by real free stock), then the existing verified sync posts each sale once. Shortfalls become
   reviewable conflicts, never silent changes. The session is then finished and a fresh snapshot armed.
*/
const SNAPSHOT_HOURS=12,ROTATE_BEFORE_MS=6*3600000;
type Settings={enabled:boolean;pin_hash:string;updated_by:string;updated_at:string};
type Config={snapshot:OfflineSnapshot;secret:string;pin_hash:string;auto?:boolean};
export type ArmResult={mode:'disabled'|'armed'|'no-shift'|'manual-active'|'attention'|'conflict';message?:string;synced?:number;session?:string;expires_at?:string;medicines?:number};

function settingsTable(){const db=localStore().db;db.exec('CREATE TABLE IF NOT EXISTS auto_offline_settings(id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL)');return db}
/** Automatic offline mode is ON by default: the offline counter always mirrors the online stock and prices. */
export function autoSettings():Settings{const row=settingsTable().prepare('SELECT payload FROM auto_offline_settings WHERE id=1').get() as {payload:string}|undefined;return row?localStore().unseal<Settings>(row.payload):{enabled:true,pin_hash:'',updated_by:'',updated_at:''}}
function saveSettings(s:Settings){settingsTable().prepare('INSERT INTO auto_offline_settings(id,payload) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload').run(localStore().seal(s))}

const canonical=(v:unknown):unknown=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical((v as any)[k])])):v;
const contentHash=(s:OfflineSnapshot)=>createHash('sha256').update(JSON.stringify(canonical({u:s.user,sh:s.shift_id,p:s.profile,t:s.tax_bps,m:s.medicines,b:s.batches}))).digest('hex');
const localConfig=()=>localStore().configuration() as Config|null;
const localPhase=(c:Config|null)=>c?localStore().state(c.snapshot.device_id).phase:null;

async function buildSnapshot(db:pg.PoolClient,a:Actor,shiftId:string,deviceId:string):Promise<OfflineSnapshot>{
 const branch=(await db.query('SELECT * FROM branches WHERE id=$1',[a.branch_id])).rows[0];
 if(!branch.tax_confirmed)throw new BusinessError('Confirm the tax profile before automatic offline mode can prepare this till.',409);
 const batches=(await db.query(`SELECT b.id,b.medicine_id,b.batch_code,b.expiry::text expiry,
   GREATEST(0,b.quantity-COALESCE((SELECT sum(r.remaining) FROM offline_reservations r WHERE r.batch_id=b.id),0))::int quantity
  FROM batches b JOIN medicines m ON m.id=b.medicine_id
  WHERE b.branch_id=$1 AND m.active AND NOT m.restricted AND b.status='AVAILABLE' AND b.expiry>=$2::date
  ORDER BY b.medicine_id,b.expiry,b.id`,[a.branch_id,localDate()])).rows.filter(b=>b.quantity>0);
 const ids=[...new Set(batches.map(b=>b.medicine_id))];
 const medicines=(await db.query(`SELECT m.id,m.name,m.generic,m.strength,m.form,m.sku,m.barcode,m.base_unit,
   COALESCE((SELECT json_agg(json_build_object('id',u.id,'name',u.name,'factor',u.factor,'price_paisa',u.price_paisa) ORDER BY u.factor,u.id) FROM units u WHERE u.medicine_id=m.id),'[]') units
  FROM medicines m WHERE m.id=ANY($1::uuid[]) ORDER BY m.name,m.id`,[ids])).rows
  .map(m=>({...m,units:(m.units as any[]).map(u=>({...u,price_paisa:Number(u.price_paisa)}))})).filter(m=>m.units.length);
 const sellable=new Set(medicines.map(m=>m.id));
 const now=Date.now();
 return{device_id:deviceId,name:'Automatic offline till',user:{id:a.id,branch_id:a.branch_id,name:a.name,role:a.role},shift_id:shiftId,
  issued_at:new Date(now).toISOString(),expires_at:new Date(now+SNAPSHOT_HOURS*3600000).toISOString(),
  invoice_prefix:`${branch.invoice_prefix}-OFF-${deviceId.slice(0,8)}`,profile:receiptProfile(branch),tax_bps:branch.tax_bps,
  medicines,batches:batches.filter(b=>sellable.has(b.medicine_id)).map(b=>({id:b.id,medicine_id:b.medicine_id,batch_code:b.batch_code,expiry:b.expiry,quantity:b.quantity,status:'AVAILABLE'}))};
}

/** Removes idle automatic devices (no sales, no reservations) for a shift. Safe to call repeatedly. */
async function dropIdleAuto(db:pg.PoolClient,shiftId:string){
 await db.query(`DELETE FROM offline_devices d WHERE d.shift_id=$1 AND d.auto AND d.status='ACTIVE'
  AND NOT EXISTS(SELECT 1 FROM offline_reservations r WHERE r.device_id=d.id)
  AND NOT EXISTS(SELECT 1 FROM sync_events e WHERE e.device_id=d.id)
  AND NOT EXISTS(SELECT 1 FROM sales s WHERE s.offline_device_id=d.id)`,[shiftId]);
}

/**
 * Called by the sync loop before posting events of an automatic device: reserves, once, exactly the units
 * the local sales consumed (replayed in the same FEFO order), capped by free stock.
 */
/** Reserves, once, exactly the units the given offline sales consumed (replayed FEFO against the device's own server snapshot), capped by free stock. */
async function reserveUsage(db:pg.PoolClient,deviceId:string,events:{input:any;sold_at:string}[]){
 const device=(await db.query('SELECT d.*,u.name user_name FROM offline_devices d JOIN users u ON u.id=d.user_id WHERE d.id=$1 FOR UPDATE OF d',[deviceId])).rows[0];
 if(!device||device.status!=='ACTIVE'||!device.auto)return;
 if((await db.query('SELECT 1 FROM offline_reservations WHERE device_id=$1 LIMIT 1',[device.id])).rowCount)return;
 const snapshot=device.snapshot as OfflineSnapshot;
 const remaining:Record<string,number>=Object.fromEntries(snapshot.batches.map(b=>[b.id,b.quantity]));const used:Record<string,number>={};
 for(const e of events){try{const q=offlineQuote(snapshot,remaining,e.input,e.sold_at);for(const l of q.lines)for(const b of l.allocations)used[b.id]=(used[b.id]||0)+b.quantity_base;Object.assign(remaining,q.remaining)}catch{/* the verified sync will report this sale as a conflict */}}
 const ids=Object.keys(used).sort();if(!ids.length)return;
 const free=new Map((await db.query(`SELECT b.id,GREATEST(0,b.quantity-COALESCE((SELECT sum(r.remaining) FROM offline_reservations r WHERE r.batch_id=b.id),0))::int free FROM batches b WHERE b.id=ANY($1::uuid[]) ORDER BY b.id FOR UPDATE`,[ids])).rows.map(r=>[r.id,r.free]));
 const reserved:{batch_id:string;needed:number;reserved:number}[]=[];
 for(const id of ids){const n=Math.min(used[id],free.get(id)||0);if(n>0)await db.query('INSERT INTO offline_reservations(device_id,batch_id,allocated,remaining) VALUES($1,$2,$3,$3)',[device.id,id,n]);reserved.push({batch_id:id,needed:used[id],reserved:n})}
 await audit(db,{id:device.user_id,branch_id:device.branch_id,name:device.user_name,role:snapshot.user.role},'OFFLINE_AUTO_RESERVED_ON_RECONNECT',device.id,{sales:events.length,stock:reserved});
}

/** Called by the till's sync loop before posting events of an automatic device. */
export async function ensureAutoReservations(c:Config){
 if(!c.auto)return;
 const sales=localStore().sales().slice().reverse();// oldest first, the order they were made and will be synced
 if(!sales.length)return;
 await transaction(db=>reserveUsage(db,c.snapshot.device_id,sales.map(s=>s.event)));
}

async function issueSession(deviceId:string){localStore().db.prepare('DELETE FROM local_sessions WHERE expires_at<?').run(Date.now());return localStore().newSession(deviceId)}
let armLock:Promise<unknown>=Promise.resolve();
function serialized<T>(fn:()=>Promise<T>):Promise<T>{const next=armLock.then(fn,fn);armLock=next.catch(()=>{});return next}

/** Keep this till ready for an outage; on reconnect finish the previous offline session first. */
export async function arm(a:Actor,sync:(force:boolean)=>Promise<unknown>):Promise<ArmResult>{
 const settings=autoSettings();if(!settings?.enabled)return{mode:'disabled'};
 const store=localStore();let c=localConfig(),phase=localPhase(c);
 if(c&&phase==='STAGED')return{mode:'attention',message:'A manual offline preparation was interrupted. Open Offline counter and recover it.'};
 if(c&&phase==='ACTIVE'&&!c.auto)return{mode:'manual-active',message:'A manually prepared offline session is active on this till. Finish it to use automatic offline mode.'};
 let synced=0;
 // Reconnect path: offline sales exist on the current automatic session.
 if(c&&c.auto&&(phase==='ACTIVE'||phase==='CLOSING')&&store.sales().length){
  await sync(true);
  // Count every sale of this outage (the background loop may already have posted some).
  const sales=store.sales();synced=sales.filter(s=>s.status==='SYNCED').length;
  if(sales.some(s=>s.status==='CONFLICT'))return{mode:'conflict',synced,message:'Some offline sales need manager review in Sync review before this till can prepare again.'};
  if(sales.some(s=>s.status!=='SYNCED'))return{mode:'attention',synced,message:'Offline sales are still being synchronized. They will retry automatically.'};
  const fin=phase==='CLOSING'?c:store.beginFinish();
  await transaction(db=>finishDevice(db,fin.snapshot.device_id,fin.secret));store.finished();
  c=localConfig();phase=localPhase(c);
 }
 return transaction(async db=>{
  const shift=await activeShift(db,a,false);
  if(!shift){if(c?.auto&&phase==='ACTIVE'&&!store.sales().length){await dropIdleAuto(db,c.snapshot.shift_id);store.finished()}return{mode:'no-shift' as const,synced,message:'Open a cash shift to keep this till ready for offline sales.'}}
  const keep=c?.auto&&phase==='ACTIVE'&&c.snapshot.user.id===a.id&&c.snapshot.shift_id===shift.id&&!store.sales().length;
  const candidate=await buildSnapshot(db,a,shift.id,keep?c!.snapshot.device_id:randomUUID());
  if(keep&&contentHash(candidate)===contentHash(c!.snapshot)&&Date.parse(c!.snapshot.expires_at)-Date.now()>ROTATE_BEFORE_MS&&(await db.query("SELECT 1 FROM offline_devices WHERE id=$1 AND status='ACTIVE'",[c!.snapshot.device_id])).rowCount)
   return{mode:'armed' as const,synced,session:await issueSession(c!.snapshot.device_id),expires_at:c!.snapshot.expires_at,medicines:c!.snapshot.medicines.length};
  // Rotate: replace the idle automatic device with a fresh snapshot.
  if(c?.auto&&phase==='ACTIVE'&&store.sales().length)return{mode:'attention' as const,synced,message:'Offline sales are waiting to sync.'};
  const snapshot=keep?{...candidate,device_id:randomUUID()}:candidate;snapshot.invoice_prefix=snapshot.invoice_prefix.replace(/-OFF-[0-9a-f]{8}$/,'-OFF-'+snapshot.device_id.slice(0,8));
  await dropIdleAuto(db,shift.id);if(c?.auto)await dropIdleAuto(db,c.snapshot.shift_id);
  if((await db.query("SELECT 1 FROM offline_devices WHERE shift_id=$1 AND status='ACTIVE'",[shift.id])).rowCount)return{mode:'manual-active' as const,synced,message:'Another offline session is active for this shift. Finish it in Offline counter first.'};
  const secret=randomBytes(32).toString('hex');
  await db.query('INSERT INTO offline_devices(id,branch_id,user_id,shift_id,name,secret_hash,snapshot,expires_at,auto) VALUES($1,$2,$3,$4,$5,$6,$7,$8,true)',[snapshot.device_id,a.branch_id,a.id,shift.id,snapshot.name,tokenHash(secret),JSON.stringify(snapshot),snapshot.expires_at]);
  if(c&&phase==='ACTIVE')store.finished();
  store.stage({snapshot,secret,pin_hash:settings.pin_hash,auto:true} as Config);store.activate(snapshot.device_id);
  return{mode:'armed' as const,synced,session:await issueSession(snapshot.device_id),expires_at:snapshot.expires_at,medicines:snapshot.medicines.length};
 });
}

/** Shift close: release an idle automatic session; refuse while its offline sales are unsynchronized. */
export async function releaseAutoForShift(db:pg.PoolClient,shiftId:string){
 const c=localConfig();
 if(c?.auto&&c.snapshot.shift_id===shiftId&&localPhase(c)!=='FINISHED'){
  if(localStore().sales().some(s=>s.status!=='SYNCED'))throw new BusinessError('Offline sales from this till are still synchronizing. Wait for them to sync before closing the shift.',409);
  if(!localStore().sales().length)localStore().finished();
 }
 await dropIdleAuto(db,shiftId);
}

/* ---------- Android app: the phone keeps its own snapshot and outbox, the server only issues and verifies. ---------- */
const mobileArmInput=z.object({device_id:z.string().uuid().optional(),secret:z.string().regex(/^[a-f0-9]{64}$/).optional()});
export async function mobileArm(a:Actor,input:z.infer<typeof mobileArmInput>){
 return transaction(async db=>{
  let current:any=null;
  if(input.device_id&&input.secret){try{current=await authenticateDevice(db,input.device_id,input.secret)}catch{current=null}}
  const idle=async(id:string)=>!(await db.query('SELECT 1 FROM sync_events WHERE device_id=$1 UNION ALL SELECT 1 FROM offline_reservations WHERE device_id=$1 UNION ALL SELECT 1 FROM sales WHERE offline_device_id=$1 LIMIT 1',[id])).rowCount;
  const dropCurrent=async()=>{if(current&&current.status==='ACTIVE'&&current.auto&&await idle(current.id))await db.query('DELETE FROM offline_devices WHERE id=$1',[current.id])};
  const shift=await activeShift(db,a,false);
  if(!shift){await dropCurrent();return{mode:'no-shift' as const,message:'Open a cash shift to keep this phone ready for offline sales.'}}
  const keep=current&&current.status==='ACTIVE'&&current.auto&&current.user_id===a.id&&current.shift_id===shift.id&&await idle(current.id);
  const candidate=await buildSnapshot(db,a,shift.id,keep?current.id:randomUUID());
  if(keep&&contentHash(candidate)===contentHash(current.snapshot)&&Date.parse(current.snapshot.expires_at)-Date.now()>ROTATE_BEFORE_MS)
   return{mode:'armed' as const,unchanged:true,expires_at:current.snapshot.expires_at as string,medicines:current.snapshot.medicines.length as number};
  if(current&&current.status==='ACTIVE'&&!(await idle(current.id)))return{mode:'attention' as const,message:'Offline sales on this phone must sync before it can prepare again.'};
  await dropCurrent();
  const snapshot=keep?{...candidate,device_id:randomUUID()}:candidate;snapshot.name='Phone offline till';snapshot.invoice_prefix=snapshot.invoice_prefix.replace(/-OFF-[0-9a-f]{8}$/,'-OFF-'+snapshot.device_id.slice(0,8));
  if((await db.query("SELECT 1 FROM offline_devices WHERE shift_id=$1 AND status='ACTIVE'",[shift.id])).rowCount)return{mode:'manual-active' as const,message:'Another offline session (for example the Windows till) is active for your shift, so this phone cannot prepare one too.'};
  const secret=randomBytes(32).toString('hex');
  await db.query('INSERT INTO offline_devices(id,branch_id,user_id,shift_id,name,secret_hash,snapshot,expires_at,auto) VALUES($1,$2,$3,$4,$5,$6,$7,$8,true)',[snapshot.device_id,a.branch_id,a.id,shift.id,snapshot.name,tokenHash(secret),JSON.stringify(snapshot),snapshot.expires_at]);
  return{mode:'armed' as const,snapshot,secret,expires_at:snapshot.expires_at,medicines:snapshot.medicines.length};
 });
}
export function mobileOfflineRoutes(permit:(p:string)=>RequestHandler){const r=Router();
 r.post('/offline/mobile/arm',permit('sales:write'),async(req,res)=>res.json(await serialized(()=>mobileArm(res.locals.actor as Actor,mobileArmInput.parse(req.body??{})))));
 return r;
}
/** Device-authenticated (bearer secret, checked by the sync router) so a phone can sync even after its login session expired during the outage. */
export async function mobileReserve(secret:string,body:unknown){const input=z.object({device_id:z.string().uuid(),events:z.array(offlineEvent).max(500)}).parse(body);
 await transaction(async db=>{await authenticateDevice(db,input.device_id,secret);await reserveUsage(db,input.device_id,input.events)})}
export async function mobileFinish(secret:string,body:unknown){const input=z.object({device_id:z.string().uuid()}).parse(body);
 await transaction(async db=>{const d=await authenticateDevice(db,input.device_id,secret);if(d.status!=='ACTIVE')return;if(!d.auto)throw new BusinessError('Only automatic phone sessions can be finished here.',409);await finishDevice(db,d.id,secret)})}

const localCookie=(value:string)=>`offline_session=${value}; HttpOnly; SameSite=Strict; Path=/api/local; Max-Age=1800${process.env.COOKIE_SECURE==='true'?'; Secure':''}`;
export function autoOfflineRoutes(permit:(p:string)=>RequestHandler,sync:(force:boolean)=>Promise<unknown>){const r=Router(),actor=(res:Response)=>res.locals.actor as Actor;
 r.get('/offline/auto',permit('sales:write'),(_req,res)=>{const s=autoSettings();res.json({enabled:!!s?.enabled})});
 r.post('/offline/auto/settings',permit('sales:write'),async(req,res)=>{const input=z.object({enabled:z.boolean(),password:z.string().min(1).max(200),pin:z.string().min(8).max(80).optional()}).parse(req.body);const a=actor(res);
  const user=(await pool.query('SELECT password_hash FROM users WHERE id=$1',[a.id])).rows[0];if(!await bcrypt.compare(input.password,user.password_hash))throw new BusinessError('Re-authentication failed.',403);
  const current=autoSettings();  saveSettings({enabled:input.enabled,pin_hash:input.pin?await bcrypt.hash(input.pin,12):current.pin_hash,updated_by:a.id,updated_at:new Date().toISOString()});
  await transaction(db=>audit(db,a,input.enabled?'OFFLINE_AUTO_ENABLED':'OFFLINE_AUTO_DISABLED','till',{}));
  if(!input.enabled){const c=localConfig();if(c?.auto&&localPhase(c)==='ACTIVE'&&!localStore().sales().length){await transaction(db=>dropIdleAuto(db,c.snapshot.shift_id));localStore().finished()}if(c?.auto&&localPhase(localConfig())==='FINISHED')localStore().db.prepare('DELETE FROM local_sessions').run()}
  res.json({enabled:input.enabled})});
 r.post('/offline/auto/arm',permit('sales:write'),async(_req,res)=>{const result=await serialized(()=>arm(actor(res),sync));if(result.session)res.setHeader('Set-Cookie',localCookie(result.session));res.json({...result,session:undefined})});
 return r;
}
