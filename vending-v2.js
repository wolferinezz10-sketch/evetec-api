"use strict";

// Only vending has a 60-second lease. Never change the presence rules of the
// other devices on this server. No DB snapshot on routine polls.
function online(d, now = Date.now()) {
  const last = Date.parse(d.ultimaConexion);
  return Number.isFinite(last) && now >= last && now - last < 60000;
}

function contact(d, req, now = Date.now()) {
  const previous = Date.parse(d.ultimaConexion);
  if (Number.isFinite(previous) && now - previous >= 60000) {
    d.vendingGaps = [{ from: d.ultimaConexion, to: new Date(now).toISOString(),
      seconds: Math.round((now - previous) / 1000) }, ...(d.vendingGaps || [])].slice(0, 10);
  }
  d.online = true;
  d.ultimaConexion = new Date(now).toISOString();
  const header = req.get("x-evetec-stats");
  if (!header || header.length > 512) return;
  let input;
  try { input = JSON.parse(header); } catch { return; }
  if (!input || !["2.0", "2.1"].includes(input.fw)) return;
  const metrics = { fw: input.fw, seen: d.ultimaConexion };
  for (const k of ["rssi", "up", "heap", "minHeap", "drops", "reason", "sd", "rx",
                   "catalog", "requests", "errors", "images", "bytes", "imageBytes", "pending", "busy"]) {
    const x = input[k];
    if (Number.isSafeInteger(x) && x >= (k === "rssi" ? -128 : 0) && x <= 4294967295) metrics[k] = x;
  }
  if (input.fw === "2.1") {
    delete metrics.sd;
    const valid = (k, limit) => Number.isSafeInteger(input[k]) && input[k] >= 0 && input[k] <= limit;
    if (valid("flash",1)) metrics.flash = input.flash;
    if (input.flash === 1 && valid("flashTotal", 16777216) && input.flashTotal > 0 &&
        valid("flashFree", input.flashTotal)) {
      metrics.flashFree = input.flashFree;
      metrics.flashTotal = input.flashTotal;
    }
    for (const k of ["saved","restored","missing","flashErrors"]) {
      if (valid(k,k === "flashErrors" ? 4294967295 : 36)) metrics[k] = input[k];
    }
  }
  d.vendingStats = metrics;
}

function status(d, now = Date.now()) {
  const m = d.vendingStats;
  return { ok: true, online: online(d, now), seen: d.ultimaConexion || null,
    metrics: m || null, fresh: !!m && now - Date.parse(m.seen) < 60000,
    gaps: d.vendingGaps || [], version: d.configuracionVending.version,
    review: d.vendingReview || null };
}

function panel(deviceId) {
  const url = "/admin/vending/" + encodeURIComponent(deviceId);
  return '<section id="vend-monitor" data-url="' + url + '" aria-label="Estado de la pantalla">' +
    '<div class="vm-row"><strong>Estado de la pantalla</strong><span class="muted" id="vm-seen">Consultando…</span></div>' +
    '<div id="vm-alert" role="status" hidden></div><div class="vm-grid" id="vm-grid"></div>' +
    '<details><summary>Diagnóstico y últimos cortes</summary><div id="vm-detail"></div>' +
    '<div class="muted">Datos desde el arranque. El consumo solo incluye contenido recibido, sin cabeceras ni TLS. ' +
    'Los cortes representan intervalos sin contacto, no necesariamente cortes del Wi-Fi.</div></details>' +
    '<div id="vm-review" hidden><p></p><button class="secondary" type="button">Cerrar revisión</button></div></section>' +
    '<style>#vend-monitor{background:#0c1d30;border:1px solid #294158;border-radius:16px;padding:16px 18px;margin:0 0 18px}' +
    '.vm-row{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}.vm-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(135px,1fr));gap:12px;margin:16px 0}' +
    '.vm-grid small{display:block;color:var(--muted);font-size:12px;margin-bottom:4px}.vm-grid b{font-size:17px}' +
    '#vend-monitor details{font-size:13px;line-height:1.65;color:#bbcedf}#vend-monitor summary{cursor:pointer;color:var(--blue)}' +
    '#vm-alert,#vm-review{margin-top:12px;color:#ffdc87}#vm-detail{white-space:pre-line;padding:8px 0}' +
    '#vm-badge[data-ok="1"]{background:#123d2d;color:#85f2b9}#vm-badge[data-ok="0"]{background:#42202a;color:#ffb4bd}' +
    '#vm-badge[data-ok="?"]{color:#ffdc87;background:#493b18}</style>' +
    '<script>(' + monitor.toString() + ')()</script>';
}

// Executed in the authenticated admin page. Never reload a partially edited form.
function monitor() {
  const el = id => document.getElementById("vm-" + id);
  const base = document.getElementById("vend-monitor").dataset.url;
  const date = value => value ? new Date(value).toLocaleString("es-AR") : "Sin registros";
  const size = n => n == null ? "—" : n >= 1000000 ? (n/1000000).toFixed(2)+" MB" : (n/1000).toFixed(1)+" kB";
  const duration = n => Math.floor(n/86400)+" d "+Math.floor(n/3600)%24+" h "+Math.floor(n/60)%60+" min";
  const yes = n => n === 1 ? "OK" : n === 0 ? "Sin respuesta" : "—";
  let review = null;
  async function refresh() {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 7000);
    try {
      const response = await fetch(base + "/status", {cache:"no-store",signal:abort.signal});
      if (!response.ok) throw Error();
      const data = await response.json(), m = data.metrics || {};
      el("badge").textContent = data.online ? "Tableta online" : "Tableta offline";
      el("badge").dataset.ok = data.online ? "1" : "0";
      el("seen").textContent = "Último contacto: " + date(data.seen);
      el("grid").replaceChildren();
      const current = data.fresh && data.online;
      const flash = m.fw === "2.1";
      const available = !current || !flash ? "—" : m.flash === 0 ? "Solo RAM" : size(m.flashFree);
      for (const [label, value] of [
        ["Firmware", m.fw || "Sin informar"], ["Wi-Fi", current && m.rssi ? m.rssi+" dBm" : "—"],
        ["Receptor WROOM", current ? yes(m.rx) : "—"], ["Flash libre · fotos", available],
        ...(flash ? [["Fotos guardadas", current && m.saved != null ? m.saved+" / 36" : "—"],
          ["Pendientes de carga", current ? m.missing ?? "—" : "—"]] : []),
        ["Catálogo P4 / web", (m.catalog || "—")+" / "+data.version], ["Recibido", size(m.bytes)]]) {
        const item = document.createElement("div");
        for (const [tag, text] of [["small",label],["b",value]]) {
          const child = document.createElement(tag); child.textContent = text; item.append(child);
        }
        el("grid").append(item);
      }
      el("detail").textContent = (flash ? "Flash para fotos (libre / total útil): "+size(m.flashFree)+" / "+size(m.flashTotal)+
        " · Recuperadas al encender: "+(m.restored ?? "—")+" · Errores de Flash: "+(m.flashErrors ?? "—")+
        "\nCada posición tiene espacio reservado para reemplazar su foto, incluso con 36 guardadas.\n" : "") +
        (m.fw ? "Muestra: "+date(m.seen)+" · Encendida: "+duration(m.up)+" · RAM libre / mínima: "+size(m.heap)+" / "+size(m.minHeap)+
        "\nCortes Wi-Fi: "+m.drops+" · Último motivo (ESP): "+m.reason+" · Consultas: "+m.requests+" · Errores: "+m.errors+
        " · Fotos descargadas: "+m.images+" ("+size(m.imageBytes)+")\n" : "") +
        data.gaps.map(g=>date(g.from)+" → "+date(g.to)+" ("+g.seconds+" s)").join("\n");
      const warning = !current ? "Sin telemetría reciente. Los valores son de la última muestra disponible." :
        m.busy ? "Compra en curso" : m.pending === 2 ? "Registrando entrega pendiente…" :
        m.pending ? "Equipo bloqueado: revisar la entrega o el registro local." :
        !m.rx ? "El receptor no respondió. El P4 verificará el enlace antes del QR." :
        flash && m.flash === 0 ? "Flash no disponible. Las fotos se guardan solo en RAM hasta apagar el equipo." :
        flash && m.flashErrors ? "Se detectaron errores de Flash. Revisá las fotos guardadas en el diagnóstico." : "";
      el("alert").textContent = warning; el("alert").hidden = !warning;
      review = data.review;
      el("review").hidden = !review;
      if (review) el("review").querySelector("p").textContent = "Revisar pago "+review.id+" · Producto "+review.code+
        ". Comprobá la entrega física, el cobro y el stock antes de cerrar. Cerrar no ajusta stock, no devuelve dinero ni acciona la máquina.";
    } catch {
      el("badge").textContent = "Panel sin conexión";
      el("badge").dataset.ok = "?";
      el("grid").replaceChildren();
      el("review").hidden = true;
      el("alert").hidden = false; el("alert").textContent = "No se pudo consultar el servidor.";
    } finally {
      clearTimeout(timer);
      setTimeout(refresh,document.hidden ? 30000 : 5000);
    }
  }
  el("review").querySelector("button").onclick = async () => {
    const current = review;
    if (!current || !confirm("¿Revisaste el pago "+current.id+" y corregiste el stock si corresponde? Se desbloqueará el equipo.")) return;
    try {
      const r = await fetch(base+"/resolve",{method:"POST",headers:{"Content-Type":"application/json","X-Evetec-Review":"close"},body:JSON.stringify({paymentId:current.id})});
      if (!r.ok) throw Error();
      el("review").hidden = true;
    } catch { alert("No se pudo cerrar. Revisá la conexión y el estado."); }
  };
  refresh();
}

module.exports = { contact, online, status, panel };
