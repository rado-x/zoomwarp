"use strict";

const $ = (id) => document.getElementById(id);
const worker = new Worker("warp.js?v=2");
let jobId = 0, pending = null;
worker.onmessage = (ev) => {
  const m = ev.data;
  if (!pending || m.id !== pending.id) return;
  if (m.progress) return pending.onProgress(m.progress);
  const p = pending; pending = null;
  m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
};
function runInWorker(job, onProgress) {
  return new Promise((resolve, reject) => { pending = { id: ++jobId, resolve, reject, onProgress }; worker.postMessage({ id: jobId, job }); });
}

const LATLON = /^\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*$/;
function shortName(p) {
  const bits = [p.name, p.housenumber && p.street ? `${p.housenumber} ${p.street}` : p.street, p.city || p.county, p.state, p.country];
  const seen = new Set(), out = [];
  for (const b of bits) if (b && !seen.has(b)) { seen.add(b); out.push(b); }
  return out.slice(0, 3).join(", ");
}
async function photon(q, limit) {
  const r = await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=${limit}`);
  if (!r.ok) throw new Error("photon " + r.status);
  const j = await r.json();
  return j.features.map(f => ({ lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0], label: shortName(f.properties) }));
}
async function nominatim(q, limit) {
  const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=${limit}&q=${encodeURIComponent(q)}`);
  if (!r.ok) throw new Error("nominatim " + r.status);
  return (await r.json()).map(x => ({ lat: +x.lat, lon: +x.lon, label: x.display_name.split(",").slice(0, 3).join(",") }));
}
async function geocode(q, limit = 5) {
  const m = q.match(LATLON);
  if (m && Math.abs(+m[1]) <= 90 && Math.abs(+m[2]) <= 180) return [{ lat: +m[1], lon: +m[2], label: `${(+m[1]).toFixed(5)}, ${(+m[2]).toFixed(5)}` }];
  try { const r = await photon(q, limit); if (r.length) return r; } catch (e) { /* fall through */ }
  return nominatim(q, limit);
}

// places[i] = {lat, lon, label, heading} or null
const places = [null];
let nextPlaceId = 1;

function wireSuggest(idx) {
  const div = $("p" + idx);
  const inp = div.querySelector(".addr");
  const list = div.querySelector(".sugg");
  let t = null, seq = 0;
  inp.addEventListener("input", () => {
    places[idx] = null; clearTimeout(t);
    const q = inp.value.trim();
    if (q.length < 3 || LATLON.test(q)) { list.hidden = true; return; }
    t = setTimeout(async () => {
      const my = ++seq;
      let res = [];
      try { res = await photon(q, 5); } catch (e) { return; }
      if (my !== seq) return;
      list.innerHTML = "";
      for (const r of res) {
        const li = document.createElement("li");
        li.textContent = r.label; li.tabIndex = 0;
        const choose = () => { places[idx] = { lat: r.lat, lon: r.lon, label: r.label, heading: 0 }; inp.value = r.label; list.hidden = true; showCompass(idx); };
        li.addEventListener("mousedown", (e) => { e.preventDefault(); choose(); });
        li.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); choose(); } });
        list.appendChild(li);
      }
      list.hidden = !res.length;
    }, 300);
  });
  inp.addEventListener("blur", () => setTimeout(() => { list.hidden = true; }, 150));
}

function addPlace() {
  const idx = nextPlaceId++;
  places.push(null);
  const div = document.createElement("div");
  div.className = "place";
  div.id = "p" + idx;
  div.innerHTML = `<input class="addr" placeholder="type an address" autocomplete="off"><button type="button" class="loc" title="Use my location">loc</button><ul class="sugg" hidden></ul>`;
  $("inputs").appendChild(div);
  wireSuggest(idx);
  wireLoc(idx);
}

function wireLoc(idx) {
  const div = $("p" + idx);
  const btn = div.querySelector(".loc");
  const inp = div.querySelector(".addr");
  btn.addEventListener("click", () => {
    if (!navigator.geolocation) return;
    btn.textContent = "...";
    navigator.geolocation.getCurrentPosition((p) => {
      const lat = p.coords.latitude, lon = p.coords.longitude;
      places[idx] = { lat, lon, label: "Here", heading: 0 };
      inp.value = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
      btn.textContent = "loc";
      showCompass(idx);
    }, () => { btn.textContent = "loc"; }, { enableHighAccuracy: true, timeout: 15000 });
  });
}

wireSuggest(0);
wireLoc(0);
$("addplace").addEventListener("click", addPlace);

// compass
let compassIdx = -1, compassAngle = 0, dragging = false, dragStart = 0, angleStart = 0;

function showCompass(idx) {
  compassIdx = idx;
  compassAngle = (places[idx] && places[idx].heading) || 0;
  $("compasswrap").hidden = false;
  drawCompass();
}

function drawCompass() {
  const c = $("compass"), g = c.getContext("2d"), cx = 40, cy = 40, r = 32;
  g.clearRect(0, 0, 80, 80);
  g.strokeStyle = "#999"; g.lineWidth = 1;
  g.beginPath(); g.arc(cx, cy, r, 0, 2 * Math.PI); g.stroke();
  const dirs = [[0, "N"], [90, "E"], [180, "S"], [270, "W"]];
  for (const [deg, lab] of dirs) {
    const a = (deg - 90) * Math.PI / 180;
    const tx = cx + (r + 8) * Math.cos(a), ty = cy + (r + 8) * Math.sin(a);
    g.fillStyle = "#666"; g.font = "10px Verdana"; g.textAlign = "center"; g.textBaseline = "middle";
    g.fillText(lab, tx, ty);
  }
  // goofy wobbly arrow
  g.save(); g.translate(cx, cy); g.rotate(compassAngle * Math.PI / 180);
  g.fillStyle = "#c00"; g.beginPath(); g.moveTo(0, -r + 6); g.lineTo(-7, 6); g.lineTo(0, -2); g.lineTo(7, 6); g.closePath(); g.fill();
  g.fillStyle = "#999"; g.beginPath(); g.moveTo(0, r - 6); g.lineTo(-6, -4); g.lineTo(0, 2); g.lineTo(6, -4); g.closePath(); g.fill();
  // goofy face on the arrow
  g.fillStyle = "#fff";
  g.beginPath(); g.arc(-3, -r + 16, 2, 0, 2 * Math.PI); g.fill();
  g.beginPath(); g.arc(3, -r + 16, 2, 0, 2 * Math.PI); g.fill();
  g.fillStyle = "#000";
  g.beginPath(); g.arc(-3, -r + 16, 1, 0, 2 * Math.PI); g.fill();
  g.beginPath(); g.arc(3, -r + 16, 1, 0, 2 * Math.PI); g.fill();
  g.strokeStyle = "#000"; g.lineWidth = 1.5;
  g.beginPath(); g.arc(0, -r + 22, 4, 0.1 * Math.PI, 0.9 * Math.PI); g.stroke();
  g.restore();
  $("headinglabel").textContent = Math.round(((compassAngle % 360) + 360) % 360) + "deg";
  if (compassIdx >= 0 && places[compassIdx]) places[compassIdx].heading = compassAngle;
}

function compassMouse(e) {
  const c = $("compass"), rect = c.getBoundingClientRect();
  const dx = e.clientX - rect.left - 40, dy = e.clientY - rect.top - 40;
  return Math.atan2(dy, dx) * 180 / Math.PI + 90;
}

$("compass").addEventListener("mousedown", (e) => {
  dragging = true; dragStart = compassMouse(e); angleStart = compassAngle; e.preventDefault();
});
document.addEventListener("mousemove", (e) => {
  if (!dragging) return;
  compassAngle = angleStart + compassMouse(e) - dragStart;
  drawCompass();
});
document.addEventListener("mouseup", () => { dragging = false; });

$("compass").addEventListener("touchstart", (e) => {
  dragging = true; const t = e.touches[0];
  dragStart = compassMouse(t); angleStart = compassAngle; e.preventDefault();
}, { passive: false });
document.addEventListener("touchmove", (e) => {
  if (!dragging) return;
  compassAngle = angleStart + compassMouse(e.touches[0]) - dragStart;
  drawCompass();
});
document.addEventListener("touchend", () => { dragging = false; });

// sizes
const STRIP_SIZES = { s: 800, m: 1200, l: 1600 };

// drawing helpers
function toCanvas(img) {
  const c = document.createElement("canvas"); c.width = img.W; c.height = img.H;
  c.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(img.data.buffer || img.data), img.W, img.H), 0, 0);
  return c;
}

function annotateStrip(base, ov) {
  const c = document.createElement("canvas"); c.width = base.width; c.height = base.height;
  const g = c.getContext("2d"); g.drawImage(base, 0, 0);
  const W = c.width, px = Math.max(13, W / 70);
  for (const { y, label } of ov.lines) {
    g.strokeStyle = "rgba(255,255,255,.45)"; g.lineWidth = 2;
    g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke();
    g.font = `600 ${px}px Verdana, sans-serif`; g.textAlign = "left"; g.textBaseline = "alphabetic";
    g.lineWidth = Math.max(3, px / 5); g.strokeStyle = "rgba(0,0,0,.7)";
    g.strokeText(label, 10, y - 5);
    g.fillStyle = "rgba(255,255,255,.93)"; g.fillText(label, 10, y - 5);
  }
  for (const { x, label } of ov.compass) {
    g.font = `600 ${px * 1.2}px Verdana, sans-serif`; g.textAlign = "center"; g.textBaseline = "top";
    const tx = Math.min(Math.max(x, 20), W - 20);
    g.lineWidth = Math.max(3, px / 5); g.strokeStyle = "rgba(0,0,0,.7)";
    g.strokeText(label, tx, 10);
    g.fillStyle = "rgba(255,255,255,.93)"; g.fillText(label, tx, 10);
  }
  return c;
}

let last = null;
function showFinal() {
  if (!last) return;
  const src = $("labels").checked ? annotateStrip(last.base, last.overlay) : last.base;
  const out = $("out"); out.width = src.width; out.height = src.height;
  out.getContext("2d").drawImage(src, 0, 0);
}
$("labels").addEventListener("change", showFinal);

function setStatus(frac, msg) { $("status").hidden = false; $("barfill").style.width = (frac * 100).toFixed(1) + "%"; $("msg").textContent = msg; }

async function resolve(idx) {
  if (places[idx]) return places[idx];
  const div = $("p" + idx);
  const q = div.querySelector(".addr").value.trim();
  const r = await geocode(q, 1);
  if (!r.length) throw new Error(`couldn't find "${q}"`);
  places[idx] = { lat: r[0].lat, lon: r[0].lon, label: r[0].label, heading: 0 };
  return places[idx];
}

async function go() {
  const btn = $("go"); btn.disabled = true;
  try {
    setStatus(0.01, "Finding the place...");
    const resolved = [];
    for (let i = 0; i < places.length; i++) {
      const div = $("p" + i);
      if (!div) continue;
      const val = div.querySelector(".addr").value.trim();
      if (!val) continue;
      resolved.push(await resolve(i));
    }
    if (!resolved.length) throw new Error("type an address first");
    const size = STRIP_SIZES[$("size").value];
    const A = resolved[0];
    const heading = A.heading || 0;
    const job = { mode: "strip", a: [A.lat, A.lon], b: null, style: $("style").value, size, ss: $("sharp").checked ? 2 : 1, heading };
    const t0 = performance.now();
    const res = await runInWorker(job, ({ phase, done, total }) => {
      const f = phase.startsWith("plan") ? 0.03 : phase.startsWith("tiles") ? 0.05 + 0.6 * done / total : 0.65 + 0.35 * done / total;
      setStatus(f, phase.startsWith("plan") ? "Planning..."
        : phase.startsWith("tiles") ? `Fetching tiles ${done} / ${total}...` : "Bending...");
    });
    const base = toCanvas(res.images[0]);
    const names = resolved.map(p => p.label);
    last = { base, overlay: res.overlay, names, slug: names.join("-").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "map" };
    showFinal();
    $("result").hidden = false; $("status").hidden = true;
    const url = shareURL(resolved);
    history.replaceState(null, "", url);
    console.log(`zoomwarp strip ${base.width}x${base.height} in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
    $("result").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e) {
    setStatus(0, "⚠ " + e.message); $("barfill").style.width = "0";
  } finally { btn.disabled = false; }
}
$("go").addEventListener("click", go);

function shareURL(resolved) {
  const p = new URLSearchParams();
  const A = resolved[0];
  p.set("a", `${A.lat.toFixed(6)},${A.lon.toFixed(6)}`); p.set("an", A.label);
  if (A.heading) p.set("h", A.heading.toFixed(1));
  for (let i = 1; i < resolved.length; i++) {
    const pl = resolved[i];
    p.append("b", `${pl.lat.toFixed(6)},${pl.lon.toFixed(6)}`);
    p.append("bn", pl.label);
  }
  p.set("s", $("style").value); p.set("z", $("size").value);
  return location.pathname + "?" + p.toString();
}

$("dl").addEventListener("click", () => {
  $("out").toBlob((b) => {
    const a = document.createElement("a"); a.href = URL.createObjectURL(b);
    a.download = `zoomwarp-${last ? last.slug : "map"}.jpg`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }, "image/jpeg", 0.92);
});
$("share").addEventListener("click", async () => {
  const url = location.href;
  try { await navigator.clipboard.writeText(url); $("share").textContent = "Copied!"; }
  catch (e) { prompt("Copy this link:", url); }
  setTimeout(() => { $("share").textContent = "Copy link"; }, 1800);
});

(function fromURL() {
  const p = new URLSearchParams(location.search);
  const ll = (s) => { const m = s && s.match(LATLON); return m ? [+m[1], +m[2]] : null; };
  const a = ll(p.get("a")); if (!a) return;
  places[0] = { lat: a[0], lon: a[1], label: p.get("an") || p.get("a"), heading: +(p.get("h") || 0) };
  const div0 = $("p0");
  div0.querySelector(".addr").value = places[0].label;
  showCompass(0);
  const bs = p.getAll("b");
  const bns = p.getAll("bn");
  for (let i = 0; i < bs.length; i++) {
    addPlace();
    const b = ll(bs[i]); if (!b) continue;
    const idx = places.length - 1;
    places[idx] = { lat: b[0], lon: b[1], label: bns[i] || bs[i], heading: 0 };
    const div = $("p" + idx);
    div.querySelector(".addr").value = places[idx].label;
    showCompass(idx);
  }
  if (["imagery", "street", "topo"].includes(p.get("s"))) $("style").value = p.get("s");
  if (["s", "m", "l"].includes(p.get("z"))) $("size").value = p.get("z");
  go();
})();
