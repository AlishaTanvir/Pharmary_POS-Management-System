import {test,expect,Page} from '@playwright/test';
import {spawn} from 'node:child_process';
import {resolve} from 'node:path';
import pg from 'pg';

const run=(file:string,args:string[])=>new Promise<void>((ok,fail)=>{const child=spawn(file,args,{stdio:'ignore',windowsHide:true});child.once('error',fail);child.once('exit',code=>code===0?ok():fail(Error('pg_ctl failed: '+code)))});
const pgctl=resolve(process.env.ACCEPTANCE_PG_CTL||'node_modules/@embedded-postgres/windows-x64/native/bin/pg_ctl.exe');
const directory=resolve(process.env.ACCEPTANCE_PG_DIRECTORY||'.postgres/development');
const stopDb=()=>run(pgctl,['-D',directory,'-m','fast','-w','stop']);
const startDb=()=>run(pgctl,['-D',directory,'-l',resolve('.local/reconnect.log'),'-o','-p '+new URL(process.env.DATABASE_URL!).port,'-w','start']);
const available=(page:Page)=>page.evaluate(()=>fetch('/api/medicines?query=896400000001').then(r=>r.json()).then(d=>d.items[0].available as number));

test('automatic offline mode: switches on outage, sells locally, syncs once and switches back',async({page})=>{
 test.setTimeout(240000);page.setDefaultTimeout(20000);
 const pin='Auto-'+crypto.randomUUID().slice(0,8),password=process.env.ADMIN_PASSWORD!;
 await page.goto('/');await page.getByLabel('Username',{exact:true}).fill('owner');await page.getByLabel('Password',{exact:true}).fill(password);await page.getByRole('button',{name:'Sign in →'}).click();
 await expect(page.getByRole('heading',{name:'Your pharmacy at a glance'})).toBeVisible();
 await page.evaluate(async()=>{const me=await fetch('/api/auth/me').then(r=>r.json());const shifts=await fetch('/api/shifts').then(r=>r.json());if(!shifts.current){const r=await fetch('/api/shifts',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrf},body:JSON.stringify({opening_paisa:0})});if(!r.ok)throw Error('Unable to open shift')}});
 const before=await available(page);

 // One-time setup.
 await page.goto('/#offline');
 const card=page.locator('.auto-offline-card');await expect(card).toBeVisible();
 if(await card.getByRole('button',{name:'Turn on automatic offline mode'}).count()){await card.getByRole('button',{name:'Turn on automatic offline mode'}).click();await card.getByLabel(/Offline PIN/).fill(pin);await card.getByLabel('Your password to approve').fill(password);await card.getByRole('button',{name:'Turn on'}).click()}
 await expect(card.locator('.live-badge')).toContainText('Ready',{timeout:45000});
 // Armed till holds no reservation: online availability is unchanged.
 expect(await available(page)).toBe(before);

 await page.goto('/#pos');await expect(page.getByRole('heading',{name:'Point of sale'})).toBeVisible();
 let stopped=false;
 try{
  await stopDb();stopped=true;
  // Switches to the offline counter by itself, already unlocked.
  await expect(page).toHaveURL(/#offline$/,{timeout:45000});
  await expect(page.getByText('Offline mode.',{exact:false})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Offline cash sale'})).toBeVisible();
  await page.getByLabel('Offline barcode / medicine search').fill('896400000001');await page.getByRole('button',{name:'Add',exact:true}).click();
  await page.getByLabel('Panadol offline quantity').fill('2');await page.getByRole('button',{name:'Review offline payment'}).click();
  await page.getByLabel('Cash received (PKR)').fill('10000');await page.getByRole('button',{name:'Confirm and save offline sale'}).click();
  await expect(page.getByRole('heading',{name:'Offline receipt saved'})).toBeVisible();
  await startDb();stopped=false;
 }finally{if(stopped)await startDb()}

 // Comes back online, syncs and returns to the previous page.
 await expect(page).toHaveURL(/#pos$/,{timeout:90000});
 await expect(page.getByText(/Back online\. 1 offline sale\(s\) synced/)).toBeVisible();
 expect(await available(page)).toBe(before-2);

 const db=new pg.Client({connectionString:process.env.DATABASE_URL});await db.connect();
 try{
  const sales=(await db.query("SELECT s.id FROM sales s JOIN offline_devices d ON d.id=s.offline_device_id WHERE d.auto AND s.created_at>now()-interval '10 minutes'")).rows;
  expect(sales.length).toBeGreaterThanOrEqual(1);
  const held=(await db.query('SELECT COALESCE(sum(r.remaining),0)::int n FROM offline_reservations r JOIN offline_devices d ON d.id=r.device_id WHERE d.auto')).rows[0].n;
  expect(held).toBe(0);
  const active=(await db.query("SELECT count(*)::int n FROM offline_devices WHERE auto AND status='ACTIVE'")).rows[0].n;
  expect(active).toBe(1);// re-armed with a fresh snapshot
 }finally{await db.end()}
 // Leave the till as found: automatic mode off releases the idle automatic session.
 const off=await page.evaluate(async password=>{const me=await fetch('/api/auth/me').then(r=>r.json());return(await fetch('/api/offline/auto/settings',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrf},body:JSON.stringify({enabled:false,password})})).status},password);
 expect(off).toBe(200);
});
