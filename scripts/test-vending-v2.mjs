import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import v2 from "../vending-v2.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-expendedora-v2-"));
const file = path.join(dir,"state.json");
const id = "EXPENDEDORA_001";
const port = 29000 + crypto.randomInt(4000);
const base = "http://127.0.0.1:" + port;
const password = crypto.randomUUID(), deviceKey = crypto.randomUUID();
const auth = {Authorization:"Basic "+Buffer.from("test:"+password).toString("base64")};
const headers = {"x-device-key":deviceKey};
let child;
async function start() {
  child = spawn(process.execPath,["server.js"],{
    cwd:new URL("..",import.meta.url),
    env:{...process.env,PORT:String(port),DATA_FILE:file,DATABASE_URL:"",RENDER:"",ADMIN_PASSWORD:password,
      VENDING_DEVICE_API_KEY:deviceKey,CLIENT_SESSION_SECRET:password,MP_CLIENT_ID:"",MP_CLIENT_SECRET:"",
      MERCADO_PAGO_ACCESS_TOKEN:"",MP_ACCESS_TOKEN:""},stdio:"ignore"});
  for(let i=0;i<120;i++) {
    await new Promise(resolve=>setTimeout(resolve,100));
    if(child.exitCode!==null) throw Error("Test server stopped");
    try { if((await fetch(base+"/health")).ok) return; } catch {}
  }
  throw Error("Test server timeout");
}
async function stop() {
  if(child && child.exitCode===null && !child.signalCode) {
    const done=once(child,"exit"); child.kill(); await done;
  }
}
const receipt = crypto.randomUUID();
const sale = {tipo:"vending",device_id:id,verificado:true,estado:"approved",vendReceipt:receipt,
  vend_code:"91",product_id:"PRODUCTO_91",monto:1000,payment_id:1234};
const get = (path,extra={})=>fetch(base+path,{headers:extra});
const post = (path,body,extra=headers)=>fetch(base+path,{method:"POST",headers:{...extra,"Content-Type":"application/json"},body:JSON.stringify(body)});
const payment = {paymentId:"orderA",deviceId:id,authorization:"expired",receiptId:receipt,ackFirst:true,ackSecond:true};
const read = ()=>JSON.parse(fs.readFileSync(file,"utf8"));
const pathConfig="/vending/config/"+id, pathAdmin="/admin/vending/"+id;
try {
  const d={};
  const t=Date.parse("2026-01-01T00:00:00Z");
  v2.contact(d,{get:()=>null},t);
  assert(v2.online(d,t+59999)); assert(!v2.online(d,t+60000));
  v2.contact(d,{get:()=>"bad"},t+86400000);
  assert.equal(d.vendingGaps[0].seconds,86400);
  assert(v2.online(d,t+86400000));
  fs.writeFileSync(file,JSON.stringify({devices:{[id]:{tipo:"vending",activo:true}},pagosCreados:{
    orderA:sale,orderB:{...sale,payment_id:4321,vendReceipt:"separate-receipt"}}}));
  await start();
  assert.equal((await get(pathAdmin+"/status")).status,401);
  assert.equal((await get("/vending/presence/"+id)).status,401);
  const html=await (await get("/admin/vending",auth)).text();
  assert(html.includes('id="vm-badge"') && html.includes('id="vend-monitor"'));
  for(const code of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Function(code[1]);
  const initial=fs.statSync(file).mtimeMs;
  const res=await get(pathConfig,headers);
  const catalog=await res.json();
  assert.equal((await (await get("/health")).json()).vendingProtocol,2);
  assert.equal((await post("/vending/create-payment",{deviceId:id,productId:"PRODUCTO_91",catalogVersion:123456})).status,409);
  assert.equal(catalog.productos.length,36);
  assert.equal(catalog.productos[0].stock,10);
  const etag=res.headers.get("etag");
  assert(etag);
  for(let i=0;i<4;i++) {
    const same=await get(pathConfig,{...headers,"If-None-Match":etag});
    assert.equal(same.status,304); assert.equal((await same.text()).length,0);
  }
  const presence=await get("/vending/presence/"+id,{...headers,"x-evetec-stats":JSON.stringify({fw:"2.0",rssi:-59,sd:1,rx:1,busy:1,unknown:"x"})});
  assert.equal(presence.status,204);
  const st=await (await get(pathAdmin+"/status",auth)).json();
  assert(st.online && st.fresh && st.metrics.rx===1 && st.metrics.unknown===undefined);
  assert.equal(st.metrics.fw,"2.0");
  assert.equal(st.metrics.flashFree,undefined);
  assert.equal((await (await get("/health")).json()).vendingPanel,"2.1");
  const m21={fw:"2.1",flash:1,flashFree:72200,flashTotal:2630400,saved:35,restored:34,
    missing:1,flashErrors:0,up:180,rx:1,sd:1,images:1,imageBytes:11034,busy:0};
  const buffered=await get(pathConfig,{...headers,"If-None-Match":etag,"x-evetec-stats":JSON.stringify(m21)});
  assert.equal(buffered.status,304);
  const live=async()=> (await (await get(pathAdmin+"/status",auth)).json()).metrics;
  const fresh=await live();
  for(const field of Object.keys(m21)) if(field!=="sd") assert.equal(fresh[field],m21[field]);
  assert.equal(fresh.sd,undefined);
  await get("/vending/presence/"+id,{...headers,"x-evetec-stats":JSON.stringify({...m21,saved:37,missing:-1,flashFree:99999999})});
  const invalid=await live();
  for(const field of ["saved","missing","flashFree"]) assert.equal(invalid[field],undefined);
  await get("/vending/presence/"+id,{...headers,"x-evetec-stats":JSON.stringify({...m21,flash:0})});
  assert.equal((await live()).flashFree,undefined);
  assert(!html.includes("Tarjeta SD") && html.includes("Flash libre · fotos"));
  assert.equal(fs.statSync(file).mtimeMs,initial);
  assert.equal((await post("/vending/delivered",{...payment,receiptId:"wrong"})).status,403);
  assert.equal((await post("/vending/delivered",{...payment,ackSecond:false})).status,400);
  await Promise.all([1,2,3].map(async()=>assert.equal((await (await post("/vending/delivered",payment)).json()).state,"delivered")));
  assert.equal(read().devices[id].configuracionVending.productos[0].stock,9);
  const changed=await get(pathConfig,{...headers,"If-None-Match":etag});
  assert.equal(changed.status,200);
  assert.notEqual(changed.headers.get("etag"),etag);
  await stop(); await start();
  assert.equal((await (await post("/vending/delivered",payment)).json()).alreadyConfirmed,true);
  assert.equal(read().devices[id].stats.pagosAprobados,1);
  const review={...payment,paymentId:"orderB",receiptId:"separate-receipt",ackFirst:false,ackSecond:false};
  assert.equal((await (await post("/vending/review",review)).json()).state,"review");
  assert.equal((await post(pathAdmin+"/resolve",review,auth)).status,403);
  assert.equal((await post(pathAdmin+"/resolve",{paymentId:"orderB"},{...auth,"X-Evetec-Review":"close"})).status,200);
  assert.equal((await (await post("/vending/review",review)).json()).state,"review_closed");
  assert.equal((await post("/vending/delivered",{...review,ackFirst:true,ackSecond:true})).status,409);
  assert.equal(read().devices[id].configuracionVending.productos[0].stock,9);
  console.log("OK V2: panel, presencia 60s/24h, 36 productos, 304 sin cuerpo ni escrituras, reintentos de entrega, stock, reinicio y revisión.");
} finally {
  await stop();
  fs.rmSync(dir,{recursive:true,force:true});
}
