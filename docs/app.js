"use strict";
// zoomwarp page: places -> worker render (once per place set) -> instant wrap/rotate display.

const $ = (id) => document.getElementById(id);
const worker = new Worker("warp.js?v=17");
let jobId = 0;
const jobs = new Map(); // id -> {resolve, reject, onProgress}
worker.onmessage = (ev) => {
  const m = ev.data, j = jobs.get(m.id);
  if (!j) return;
  if (m.progress) return j.onProgress && j.onProgress(m.progress);
  jobs.delete(m.id);
  m.error ? j.reject(new Error(m.error)) : j.resolve(m.result);
};
function runInWorker(job, onProgress) {
  return new Promise((resolve, reject) => { const id = ++jobId; jobs.set(id, { resolve, reject, onProgress }); worker.postMessage({ id, job }); });
}
// finished pictures by job, so flipping back and forth (route) is instant
const cache = new Map();
const keyOf = (job) => JSON.stringify(job);
function remember(job, res) { cache.set(keyOf(job), res); while (cache.size > 6) cache.delete(cache.keys().next().value); }

// ------------------------------------------------------------ geocoding (no keys)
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
  return (await r.json()).features.map(f => ({ lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0], label: shortName(f.properties) }));
}
async function nominatim(q, limit) {
  const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=${limit}&q=${encodeURIComponent(q)}`);
  if (!r.ok) throw new Error("nominatim " + r.status);
  return (await r.json()).map(x => ({ lat: +x.lat, lon: +x.lon, label: x.display_name.split(",").slice(0, 3).join(",") }));
}
async function search(q, limit) {
  const m = q.match(LATLON);
  if (m && Math.abs(+m[1]) <= 90 && Math.abs(+m[2]) <= 180) return [{ lat: +m[1], lon: +m[2], label: q.trim() }];
  try { const r = await photon(q, limit); if (r.length) return r; } catch (e) { /* fall through */ }
  return nominatim(q, limit);
}

// ------------------------------------------------------------ places
const MAX = 5;
const TRY = [
  { label: "Eiffel Tower, Paris", lat: 48.85826, lon: 2.29450 },
  { label: "Sydney Opera House", lat: -33.85678, lon: 151.21530 },
  { label: "Golden Gate Bridge", lat: 37.81993, lon: -122.47826 },
  { label: "Mount Fuji", lat: 35.36063, lon: 138.72741 },
  { label: "Times Square, New York", lat: 40.75800, lon: -73.98555 },
];
let rows = []; // {el, input, place|null}

function addRow(place) {
  if (rows.length >= MAX) return null;
  const el = document.createElement("div"); el.className = "place";
  el.innerHTML = `<input placeholder="Type an address or a landmark"> <a href="#" title="Remove">remove</a><ul class="sugg" hidden></ul>`;
  const row = { el, input: el.querySelector("input"), list: el.querySelector("ul"), place: null };
  rows.push(row); $("places").appendChild(el);
  el.querySelector("a").addEventListener("click", (e) => { e.preventDefault(); removeRow(row); });
  wireSearch(row);
  if (place) setPlace(row, place, true);
  refreshSide();
  return row;
}
function removeRow(row) {
  row.el.remove(); rows = rows.filter(r => r !== row);
  if (!rows.length) addRow();
  refreshSide(); changed();
}
function setPlace(row, p, quiet) {
  row.place = { lat: p.lat, lon: p.lon, label: p.label };
  row.input.value = p.label; row.list.hidden = true;
  refreshSide();
  if (!quiet) changed();
}
function wireSearch(row) {
  let t = null, seq = 0;
  row.input.addEventListener("input", () => {
    if (row.place) { row.place = null; changed(); }
    clearTimeout(t);
    const q = row.input.value.trim();
    if (q.length < 3) { row.list.hidden = true; return; }
    t = setTimeout(async () => {
      const my = ++seq;
      let res = [];
      try { res = await search(q, 6); } catch (e) { return; }
      if (my !== seq) return;
      row.list.innerHTML = "";
      for (const r of res) {
        const li = document.createElement("li"); li.textContent = r.label;
        li.addEventListener("mousedown", (e) => { e.preventDefault(); setPlace(row, r); });
        row.list.appendChild(li);
      }
      row.list.hidden = !res.length;
    }, 250);
  });
  row.input.addEventListener("keydown", async (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const first = row.list.querySelector("li");
    if (first) return first.dispatchEvent(new MouseEvent("mousedown"));
    const res = await search(row.input.value, 1).catch(() => []);
    if (res.length) setPlace(row, res[0]); else say("Could not find that place.");
  });
  row.input.addEventListener("blur", () => setTimeout(() => { row.list.hidden = true; }, 150));
}
function refreshSide() {
  const n = chosen().length;
  $("add").hidden = rows.length >= MAX;
  $("routebox").hidden = n !== 2;
  const empty = rows.length === 1 && !rows[0].place;
  const tr = $("try");
  tr.innerHTML = "";
  if (empty) {
    tr.append("Try: ");
    TRY.forEach((p, i) => {
      const a = document.createElement("a"); a.href = "#"; a.textContent = p.label;
      a.addEventListener("click", (e) => { e.preventDefault(); setPlace(rows[0], p); });
      tr.append(a); if (i < TRY.length - 1) tr.append(", ");
    });
  }
}
const chosen = () => rows.map(r => r.place).filter(Boolean);

$("add").addEventListener("click", () => { const r = addRow(); if (r) r.input.focus(); });
$("here").addEventListener("click", () => {
  if (!navigator.geolocation) return say("This browser cannot share its location.");
  say("Asking for your location...");
  navigator.geolocation.getCurrentPosition((p) => {
    const row = rows.find(r => !r.place) || addRow();
    if (!row) return say("Five places is the limit.");
    setPlace(row, { lat: p.coords.latitude, lon: p.coords.longitude, label: "My location" });
  }, () => say("Location was not shared."), { enableHighAccuracy: true, timeout: 15000 });
});

// ------------------------------------------------------------ options
const val = (name) => document.querySelector(`input[name=${name}]:checked`).value;
for (const name of ["style", "size"]) document.querySelectorAll(`input[name=${name}]`).forEach(i => i.addEventListener("change", changed));
$("sharp").addEventListener("change", changed);
document.querySelectorAll("input[name=route]").forEach(i => i.addEventListener("change", () => { heading = val("route") === "long" ? 180 : 0; drawCompass(); renderNow(); }));
// keep the Short/Long presets in step with the dial
function syncRoute() { const t = Math.round(heading) % 360; document.querySelectorAll("input[name=route]").forEach(i => { i.checked = (i.value === "short" && t === 0) || (i.value === "long" && t === 180); }); }

const SIZES = { 1: { s: 500, m: 800, l: 1200 }, 2: { s: 500, m: 800, l: 1200 }, n: { s: 500, m: 800, l: 1200 } };

// ------------------------------------------------------------ render once, display many
let shown = null;   // {canvas (native), kind, rot, places}
let heading = 0;    // one place: compass bearing in the middle column; two places: the turn (0 = short way, 180 = long way)
let lastN = 0;
let timer = null, busy = false;

function say(s) { $("msg").textContent = s; }
function changed() { clearTimeout(timer); timer = setTimeout(renderNow, 120); }

let token = 0;
function jobFor(ps, turn) {
  const size = SIZES[ps.length > 2 ? "n" : ps.length][val("size")];
  const job = { style: val("style"), size, ss: $("sharp").checked ? 2 : 1, places: ps.map(p => ({ lat: p.lat, lon: p.lon, label: p.label })) };
  if (ps.length === 1) Object.assign(job, { mode: "strip", a: [ps[0].lat, ps[0].lon], stripMin: 30, heading: 0 });
  else if (ps.length === 2) Object.assign(job, { mode: "pair", turn: ((Math.round(turn) % 360) + 360) % 360 });
  else job.mode = "flow";
  return job;
}
function show(res, n) {
  const im = res.images[0], c = document.createElement("canvas");
  c.width = im.W; c.height = im.H;
  c.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(im.data.buffer ? im.data.buffer.slice(0) : im.data), im.W, im.H), 0, 0);
  shown = { canvas: c, kind: n === 1 ? "single" : res.kind, rot: res.rot || 0, n, turn: res.turn || 0 };
  say("");
  $("dl").disabled = $("share").disabled = false;
  draw();
}
async function renderNow() {
  const ps = chosen(), my = ++token;
  history.replaceState(null, "", shareURL());
  if (!ps.length) { shown = null; draw(); say(""); return; }
  if ((ps.length <= 2 || lastN <= 2) && ps.length !== lastN) { heading = 0; syncRoute(); }
  lastN = ps.length;
  const job = jobFor(ps, heading);
  const hit = cache.get(keyOf(job));
  if (hit) { show(hit, ps.length); }
  else {
    try {
      say("Working...");
      const res = await runInWorker(job, ({ phase, done, total }) => {
        if (my !== token) return;
        say(phase.startsWith("tiles") ? `Fetching map tiles ${done} of ${total}` : phase.startsWith("draw") ? `Drawing ${Math.round(100 * done / total)}%` : "Working...");
      });
      remember(job, res);
      if (my !== token) return;
      show(res, ps.length);
    } catch (e) {
      if (my === token) say(e.message);
      return;
    }
  }
  // two places: quietly draw the other route too, so the toggle is instant
  if (ps.length === 2) {
    const other = jobFor(ps, heading + 180);
    if (!cache.has(keyOf(other))) runInWorker(other).then(r => remember(other, r)).catch(() => {});
  }
}

// wrap-translate + rotate the native picture onto the visible canvas. No resampling, so instant.
function draw() {
  const out = $("out"), g = out.getContext("2d");
  $("compass").hidden = !(shown && (shown.kind === "single" || shown.kind === "pair"));
  if (!shown) { out.width = out.height = 0; return; }
  const src = shown.canvas, W = src.width, H = src.height;
  let dx = 0, dy = 0;
  if (shown.kind === "single") dx = Math.round(((heading / 360) % 1 + 1) % 1 * W);
  // two places while dragging: roll the rows (preview); the release re-renders with the houses re-centred
  if (shown.kind === "pair") dy = Math.round(((((heading - shown.turn) / 360) % 1) + 1) % 1 * H) % H;
  const rot = shown.rot, side = rot === 90 || rot === 270;
  const ow = side ? H : W, oh = side ? W : H;
  if (out.width !== ow || out.height !== oh) { out.width = ow; out.height = oh; fit(); }
  g.save();
  g.clearRect(0, 0, ow, oh);
  g.translate(ow / 2, oh / 2); g.rotate(rot * Math.PI / 180); g.translate(-W / 2, -H / 2);
  g.beginPath(); g.rect(0, 0, W, H); g.clip();
  for (const ox of dx ? [-dx, W - dx] : [0]) for (const oy of dy ? [-dy, H - dy] : [0]) g.drawImage(src, ox, oy);
  g.restore();
  drawCompass();
}

// biggest fit: sidebar on the left, or on top (phones) — whichever shows the picture larger
function fit() {
  const out = $("out");
  if (!out.width) return;
  const vw = document.documentElement.clientWidth, vh = window.innerHeight, a = out.width / out.height;
  const sideW = 290;
  document.body.classList.add("top");
  const topH = $("side").offsetHeight;
  const scaleFor = (bw, bh) => { const h = Math.min(bh, bw / a); return h * h * a; };
  const leftArea = vw > 600 ? scaleFor(vw - sideW - 10, vh - 10) : 0;
  const topArea = scaleFor(vw - 10, Math.max(100, vh - topH - 10));
  const useTop = topArea > leftArea;
  document.body.classList.toggle("top", useTop);
  const bw = useTop ? vw - 10 : vw - sideW - 10, bh = useTop ? Math.max(100, vh - topH - 10) : vh - 10;
  const h = Math.min(bh, bw / a);
  out.style.height = Math.floor(h) + "px"; out.style.width = Math.floor(h * a) + "px";
  out.style.marginTop = useTop ? "0" : "5px";
}
window.addEventListener("resize", fit);

// click the picture: full size in a new tab
$("out").addEventListener("click", () => {
  if (!shown) return;
  const w = window.open("", "_blank");
  $("out").toBlob((b) => { const u = URL.createObjectURL(b); if (w) w.location = u; else location.href = u; }, "image/png");
});
$("dl").addEventListener("click", () => {
  const name = "zoomwarp-" + chosen().map(p => p.label).join("-").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
  $("out").toBlob((b) => {
    const a = document.createElement("a"); a.href = URL.createObjectURL(b); a.download = name + ".png"; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }, "image/png");
});
$("share").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(location.href); $("share").textContent = "Copied"; }
  catch (e) { prompt("Copy this link:", location.href); }
  setTimeout(() => { $("share").textContent = "Copy link"; }, 1500);
});

// ------------------------------------------------------------ the compass (single place)
function drawCompass() {
  const c = $("compass"); if (c.hidden) return;
  const g = c.getContext("2d"), r = 40, cx = 48, cy = 48;
  g.clearRect(0, 0, 96, 96);
  g.fillStyle = "#ffe04a"; g.strokeStyle = "#000"; g.lineWidth = 2;
  g.beginPath(); g.arc(cx, cy, r, 0, 2 * Math.PI); g.fill(); g.stroke();
  // googly eyes that look where you are facing
  const a = heading * Math.PI / 180, lx = Math.sin(a) * 3, ly = -Math.cos(a) * 3;
  for (const ex of [-13, 13]) {
    g.fillStyle = "#fff"; g.beginPath(); g.arc(cx + ex, cy - 8, 9, 0, 2 * Math.PI); g.fill(); g.stroke();
    g.fillStyle = "#000"; g.beginPath(); g.arc(cx + ex + lx, cy - 8 + ly, 4, 0, 2 * Math.PI); g.fill();
  }
  g.beginPath(); g.arc(cx, cy + 6, 14, 0.15 * Math.PI, 0.85 * Math.PI); g.stroke();
  // the needle (red end = the direction in the middle of the picture)
  g.save(); g.translate(cx, cy); g.rotate(a);
  g.fillStyle = "#e22"; g.beginPath(); g.moveTo(0, -r - 6); g.lineTo(-6, -r + 8); g.lineTo(6, -r + 8); g.fill(); g.stroke();
  g.restore();
  g.fillStyle = "#000"; g.font = "bold 11px Verdana"; g.textAlign = "center"; g.fillText("N", cx, 10);
}
(function wireCompass() {
  const c = $("compass");
  let drag = false;
  const set = (e) => {
    const b = c.getBoundingClientRect(), p = e.touches ? e.touches[0] : e;
    heading = (Math.atan2(p.clientX - b.left - b.width / 2, -(p.clientY - b.top - b.height / 2)) * 180 / Math.PI + 360) % 360;
    draw();
  };
  c.addEventListener("pointerdown", (e) => { drag = true; c.setPointerCapture(e.pointerId); set(e); });
  c.addEventListener("pointermove", (e) => { if (drag) set(e); });
  c.addEventListener("pointerup", () => { drag = false; syncRoute(); history.replaceState(null, "", shareURL()); if (shown && shown.kind === "pair") renderNow(); });
  c.style.touchAction = "none";
})();

// ------------------------------------------------------------ links
function shareURL() {
  const p = new URLSearchParams();
  for (const pl of chosen()) p.append("p", `${pl.lat.toFixed(6)},${pl.lon.toFixed(6)},${pl.label}`);
  if (val("style") !== "imagery") p.set("map", val("style"));
  if (val("size") !== "m") p.set("size", val("size"));
  if (heading) p.set("heading", Math.round(heading));
  const q = p.toString();
  return location.pathname + (q ? "?" + q : "");
}
(function fromURL() {
  const u = new URLSearchParams(location.search);
  const pick = (name, v) => { const el = document.querySelector(`input[name=${name}][value="${v}"]`); if (el) el.checked = true; };
  if (u.get("map")) pick("style", u.get("map"));
  if (u.get("size")) pick("size", u.get("size"));
  if (u.get("route")) pick("route", u.get("route"));
  heading = +u.get("heading") || (u.get("route") === "long" ? 180 : 0);
  lastN = u.getAll("p").length;
  syncRoute();
  const ps = u.getAll("p").map(s => { const [lat, lon, ...rest] = s.split(","); return { lat: +lat, lon: +lon, label: rest.join(",") || `${lat}, ${lon}` }; })
    .filter(p => isFinite(p.lat) && isFinite(p.lon)).slice(0, MAX);
  if (!ps.length) { addRow(); return; }
  ps.forEach(p => addRow(p));
  changed();
})();
