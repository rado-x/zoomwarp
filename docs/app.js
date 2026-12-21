"use strict";

const $ = (id) => document.getElementById(id);
const worker = new Worker("warp.js?v=3");
let jobId = 0, activeId = 0;
worker.onmessage = (ev) => {
  const m = ev.data;
  if (m.id !== activeId) return;
  if (m.progress) {
    if (liveResolve) return;
    const { phase, done, total } = m.progress;
    $("msg").textContent = phase.startsWith("plan") ? "Planning..."
      : phase.startsWith("tiles") ? `Tiles ${done}/${total}...` : "Bending...";
    return;
  }
  if (m.error) { $("msg").textContent = m.error; liveJob = null; return; }
  renderResult(m.result);
  if (liveResolve) { liveResolve(); liveResolve = null; }
  else liveJob = null;
};

let liveJob = null, liveResolve = null;
function runInWorker(job) {
  activeId = ++jobId;
  if (liveJob) { liveJob = null; liveResolve = null; }
  return new Promise((resolve) => {
    liveJob = job; liveResolve = resolve;
    worker.postMessage({ id: activeId, job });
  });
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

const places = [null];
let nextPlaceId = 1;

function wireSuggest(idx) {
  const div = $("p" + idx), inp = div.querySelector(".addr"), list = div.querySelector(".sugg");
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
  div.className = "place"; div.id = "p" + idx;
  div.innerHTML = `<input class="addr" placeholder="address" autocomplete="off"><button type="button" class="loc">loc</button><ul class="sugg" hidden></ul>`;
  $("inputs").appendChild(div);
  wireSuggest(idx); wireLoc(idx);
}

function wireLoc(idx) {
  const div = $("p" + idx), btn = div.querySelector(".loc"), inp = div.querySelector(".addr");
  btn.addEventListener("click", () => {
    if (!navigator.geolocation) return;
    btn.textContent = "...";
    navigator.geolocation.getCurrentPosition((p) => {
      const lat = p.coords.latitude, lon = p.coords.longitude;
      places[idx] = { lat, lon, label: "Here", heading: 0 };
      inp.value = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
      btn.textContent = "loc"; showCompass(idx);
    }, () => { btn.textContent = "loc"; }, { enableHighAccuracy: true, timeout: 15000 });
  });
}

wireSuggest(0); wireLoc(0);
$("addplace").addEventListener("click", addPlace);

// compass
let compassIdx = -1, compassAngle = 0, dragging = false, dragStart = 0, angleStart = 0, rerenderTimer = null;

function showCompass(idx) {
  compassIdx = idx;
  compassAngle = (places[idx] && places[idx].heading) || 0;
  $("compasswrap").hidden = false;
  drawCompass();
}

function drawCompass() {
  const c = $("compass"), g = c.getContext("2d"), cx = 30, cy = 30, r = 22;
  g.clearRect(0, 0, 60, 60);
  g.strokeStyle = "#999"; g.lineWidth = 1;
  g.beginPath(); g.arc(cx, cy, r, 0, 2 * Math.PI); g.stroke();
  for (const [deg, lab] of [[0, "N"], [90, "E"], [180, "S"], [270, "W"]]) {
    const a = (deg - 90) * Math.PI / 180;
    g.fillStyle = "#666"; g.font = "9px Verdana"; g.textAlign = "center"; g.textBaseline = "middle";
    g.fillText(lab, cx + (r + 6) * Math.cos(a), cy + (r + 6) * Math.sin(a));
  }
  g.save(); g.translate(cx, cy); g.rotate(compassAngle * Math.PI / 180);
  g.fillStyle = "#c00"; g.beginPath(); g.moveTo(0, -r + 4); g.lineTo(-5, 4); g.lineTo(0, -1); g.lineTo(5, 4); g.closePath(); g.fill();
  g.fillStyle = "#999"; g.beginPath(); g.moveTo(0, r - 4); g.lineTo(-4, -3); g.lineTo(0, 1); g.lineTo(4, -3); g.closePath(); g.fill();
  g.fillStyle = "#fff";
  g.beginPath(); g.arc(-2, -r + 12, 1.5, 0, 2 * Math.PI); g.fill();
  g.beginPath(); g.arc(2, -r + 12, 1.5, 0, 2 * Math.PI); g.fill();
  g.fillStyle = "#000";
  g.beginPath(); g.arc(-2, -r + 12, .8, 0, 2 * Math.PI); g.fill();
  g.beginPath(); g.arc(2, -r + 12, .8, 0, 2 * Math.PI); g.fill();
  g.strokeStyle = "#000"; g.lineWidth = 1;
  g.beginPath(); g.arc(0, -r + 16, 3, 0.1 * Math.PI, 0.9 * Math.PI); g.stroke();
  g.restore();
  $("headinglabel").textContent = Math.round(((compassAngle % 360) + 360) % 360) + "\u00b0";
  if (compassIdx >= 0 && places[compassIdx]) places[compassIdx].heading = compassAngle;
}

function compassMouse(e) {
  const rect = $("compass").getBoundingClientRect();
  return Math.atan2(e.clientY - rect.top - 30, e.clientX - rect.left - 30) * 180 / Math.PI + 90;
}

function scheduleRerender() {
  clearTimeout(rerenderTimer);
  rerenderTimer = setTimeout(() => { if (lastResolved) rerender(); }, 30);
}

$("compass").addEventListener("mousedown", (e) => {
  dragging = true; dragStart = compassMouse(e); angleStart = compassAngle; e.preventDefault();
});
document.addEventListener("mousemove", (e) => {
  if (!dragging) return;
  compassAngle = angleStart + compassMouse(e) - dragStart;
  drawCompass();
  scheduleRerender();
});
document.addEventListener("mouseup", () => { dragging = false; });
$("compass").addEventListener("touchstart", (e) => {
  dragging = true; dragStart = compassMouse(e.touches[0]); angleStart = compassAngle; e.preventDefault();
}, { passive: false });
document.addEventListener("touchmove", (e) => {
  if (!dragging) return;
  compassAngle = angleStart + compassMouse(e.touches[0]) - dragStart;
  drawCompass(); scheduleRerender();
});
document.addEventListener("touchend", () => { dragging = false; });

// render
const STRIP_SIZES = { s: 800, m: 1200, l: 1600 };

function toCanvas(img) {
  const c = document.createElement("canvas"); c.width = img.W; c.height = img.H;
  c.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(img.data.buffer || img.data), img.W, img.H), 0, 0);
  return c;
}

let lastResolved = null, lastResult = null;

function renderResult(res) {
  const base = toCanvas(res.images[0]);
  const out = $("out"); out.width = base.width; out.height = base.height;
  out.getContext("2d").drawImage(base, 0, 0);
  lastResult = { base, slug: lastResolved.map(p => p.label).join("-").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "map" };
  $("dl").hidden = false; $("share").hidden = false; $("msg").textContent = "";
}

function buildJob(resolved) {
  const A = resolved[0];
  return { mode: "strip", a: [A.lat, A.lon], b: null, style: $("style").value, size: STRIP_SIZES[$("size").value], ss: $("sharp").checked ? 2 : 1, heading: A.heading || 0 };
}

async function rerender() {
  if (!lastResolved) return;
  await runInWorker(buildJob(lastResolved));
}

async function resolve(idx) {
  if (places[idx]) return places[idx];
  const div = $("p" + idx), q = div.querySelector(".addr").value.trim();
  const r = await geocode(q, 1);
  if (!r.length) throw new Error(`not found: ${q}`);
  places[idx] = { lat: r[0].lat, lon: r[0].lon, label: r[0].label, heading: 0 };
  return places[idx];
}

async function go() {
  const btn = $("go"); btn.disabled = true;
  try {
    const resolved = [];
    for (let i = 0; i < places.length; i++) {
      const div = $("p" + i);
      if (!div) continue;
      const val = div.querySelector(".addr").value.trim();
      if (!val) continue;
      resolved.push(await resolve(i));
    }
    if (!resolved.length) { $("msg").textContent = "type an address"; return; }
    lastResolved = resolved;
    $("msg").textContent = "Loading...";
    const t0 = performance.now();
    await runInWorker(buildJob(resolved));
    console.log(`zoomwarp strip in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
    history.replaceState(null, "", shareURL(resolved));
  } catch (e) { $("msg").textContent = e.message; }
  finally { btn.disabled = false; }
}
$("go").addEventListener("click", go);

function shareURL(resolved) {
  const p = new URLSearchParams();
  const A = resolved[0];
  p.set("a", `${A.lat.toFixed(6)},${A.lon.toFixed(6)}`); p.set("an", A.label);
  if (A.heading) p.set("h", A.heading.toFixed(1));
  for (let i = 1; i < resolved.length; i++) {
    p.append("b", `${resolved[i].lat.toFixed(6)},${resolved[i].lon.toFixed(6)}`);
    p.append("bn", resolved[i].label);
  }
  p.set("s", $("style").value); p.set("z", $("size").value);
  return location.pathname + "?" + p.toString();
}

$("dl").addEventListener("click", () => {
  $("out").toBlob((b) => {
    const a = document.createElement("a"); a.href = URL.createObjectURL(b);
    a.download = `zoomwarp-${lastResult ? lastResult.slug : "map"}.jpg`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }, "image/jpeg", 0.92);
});
$("share").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(location.href); $("share").textContent = "Copied!"; }
  catch (e) { prompt("Copy:", location.href); }
  setTimeout(() => { $("share").textContent = "Link"; }, 1800);
});

$("out").addEventListener("click", () => {
  const url = $("out").toDataURL("image/jpeg", 0.92);
  window.open(url);
});

(function fromURL() {
  const p = new URLSearchParams(location.search);
  const ll = (s) => { const m = s && s.match(LATLON); return m ? [+m[1], +m[2]] : null; };
  const a = ll(p.get("a")); if (!a) return;
  places[0] = { lat: a[0], lon: a[1], label: p.get("an") || p.get("a"), heading: +(p.get("h") || 0) };
  $("p0").querySelector(".addr").value = places[0].label;
  showCompass(0);
  const bs = p.getAll("b"), bns = p.getAll("bn");
  for (let i = 0; i < bs.length; i++) {
    addPlace();
    const b = ll(bs[i]); if (!b) continue;
    const idx = places.length - 1;
    places[idx] = { lat: b[0], lon: b[1], label: bns[i] || bs[i], heading: 0 };
    $("p" + idx).querySelector(".addr").value = places[idx].label;
    showCompass(idx);
  }
  if (["imagery", "street", "topo"].includes(p.get("s"))) $("style").value = p.get("s");
  if (["s", "m", "l"].includes(p.get("z"))) $("size").value = p.get("z");
  go();
})();
