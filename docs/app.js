"use strict";
// zoomwarp UI: geocode -> worker render -> compose + label -> download/share.

const $ = (id) => document.getElementById(id);
const worker = new Worker("warp.js?v=1");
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

// ------------------------------------------------------------ geocoding (keyless)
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

// picked[i] = {lat, lon, label} chosen from suggestions (cleared on typing)
const picked = { a: null, b: null };
function wireSuggest(key) {
  const inp = $("q" + key), list = $("s" + key);
  let t = null, seq = 0;
  inp.addEventListener("input", () => {
    picked[key] = null; clearTimeout(t);
    if (key === "b") syncModes();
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
        const choose = () => { picked[key] = r; inp.value = r.label; list.hidden = true; };
        li.addEventListener("mousedown", (e) => { e.preventDefault(); choose(); });
        li.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); choose(); } });
        list.appendChild(li);
      }
      list.hidden = !res.length;
    }, 300);
  });
  inp.addEventListener("blur", () => setTimeout(() => { list.hidden = true; }, 150));
}
wireSuggest("a"); wireSuggest("b");

$("here").addEventListener("click", () => {
  if (!navigator.geolocation) return;
  $("here").textContent = "…";
  navigator.geolocation.getCurrentPosition((p) => {
    const lat = p.coords.latitude, lon = p.coords.longitude;
    picked.a = { lat, lon, label: "Here" }; $("qa").value = `${lat.toFixed(5)}, ${lon.toFixed(5)}`; $("here").textContent = "◎";
  }, () => { $("here").textContent = "◎"; }, { enableHighAccuracy: true, timeout: 15000 });
});

function twoMode() { return $("qb").value.trim().length > 0; }
function syncModes() { $("modes1").hidden = twoMode(); $("modes2").hidden = !twoMode(); }
function mode() { return document.querySelector(twoMode() ? "input[name=m2]:checked" : "input[name=m1]:checked").value; }

// ------------------------------------------------------------ sizes
const SIZES = {
  disk: { s: 1000, m: 1600, l: 2400 }, square: { s: 1000, m: 1600, l: 2400 },
  strip: { s: 800, m: 1200, l: 1600 }, bipolar: { s: 600, m: 900, l: 1300 }, dumbbell: { s: 500, m: 800, l: 1100 },
};
const HOW = {
  disk: "The center is rooftop scale. Each step outward zooms out further — neighborhood, city, region, continent — and the rim of the circle is the point on the opposite side of the planet. Straight out from the center is a true compass bearing (north is up).",
  square: "The same zoom as the disk, but the rings are squares, so the whole frame is used. The corners are the far side of the Earth.",
  strip: "An unrolled view: left to right is every compass direction around you, bottom to top is distance — your street at the bottom, the far side of the planet at the top. Shapes stay true everywhere (it is conformal), so nothing is smeared.",
  bipolar: "A bridge between two places: the first sits at the left end, the second at the right, both at rooftop scale. The straight route between them runs along the middle row, and the rest of the world wraps around above and below. Every spot on Earth appears exactly once, with true local shapes.",
  dumbbell: "House → world → house. The first place's strip unrolls from the left, the second's from the right, and they meet on the far side of the planet.",
};

// ------------------------------------------------------------ drawing
function toCanvas(img) {
  const c = document.createElement("canvas"); c.width = img.W; c.height = img.H;
  c.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(img.data.buffer || img.data), img.W, img.H), 0, 0);
  return c;
}
function composeDumbbell(imgs) {
  const [L, R] = imgs.map(toCanvas); // each: W = height, H = strip length
  const H = L.width, Ls = L.height, fade = 60, W = Ls * 2 - fade;
  const c = document.createElement("canvas"); c.width = W; c.height = H;
  const g = c.getContext("2d");
  g.save(); g.translate(Ls, 0); g.rotate(Math.PI / 2); g.drawImage(L, 0, 0); g.restore();   // bottom edge -> left
  const t = document.createElement("canvas"); t.width = Ls; t.height = H;
  const tg = t.getContext("2d");
  tg.save(); tg.translate(0, H); tg.rotate(-Math.PI / 2); tg.drawImage(R, 0, 0); tg.restore(); // bottom edge -> right
  tg.globalCompositeOperation = "destination-in";
  const grad = tg.createLinearGradient(0, 0, fade, 0); grad.addColorStop(0, "rgba(0,0,0,0)"); grad.addColorStop(1, "rgba(0,0,0,1)");
  tg.fillStyle = grad; tg.fillRect(0, 0, Ls, H);
  g.drawImage(t, Ls - fade, 0);
  return c;
}

function text(g, s, x, y, px, align = "left", base = "alphabetic") {
  g.font = `600 ${px}px system-ui, -apple-system, Segoe UI, sans-serif`;
  g.textAlign = align; g.textBaseline = base; g.lineJoin = "round";
  g.lineWidth = Math.max(3, px / 5); g.strokeStyle = "rgba(0,0,0,.7)"; g.strokeText(s, x, y);
  g.fillStyle = "rgba(255,255,255,.93)"; g.fillText(s, x, y);
}
function marker(g, x, y, r) {
  g.lineWidth = Math.max(2, r / 3);
  g.strokeStyle = "rgba(0,0,0,.6)"; g.beginPath(); g.arc(x, y, r + 1.5, 0, 2 * Math.PI); g.stroke();
  g.strokeStyle = "#ff4b3e"; g.beginPath(); g.arc(x, y, r, 0, 2 * Math.PI); g.stroke();
}
function annotate(base, ov, names) {
  const c = document.createElement("canvas"); c.width = base.width; c.height = base.height;
  const g = c.getContext("2d"); g.drawImage(base, 0, 0);
  const W = c.width, H = c.height;
  if (ov.kind === "disk" || ov.kind === "square") {
    const R = ov.R, px = Math.max(13, W / 90);
    for (const { r, label } of ov.rings) {
      g.strokeStyle = "rgba(255,255,255,.55)"; g.lineWidth = Math.max(1.5, W / 1000);
      g.beginPath();
      ov.kind === "square" ? g.rect(R - r, R - r, 2 * r, 2 * r) : g.arc(R, R, r, 0, 2 * Math.PI);
      g.stroke();
      const f = ov.kind === "square" ? 1 : Math.SQRT1_2;
      text(g, label, R + r * f + 6, R - r * f - 6, px);
    }
    marker(g, R, R, Math.max(6, W / 160));
  } else if (ov.kind === "strip") {
    const px = Math.max(13, W / 70);
    for (const { y, label } of ov.lines) { g.strokeStyle = "rgba(255,255,255,.45)"; g.lineWidth = 2; g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); text(g, label, 10, y - 5, px); }
    for (const { x, label } of ov.compass) text(g, label, Math.min(Math.max(x, 20), W - 20), 10, px * 1.2, "center", "top");
  } else if (ov.kind === "bipolar") {
    const px = Math.max(14, H / 40);
    ov.points.forEach(([x, y], i) => {
      marker(g, x, y, Math.max(6, H / 120));
      text(g, names[i] || "", x + (i ? -14 : 14), y - 14, px, i ? "right" : "left");
    });
  } else if (ov.kind === "dumbbell") {
    const px = Math.max(14, H / 40);
    text(g, names[0] || "", 12, H - 12, px, "left");
    text(g, names[1] || "", W - 12, H - 12, px, "right");
    text(g, "far side of the Earth", W / 2, 12, px * 0.8, "center", "top");
  }
  return c;
}

// ------------------------------------------------------------ run
let last = null; // {base, overlay, names, slug}
function showFinal() {
  if (!last) return;
  const src = $("labels").checked ? annotate(last.base, last.overlay, last.names) : last.base;
  const out = $("out"); out.width = src.width; out.height = src.height;
  out.getContext("2d").drawImage(src, 0, 0);
}
$("labels").addEventListener("change", showFinal);

function setStatus(frac, msg) { $("status").hidden = false; $("barfill").style.width = (frac * 100).toFixed(1) + "%"; $("msg").textContent = msg; }

async function resolve(key) {
  if (picked[key]) return picked[key];
  const q = $("q" + key).value.trim();
  const r = await geocode(q, 1);
  if (!r.length) throw new Error(`couldn't find “${q}”`);
  return r[0];
}

async function go() {
  const btn = $("go"); btn.disabled = true;
  try {
    setStatus(0.01, "Finding the place…");
    const A = await resolve("a");
    const B = twoMode() ? await resolve("b") : null;
    if (B && Math.abs(A.lat - B.lat) < 1e-4 && Math.abs(A.lon - B.lon) < 1e-4) throw new Error("those are the same place — pick two different ones");
    const m = mode(), size = SIZES[m][$("size").value];
    const job = { mode: m, a: [A.lat, A.lon], b: B ? [B.lat, B.lon] : null, style: $("style").value, size, ss: $("sharp").checked ? 2 : 1 };
    const t0 = performance.now();
    const res = await runInWorker(job, ({ phase, done, total }) => {
      const half = /\(2\/2\)/.test(phase) ? 0.5 : 0, span = m === "dumbbell" ? 0.5 : 1;
      const f = phase.startsWith("plan") ? 0.03 : phase.startsWith("tiles") ? 0.05 + 0.6 * done / total : 0.65 + 0.35 * done / total;
      setStatus(half + span * f, phase.startsWith("plan") ? "Working out which map pieces are needed…"
        : phase.startsWith("tiles") ? `Fetching map pieces ${done} / ${total}…` : "Bending…");
    });
    const base = m === "dumbbell" ? composeDumbbell(res.images) : toCanvas(res.images[0]);
    last = { base, overlay: res.overlay, names: [A.label, B && B.label], slug: (A.label + (B ? "-" + B.label : "")).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "map", mode: m };
    showFinal();
    $("how").textContent = HOW[m];
    $("result").hidden = false; $("status").hidden = true;
    const url = shareURL(A, B, m);
    history.replaceState(null, "", url);
    console.log(`zoomwarp ${m} ${base.width}x${base.height} in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
    $("result").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (e) {
    setStatus(0, "⚠ " + e.message); $("barfill").style.width = "0";
  } finally { btn.disabled = false; }
}
$("f").addEventListener("submit", (e) => { e.preventDefault(); go(); });

function shareURL(A, B, m) {
  const p = new URLSearchParams();
  p.set("a", `${A.lat.toFixed(6)},${A.lon.toFixed(6)}`); p.set("an", A.label);
  if (B) { p.set("b", `${B.lat.toFixed(6)},${B.lon.toFixed(6)}`); p.set("bn", B.label); }
  p.set("m", m); p.set("s", $("style").value); p.set("z", $("size").value);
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
  try { await navigator.clipboard.writeText(url); $("share").textContent = "Copied ✓"; }
  catch (e) { prompt("Copy this link:", url); }
  setTimeout(() => { $("share").textContent = "Copy link"; }, 1800);
});

// ------------------------------------------------------------ deep links
(function fromURL() {
  const p = new URLSearchParams(location.search);
  const ll = (s) => { const m = s && s.match(LATLON); return m ? [+m[1], +m[2]] : null; };
  const a = ll(p.get("a")); if (!a) return;
  picked.a = { lat: a[0], lon: a[1], label: p.get("an") || p.get("a") }; $("qa").value = picked.a.label;
  const b = ll(p.get("b"));
  if (b) { picked.b = { lat: b[0], lon: b[1], label: p.get("bn") || p.get("b") }; $("qb").value = picked.b.label; }
  syncModes();
  const m = p.get("m"), r = document.querySelector(`input[value="${m}"]`); if (r) r.checked = true;
  if (["imagery", "street", "topo"].includes(p.get("s"))) $("style").value = p.get("s");
  if (["s", "m", "l"].includes(p.get("z"))) $("size").value = p.get("z");
  go();
})();
