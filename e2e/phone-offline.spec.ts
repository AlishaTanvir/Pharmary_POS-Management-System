import {test,expect} from '@playwright/test';
import {offlineQuote,type OfflineSnapshot} from '../server/offline-domain';

// Exercises the server side of the Android app's automatic offline mode exactly as the phone does:
// keep a snapshot (no reservation), sell on the device, then reserve-used, post once, finish.
test('phone offline: snapshot holds no stock, sales sync once, session releases',async({page})=>{
 test.setTimeout(120000);
 await page.goto('/');await page.getByLabel('Username',{exact:true}).fill('owner');await page.getByLabel('Password',{exact:true}).fill(process.env.ADMIN_PASSWORD!);await page.getByRole('button',{name:'Sign in →'}).click();
 await expect(page.getByRole('heading',{name:'Your pharmacy at a glance'})).toBeVisible();
 const call=(path:string,method='GET',body?:unknown,bearer?:string)=>page.evaluate(async({path,method,body,bearer})=>{const me=await fetch('/api/auth/me').then(r=>r.json()).catch(()=>({}));const r=await fetch('/api'+path,{method,headers:{'Content-Type':'application/json',...(me.csrf?{'X-CSRF-Token':me.csrf}:{}),...(bearer?{Authorization:'Bearer '+bearer}:{})},body:body===undefined?undefined:JSON.stringify(body)});return{status:r.status,body:await r.json().catch(()=>null)}},{path,method,body,bearer});
 // Same login as the Windows till: only one offline device per shift, so pause the till's automatic mode.
 expect((await call('/offline/auto/settings','POST',{enabled:false,password:process.env.ADMIN_PASSWORD})).status).toBe(200);
 try{
 const shifts=await call('/shifts');if(!shifts.body.current)expect((await call('/shifts','POST',{opening_paisa:0})).status).toBeLessThan(300);
 const available=async()=>(await call('/medicines?query=896400000001')).body.items[0].available as number;
 const before=await available();

 const arm=await call('/offline/mobile/arm','POST',{});expect(arm.status).toBe(200);expect(arm.body.mode).toBe('armed');
 const snapshot=arm.body.snapshot as OfflineSnapshot,secret=arm.body.secret as string;
 expect(await available()).toBe(before);// no reservation while online
 // Re-arm with an unchanged catalogue keeps the same device.
 const again=await call('/offline/mobile/arm','POST',{device_id:snapshot.device_id,secret});expect(again.body.unchanged).toBe(true);

 // Sale made on the phone while offline.
 const med=snapshot.medicines.find(m=>m.barcode==='896400000001')!,unit=med.units.find(u=>u.factor===1)||med.units[0];
 const id=crypto.randomUUID(),input={idempotency_key:id,lines:[{medicine_id:med.id,unit_id:unit.id,quantity:2}],cash_paisa:1000000};
 const remaining=Object.fromEntries(snapshot.batches.map(b=>[b.id,b.quantity]));const q=offlineQuote(snapshot,remaining,input,new Date().toISOString());
 const event={version:1,device_id:snapshot.device_id,event_id:id,sold_at:new Date().toISOString(),input,receipt:{number:`${snapshot.invoice_prefix}-${id}`,subtotal_paisa:q.subtotal_paisa,tax_paisa:q.tax_paisa,total_paisa:q.total_paisa,change_paisa:q.change_paisa,allocations:q.lines.flatMap(l=>l.allocations.map(b=>({medicine_id:l.medicine_id,batch_code:b.batch_code!,expiry:b.expiry,quantity_base:b.quantity_base})))}};

 // A wrong secret is refused.
 expect((await call('/sync/reserve','POST',{device_id:snapshot.device_id,events:[event]},'0'.repeat(64))).status).toBe(403);
 // Reconnect: reserve used stock, post, post again (idempotent), finish.
 expect((await call('/sync/reserve','POST',{device_id:snapshot.device_id,events:[event]},secret)).status).toBe(200);
 const first=await call('/sync/events','POST',{device_id:snapshot.device_id,event},secret);expect(first.body.status).toBe('ACCEPTED');
 const second=await call('/sync/events','POST',{device_id:snapshot.device_id,event},secret);expect(second.body.status).toBe('ACCEPTED');
 expect((await call('/sync/finish','POST',{device_id:snapshot.device_id},secret)).status).toBe(200);
 expect(await available()).toBe(before-2*unit.factor);

 // Ready again with a fresh device; turning off on the phone leaves nothing reserved.
 const next=await call('/offline/mobile/arm','POST',{device_id:snapshot.device_id,secret});expect(next.body.mode).toBe('armed');expect(next.body.snapshot.device_id).not.toBe(snapshot.device_id);
 expect((await call('/sync/finish','POST',{device_id:next.body.snapshot.device_id},next.body.secret)).status).toBe(200);
 expect(await available()).toBe(before-2*unit.factor);
 }finally{expect((await call('/offline/auto/settings','POST',{enabled:true,password:process.env.ADMIN_PASSWORD})).status).toBe(200)}
});
