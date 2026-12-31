import assert from "node:assert/strict";
import vm from "node:vm";
import monitor from "../vending-v2.js";

const code=monitor.panel("EXPENDEDORA_001").match(/<script>([\s\S]+?)<\/script>/)[1];
async function render(values, fresh=true) {
  const elements={};
  function item() {
    return { children:[], dataset:{}, textContent:"", replaceChildren(){this.children=[];},
      append(x){this.children.push(x);}, querySelector(){return item();} };
  }
  const getElementById=k=>elements[k]??=item();
  getElementById("vend-monitor").dataset.url="/admin/vending/EXPENDEDORA_001";
  const metrics={rssi:-65,rx:1,up:120,heap:4096,minHeap:2500,drops:0,requests:30,reason:0,errors:0,
    images:0,imageBytes:0,bytes:32,...values};
  const mock={online:true,fresh,gaps:[],version:5,metrics};
  const fetch=async()=>({ok:true,json:async()=>mock});
  vm.runInNewContext(code,{document:{getElementById,createElement:item},fetch,AbortController,
    setTimeout(){},clearTimeout(){}});
  await new Promise(resolve=>setImmediate(resolve));
  const fields=Object.fromEntries(elements["vm-grid"].children.map(row=>row.children.map(x=>x.textContent)));
  return {fields,alert:elements["vm-alert"].textContent,detail:elements["vm-detail"].textContent};
}
const metric="Flash libre · fotos";
const m={fw:"2.1",flash:1,flashTotal:2630400,flashFree:72200,saved:35,missing:1,restored:35,flashErrors:0};
const page=await render(m);
assert.equal(page.fields[metric],"72.2 kB");
assert.equal(page.fields["Fotos guardadas"],"35 / 36");
assert.equal(page.fields["Pendientes de carga"],1);
assert.match(page.detail,/Recuperadas al encender: 35/);
assert.match(page.detail,/Fotos descargadas: 0/);
assert.equal(page.alert,"");
assert.equal((await render({...m,saved:36,flashFree:0,missing:0})).alert,"");
assert.match((await render({...m,flash:0})).alert,/solo en RAM/);
assert.match((await render({...m,flash:0,rx:0})).alert,/receptor/);
assert.match((await render({...m,flash:0,pending:1})).alert,/bloqueado/);
assert.equal((await render(m,false)).fields[metric],"—");
const old=await render({fw:"2.0",sd:0});
assert.equal(old.fields[metric],"—");
assert.equal(old.alert,"");
console.log("OK panel: V2.0, V2.1, 36 fotos, arranque local, obsolescencia, RAM y prioridad de alertas.");
