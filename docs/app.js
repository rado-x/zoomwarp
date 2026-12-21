"use strict";

const $ = (id) => document.getElementById(id);
const worker = new Worker("warp.js?v=5");
let jobId = 0, activeJob = null, jobCb = null;
worker.onmessage = (ev) => {
  const m = ev.data;
  if (!activeJob || m.id !== activeJob) return;
  if (m.progress) { if (jobCb) jobCb.onProgress(m.progress); return; }
  const cb = jobCb; activeJob = null; jobCb = null;
  m.error ? cb.reject(new Error(m.error)) : cb.resolve(m.result);
};
function runInWorker(job, onProgress) {
  if (activeJob) { activeJob = null; jobCb = null; }
  const id = ++jobId;
  return new Promise((resolve, reject) => {
    activeJob = id; jobCb = { resolve, reject, onProgress: onProgress || (() => {}) };
    worker.postMessage({ id, job });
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
  return (await r.json()).features.map(f => ({ lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0], label: shortName(f.properties) }));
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

function bearing(lat1, lon1, lat2, lon2) {
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const y = Math.sin(dLon) * Math.cos(lat2 * Math.PI / 180);
  const x = Math.cos(lat1 * Math.PI / 180) * Math.sin(lat2 * Math.PI / 180) - Math.sin(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.cos(dLon);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

const places = {};
const MAX_PLACES = 5;
let placeCounter = 0;

function createPlaceRow() {
  const idx = placeCounter++;
  places[idx] = null;
  const div = document.createElement("div");
  div.className = "place"; div.id = "p" + idx;
  div.innerHTML = `<input class="addr" placeholder="address" autocomplete="off"><button type="button" class="loc">My Location</button><button type="button" class="del" title="Remove">\u00d7</button><ul class="sugg" hidden></ul>`;
  $("inputs").appendChild(div);
  wireSuggest(idx);
  wireLoc(idx);
  div.querySelector(".del").addEventListener("click", () => removePlace(idx));
  updateAddButton();
  return idx;
}

function removePlace(idx) {
  const div = $("p" + idx);
  if (!div) return;
  div.remove();
  delete places[idx];
  updateAddButton();
  scheduleRender();
}

function updateAddButton() {
  const count = Object.keys(places).filter(k => places[k] !== undefined && $("p" + k)).length;
  $("addplace").hidden = count >= MAX_PLACES;
}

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
        const choose = () => { places[idx] = { lat: r.lat, lon: r.lon, label: r.label, heading: 0 }; inp.value = r.label; list.hidden = true; showCompass(idx); scheduleRender(); };
        li.addEventListener("mousedown", (e) => { e.preventDefault(); choose(); });
        li.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); choose(); } });
        list.appendChild(li);
      }
      list.hidden = !res.length;
    }, 300);
  });
  inp.addEventListener("blur", () => setTimeout(() => { list.hidden = true; }, 150));
}

function wireLoc(idx) {
  const div = $("p" + idx), btn = div.querySelector(".loc"), inp = div.querySelector(".addr");
  btn.addEventListener("click", () => {
    if (!navigator.geolocation) return;
    btn.textContent = "...";
    navigator.geolocation.getCurrentPosition((p) => {
      const lat = p.coords.latitude, lon = p.coords.longitude;
      places[idx] = { lat, lon, label: "My Location", heading: 0 };
      inp.value = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
      btn.textContent = "My Location"; showCompass(idx); scheduleRender();
    }, () => { btn.textContent = "My Location"; }, { enableHighAccuracy: true, timeout: 15000 });
  });
}

createPlaceRow();
$("addplace").addEventListener("click", () => { createPlaceRow(); });

let compassIdx = -1, compassAngle = 0, dragging = false, dragStart = 0, angleStart = 0;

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

$("compass").addEventListener("mousedown", (e) => { dragging = true; dragStart = compassMouse(e); angleStart = compassAngle; e.preventDefault(); });
document.addEventListener("mousemove", (e) => { if (!dragging) return; compassAngle = angleStart + compassMouse(e) - dragStart; drawCompass(); scheduleRender(); });
document.addEventListener("mouseup", () => { dragging = false; });
$("compass").addEventListener("touchstart", (e) => { dragging = true; dragStart = compassMouse(e.touches[0]); angleStart = compassAngle; e.preventDefault(); }, { passive: false });
document.addEventListener("touchmove", (e) => { if (!dragging) return; compassAngle = angleStart + compassMouse(e.touches[0]) - dragStart; drawCompass(); scheduleRender(); });
document.addEventListener("touchend", () => { dragging = false; });

const STRIP_SIZES = { s: 800, m: 1200, l: 1600 };

function toCanvas(img) {
  const c = document.createElement("canvas"); c.width = img.W; c.height = img.H;
  c.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(img.data.buffer || img.data), img.W, img.H), 0, 0);
  return c;
}

function composeCircular(imgs, headings) {
  const N = imgs.length;
  const W = imgs[0].W, H = imgs[0].H;
  const MAX_D = 3000;
  const scale = Math.min(1, MAX_D / (2 * H));
  const D = Math.round(2 * H * scale);
  const R = D / 2;
  const out = document.createElement("canvas"); out.width = D; out.height = D;
  const g = out.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, D, D);
  for (let i = 0; i < N; i++) {
    const strip = toCanvas(imgs[i]);
    const heading = headings[i];
    g.save();
    g.translate(R, R);
    g.rotate(heading * Math.PI / 180);
    const halfAngle = Math.PI / N + 0.03;
    g.beginPath(); g.moveTo(0, 0);
    g.arc(0, 0, R + 1, -Math.PI / 2 - halfAngle, -Math.PI / 2 + halfAngle);
    g.closePath(); g.clip();
    const sw = W * scale, sh = H * scale;
    g.drawImage(strip, -sw / 2, -sh, sw, sh);
    g.restore();
  }
  return out;
}

let lastResolved = null, renderTimer = null;

function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(render, dragging ? 50 : 200);
}

function getResolved() {
  const r = [];
  for (const k of Object.keys(places)) {
    const idx = +k;
    if (!places[idx] || !$("p" + idx)) continue;
    r.push(places[idx]);
  }
  return r;
}

async function render() {
  const resolved = getResolved();
  if (!resolved.length) { $("msg").textContent = "type an address"; return; }
  lastResolved = resolved;
  $("msg").textContent = "Loading...";
  try {
    const size = STRIP_SIZES[$("size").value];
    const style = $("style").value;
    const ss = $("sharp").checked ? 2 : 1;
    const N = resolved.length;
    if (N === 1) {
      const A = resolved[0];
      const heading = (A.heading || 0);
      const job = { mode: "strip", a: [A.lat, A.lon], b: null, style, size, ss, heading };
      const res = await runInWorker(job, ({ phase, done, total }) => {
        $("msg").textContent = phase.startsWith("plan") ? "Planning..." : phase.startsWith("tiles") ? `Tiles ${done}/${total}...` : "Bending...";
      });
      displayCanvas(toCanvas(res.images[0]));
    } else {
      let clat = 0, clon = 0;
      for (const p of resolved) { clat += p.lat; clon += p.lon; }
      clat /= N; clon /= N;
      const headings = resolved.map(p => bearing(clat, clon, p.lat, p.lon));
      const wedgeWidth = Math.round(size * 2 / N);
      const wedgeAngle = 2 * Math.PI / N;
      const job = {
        mode: "multi",
        places: resolved.map((p, i) => ({ lat: p.lat, lon: p.lon, heading: headings[i], width: wedgeWidth, wedgeAngle })),
        style, ss
      };
      const res = await runInWorker(job, ({ phase, done, total }) => {
        $("msg").textContent = phase.replace(/\(\d+\/\d+\)/, "") + ` ${done}/${total}...`;
      });
      const composed = composeCircular(res.images, headings);
      displayCanvas(composed);
    }
    $("dl").hidden = false; $("share").hidden = false; $("msg").textContent = "";
    history.replaceState(null, "", shareURL(resolved));
  } catch (e) { $("msg").textContent = e.message; }
}

function displayCanvas(canvas) {
  const out = $("out");
  out.width = canvas.width; out.height = canvas.height;
  out.getContext("2d").drawImage(canvas, 0, 0);
  fitImage();
}

function fitImage() {
  const out = $("out"), main = $("main");
  if (!out.width || !out.height) return;
  const mw = main.clientWidth - 8, mh = main.clientHeight - 8;
  const scale = Math.min(mw / out.width, mh / out.height, 1);
  out.style.width = Math.round(out.width * scale) + "px";
  out.style.height = Math.round(out.height * scale) + "px";
}
window.addEventListener("resize", fitImage);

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
    a.download = "zoomwarp.jpg"; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }, "image/jpeg", 0.92);
});
$("share").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(location.href); $("share").textContent = "Copied!"; }
  catch (e) { prompt("Copy:", location.href); }
  setTimeout(() => { $("share").textContent = "Link"; }, 1800);
});
$("out").addEventListener("click", () => { window.open($("out").toDataURL("image/jpeg", 0.92)); });

(function fromURL() {
  const p = new URLSearchParams(location.search);
  const ll = (s) => { const m = s && s.match(LATLON); return m ? [+m[1], +m[2]] : null; };
  const a = ll(p.get("a")); if (!a) return;
  const idx0 = createPlaceRow();
  places[idx0] = { lat: a[0], lon: a[1], label: p.get("an") || p.get("a"), heading: +(p.get("h") || 0) };
  $("p" + idx0).querySelector(".addr").value = places[idx0].label;
  showCompass(idx0);
  const bs = p.getAll("b"), bns = p.getAll("bn");
  for (let i = 0; i < bs.length; i++) {
    const b = ll(bs[i]); if (!b) continue;
    const idx = createPlaceRow();
    places[idx] = { lat: b[0], lon: b[1], label: bns[i] || bs[i], heading: 0 };
    $("p" + idx).querySelector(".addr").value = places[idx].label;
    showCompass(idx);
  }
  if (["imagery", "street", "topo"].includes(p.get("s"))) $("style").value = p.get("s");
  if (["s", "m", "l"].includes(p.get("z"))) $("size").value = p.get("z");
  render();
})();
