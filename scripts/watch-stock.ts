// Prints every committed stock change straight from PostgreSQL (uses the stock_live triggers from migration 023).
import 'dotenv/config';
import pg from 'pg';

const db=new pg.Client({connectionString:process.env.DATABASE_URL});
await db.connect();
await db.query('LISTEN stock_live');
console.log('Watching stock changes in the database. Press Ctrl+C to stop.\n');

db.on('notification',async msg=>{
 try{
  const p=JSON.parse(msg.payload||'{}');
  if(p.kind!=='movement')return;
  const r=(await db.query(`SELECT m.name,b.batch_code,b.quantity,m.base_unit,
    (SELECT COALESCE(sum(x.quantity),0) FROM batches x WHERE x.medicine_id=m.id AND x.status='AVAILABLE') total
   FROM batches b JOIN medicines m ON m.id=b.medicine_id WHERE b.id=$1`,[p.batch_id])).rows[0];
  if(!r)return;
  const qty=(p.quantity>0?'+':'')+p.quantity;
  console.log(`${new Date().toLocaleTimeString()}  ${String(p.type).padEnd(17)} ${qty.padStart(6)}  ${r.name} (batch ${r.batch_code})  ->  batch now ${r.quantity}, total in stock ${r.total} ${r.base_unit}s`);
 }catch(e){console.error('Could not read change:',e instanceof Error?e.message:e)}
});
db.on('error',e=>{console.error('Database connection lost:',e.message);process.exit(1)});
