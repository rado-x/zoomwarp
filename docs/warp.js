/* zoomwarp engine — runs in a Web Worker (or node, for tests).
 *
 * Every output pixel is mapped to a bearing + ground distance from a center point,
 * then sampled from web-map tiles at whatever zoom matches the local scale there
 * (z19 near the center, z1 at the rim), blending the two bracketing levels so there
 * are no seams. Port of zoomwarp.py / twopoint.py.
 *
 * The visitor's browser fetches the tiles itself: no server, no key.
 */
"use strict";

const RE = 6371008.8;                         // mean Earth radius, m
const MERC_RES0 = 2 * Math.PI * 6378137 / 256; // m/px at z0, equator
const MAX_Z = 19;
const D2R = Math.PI / 180, R2D = 180 / Math.PI;

const STYLES = {
  imagery: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
  street: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}",
  topo: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}",
};

// ------------------------------------------------------------------ geodesy
function inverse(lat1, lon1, lat2, lon2) {
  // angular distance (rad) and initial bearing (rad, clockwise from N) 1 -> 2
  const p1 = lat1 * D2R, p2 = lat2 * D2R, dl = (lon2 - lon1) * D2R;
  const c = Math.acos(Math.max(-1, Math.min(1,
    Math.sin(p1) * Math.sin(p2) + Math.cos(p1) * Math.cos(p2) * Math.cos(dl))));
  const th = Math.atan2(Math.sin(dl) * Math.cos(p2),
    Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl));
  return [c, th];
}

function destination(lat0, lon0, bearing, c, out) {
  const p1 = lat0 * D2R, l1 = lon0 * D2R;
  const sp2 = Math.sin(p1) * Math.cos(c) + Math.cos(p1) * Math.sin(c) * Math.cos(bearing);
  const p2 = Math.asin(Math.max(-1, Math.min(1, sp2)));
  const l2 = l1 + Math.atan2(Math.sin(bearing) * Math.sin(c) * Math.cos(p1), Math.cos(c) - Math.sin(p1) * sp2);
  out[0] = p2 * R2D;
  out[1] = ((l2 * R2D + 540) % 360 + 360) % 360 - 180;
}

function offset(lat, lon, bearingDeg, distM) {
  const o = [0, 0];
  destination(lat, lon, bearingDeg * D2R, distM / RE, o);
  return o;
}

// ------------------------------------------------------------------ layouts
// Each layout: {W, H, map(X, Y, o)} writing o = [c, bearing, res, valid], plus overlay info.

const RINGS = [[30, "30 m"], [300, "300 m"], [3e3, "3 km"], [30e3, "30 km"],
  [300e3, "300 km"], [3e6, "3,000 km"], [15e6, "15,000 km"]];

class LogRadial {
  // pow law: d = a*p*r0*((1 + r/r0)^(1/p) - 1) — linear core, then d ~ r^(1/p)
  constructor(size, a, dMax, square, p) {
    this.W = this.H = size; this.R = size / 2; this.a = a; this.square = square; this.p = p;
    let lo = 1e-3, hi = this.R * 10, k = 1;
    for (let i = 0; i < 200; i++) { k = (lo + hi) / 2; if (this._d(this.R, k) > dMax) lo = k; else hi = k; }
    this.k = k;
  }
  _d(r, k) { return this.a * this.p * k * (Math.pow(1 + r / k, 1 / this.p) - 1); }
  rOfD(d) { return this.k * (Math.pow(1 + d / (this.a * this.p * this.k), this.p) - 1); }
  map(X, Y, o) {
    const dx = X - this.R, dy = this.R - Y;
    const r = this.square ? Math.max(Math.abs(dx), Math.abs(dy)) : Math.hypot(dx, dy);
    const bearing = Math.atan2(dx, dy);
    const c = Math.min(this._d(r, this.k) / RE, Math.PI);
    const resRad = this.a * Math.pow(1 + r / this.k, 1 / this.p - 1);
    const ring = this.square ? 8 * r : 2 * Math.PI * r;
    const resTan = r < 1 ? this.a : 2 * Math.PI * RE * Math.sin(c) / Math.max(ring, 1e-6);
    o[0] = c; o[1] = bearing; o[2] = Math.sqrt(resRad * Math.max(resTan, resRad / 8)); o[3] = r <= this.R;
  }
  overlay() {
    const rings = [];
    for (const [d, label] of RINGS) { const r = this.rOfD(d); if (r <= this.R) rings.push({ r, label }); }
    return { kind: this.square ? "square" : "disk", R: this.R, rings };
  }
}

class Strip {
  constructor(width, dMin, dMax, headingDeg, wedgeAngle) {
    this.W = width; this.heading = headingDeg * D2R;
    this.wedgeAngle = wedgeAngle || (2 * Math.PI);
    this.k = width / this.wedgeAngle;
    this.cMin = dMin / RE; this.cMax = dMax / RE;
    this.H = Math.round(this.k * Math.log(Math.tan(this.cMax / 2) / Math.tan(this.cMin / 2)));
    this.t0 = Math.tan(this.cMin / 2);
  }
  yOfD(d) { return this.H - this.k * Math.log(Math.tan(d / RE / 2) / this.t0); }
  map(X, Y, o) {
    const c = 2 * Math.atan(this.t0 * Math.exp((this.H - Y) / this.k));
    o[0] = c; o[1] = (X / this.W - 0.5) * this.wedgeAngle + this.heading; o[2] = RE * Math.sin(c) / this.k; o[3] = true;
  }
  overlay() {
    const lines = [];
    for (const [d, label] of RINGS) if (this.cMin * RE < d && d < this.cMax * RE) lines.push({ y: this.yOfD(d), label });
    const h = this.heading * R2D, compass = [];
    for (const [deg, lab] of [[0, "N"], [90, "E"], [180, "S"], [270, "W"]]) {
      const frac = ((((deg - h) / 360 + 0.5) % 1) + 1) % 1;
      compass.push({ x: frac * this.W, label: lab });
    }
    return { kind: "strip", lines, compass };
  }
}

class Bipolar {
  // Conformal map with both points as poles: stereographic projection centered on A,
  // a Möbius transform sending A->0 and B->infinity, then a complex log.
  constructor(A, B, height, dMinA, dMinB) {
    this.A = A; this.H = height; this.k = height / (2 * Math.PI);
    const [cab, thab] = inverse(A[0], A[1], B[0], B[1]);
    const tb = Math.tan(cab / 2);
    this.br = tb * Math.cos(thab); this.bi = tb * Math.sin(thab); this.babs = tb;
    this.uMin = Math.log(Math.tan(dMinA / RE / 2) / tb);
    const tz = Math.tan((cab - dMinB / RE) / 2);
    // |zp| / |b - zp| with zp on the same ray as b
    this.uMax = Math.log(tz / (tb - tz));
    this.W = Math.round(this.k * (this.uMax - this.uMin));
  }
  xyOfPoint(lat, lon) {
    const [c, th] = inverse(this.A[0], this.A[1], lat, lon);
    const t = Math.tan(c / 2), zr = t * Math.cos(th), zi = t * Math.sin(th);
    // w = log(z / (b - z))
    const dr = this.br - zr, di = this.bi - zi, den = dr * dr + di * di;
    const qr = (zr * dr + zi * di) / den, qi = (zi * dr - zr * di) / den;
    return [this.k * (Math.log(Math.hypot(qr, qi)) - this.uMin), this.H / 2 + this.k * Math.atan2(qi, qr)];
  }
  map(X, Y, o) {
    const wr = X / this.k + this.uMin, wi = (Y - this.H / 2) / this.k;
    const e = Math.exp(wr), mr = e * Math.cos(wi), mi = e * Math.sin(wi);
    // z = b*m/(1+m)
    const nr = this.br * mr - this.bi * mi, ni = this.br * mi + this.bi * mr;
    const dr = 1 + mr, di = mi, den = dr * dr + di * di;
    const zr = (nr * dr + ni * di) / den, zi = (ni * dr - nr * di) / den;
    const az = Math.hypot(zr, zi);
    o[0] = 2 * Math.atan(az); o[1] = Math.atan2(zi, zr);
    o[2] = 2 * RE * (this.babs * e / den) / (1 + az * az) / this.k; o[3] = true;
  }
}

class Flat {
  // plain top-down disk (azimuthal equidistant, constant scale)
  constructor(radiusM, res) {
    this.res = res; this.R = radiusM / res; this.W = this.H = Math.ceil(2 * this.R);
  }
  map(X, Y, o) {
    const dx = X - this.W / 2, dy = this.H / 2 - Y, r = Math.hypot(dx, dy);
    o[0] = r * this.res / RE; o[1] = Math.atan2(dx, dy); o[2] = this.res; o[3] = r <= this.R;
  }
}

// ------------------------------------------------------------------ tiles
const TILE_BYTES = 256 * 256 * 3;
const key3 = (z, x, y) => (z * 1048576 + x) * 1048576 + y;

class TileStore {
  constructor(fetcher, cap) {
    this.fetcher = fetcher; // async (url) -> Uint8Array RGB 256x256 | null
    this.cap = cap || 900;
    this.mem = new Map();
    this.blank = new Uint8Array(TILE_BYTES).fill(200);
  }
  async ensure(style, keys, onProgress) {
    const todo = keys.filter(k => !this.mem.has(style + k));
    let done = 0, i = 0;
    const tpl = STYLES[style];
    const worker = async () => {
      while (i < todo.length) {
        const k = todo[i++];
        const y = k % 1048576, x = Math.floor(k / 1048576) % 1048576, z = Math.floor(k / 1099511627776);
        let a = null;
        for (let tries = 0; tries < 3 && !a; tries++) {
          try { a = await this.fetcher(tpl.replace("{z}", z).replace("{x}", x).replace("{y}", y)); } catch (e) { a = null; }
        }
        this.mem.set(style + k, a || this.blank);
        done++;
        if (onProgress && (done % 8 === 0 || done === todo.length)) onProgress(done, todo.length);
      }
    };
    await Promise.all(Array.from({ length: 12 }, worker));
    return todo.length;
  }
  trim(keep) {
    // drop oldest entries beyond cap, never ones needed right now
    for (const k of this.mem.keys()) {
      if (this.mem.size <= this.cap) break;
      if (!keep.has(k)) this.mem.delete(k);
    }
  }
}

// ------------------------------------------------------------------ render
function zoomAt(lat, res) {
  return Math.log2(MERC_RES0 * Math.cos(Math.max(-85, Math.min(85, lat)) * D2R) / Math.max(res, 1e-3));
}

// For a sample at (lat, lon, zf): the two zoom levels, blend weight, and merc coords.
function prep(lat, lon, zf, s) {
  if (Math.abs(lat) > 84.9) zf = Math.min(zf, 3);
  zf = Math.max(0, Math.min(MAX_Z, zf));
  const z0 = Math.min(Math.floor(zf), MAX_Z - 1);
  s.z0 = z0; s.t = Math.max(0, Math.min(1, zf - z0));
  const latc = Math.max(-84.9, Math.min(84.9, lat)) * D2R;
  s.mx = (lon + 180) / 360;
  s.my = (1 - Math.log(Math.tan(latc) + 1 / Math.cos(latc)) / Math.PI) / 2;
}

function forEachSample(layout, lat0, lon0, ss, rowFrom, rowTo, fn) {
  const o = [0, 0, 0, false], ll = [0, 0];
  for (let row = rowFrom; row < rowTo; row++) {
    for (let col = 0; col < layout.W; col++) {
      for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) {
        layout.map(col + (sx + 0.5) / ss, row + (sy + 0.5) / ss, o);
        if (!o[3]) { fn(row, col, null); continue; }
        destination(lat0, lon0, o[1], o[0], ll);
        fn(row, col, ll[0], ll[1], zoomAt(ll[0], o[2]));
      }
    }
  }
}

function neededTiles(layout, lat0, lon0, ss) {
  const set = new Set(), s = {};
  let last = -1;
  const add = (z, X, Y) => {
    const n = 256 * Math.pow(2, z);
    X = ((X % n) + n) % n; Y = Math.max(0, Math.min(n - 1, Y));
    const k = key3(z, X >> 8, Y >> 8);
    if (k !== last) { set.add(k); last = k; }
  };
  forEachSample(layout, lat0, lon0, ss, 0, layout.H, (row, col, lat, lon, zf) => {
    if (lat === null) return;
    prep(lat, lon, zf, s);
    for (let off = 0; off < 2; off++) {
      const z = s.z0 + off, n = 256 * Math.pow(2, z);
      if ((off === 0 && s.t >= 1) || (off === 1 && s.t <= 0)) continue;
      const x0 = Math.floor(s.mx * n - 0.5), y0 = Math.floor(s.my * n - 0.5);
      add(z, x0, y0); add(z, x0 + 1, y0); add(z, x0, y0 + 1); add(z, x0 + 1, y0 + 1);
    }
  });
  return [...set];
}

async function render(layout, lat0, lon0, opts, store, onProgress) {
  const ss = opts.ss || 1, style = opts.style || "imagery";
  onProgress && onProgress("plan", 0, 1);
  const keys = neededTiles(layout, lat0, lon0, ss);
  if (opts.maxTiles && keys.length > opts.maxTiles) throw new Error(`needs ${keys.length} tiles — try a smaller size`);
  await store.ensure(style, keys, (d, n) => onProgress && onProgress("tiles", d, n));
  const W = layout.W, H = layout.H, out = new Uint8ClampedArray(W * H * 4);
  const acc = new Float32Array(3), s = {};
  let lastK = -1, lastT = null;
  const px = (z, X, Y, w, a) => {
    const n = 256 * Math.pow(2, z);
    X = ((X % n) + n) % n; Y = Math.max(0, Math.min(n - 1, Y));
    const k = key3(z, X >> 8, Y >> 8);
    if (k !== lastK) { lastK = k; lastT = store.mem.get(style + k) || store.blank; }
    const i = ((Y & 255) * 256 + (X & 255)) * 3;
    a[0] += w * lastT[i]; a[1] += w * lastT[i + 1]; a[2] += w * lastT[i + 2];
  };
  const inv = 1 / (ss * ss);
  let cr = 0, cg = 0, cb = 0, cnt = 0, prevRow = -1, prevCol = -1;
  const flush = () => {
    if (prevRow < 0) return;
    const i = (prevRow * W + prevCol) * 4;
    out[i] = cr * inv; out[i + 1] = cg * inv; out[i + 2] = cb * inv; out[i + 3] = 255;
    cr = cg = cb = 0; cnt = 0;
  };
  const CH = 32;
  for (let r0 = 0; r0 < H; r0 += CH) {
    forEachSample(layout, lat0, lon0, ss, r0, Math.min(H, r0 + CH), (row, col, lat, lon, zf) => {
      if (row !== prevRow || col !== prevCol) { flush(); prevRow = row; prevCol = col; }
      if (lat === null) { cr += 255; cg += 255; cb += 255; return; }
      prep(lat, lon, zf, s);
      acc[0] = acc[1] = acc[2] = 0;
      for (let off = 0; off < 2; off++) {
        const w = off === 0 ? 1 - s.t : s.t;
        if (w <= 0) continue;
        const z = s.z0 + off, n = 256 * Math.pow(2, z);
        const fx = s.mx * n - 0.5, fy = s.my * n - 0.5;
        const x0 = Math.floor(fx), y0 = Math.floor(fy), ax = fx - x0, ay = fy - y0;
        px(z, x0, y0, w * (1 - ax) * (1 - ay), acc);
        px(z, x0 + 1, y0, w * ax * (1 - ay), acc);
        px(z, x0, y0 + 1, w * (1 - ax) * ay, acc);
        px(z, x0 + 1, y0 + 1, w * ax * ay, acc);
      }
      cr += acc[0]; cg += acc[1]; cb += acc[2];
    });
    onProgress && onProgress("draw", Math.min(H, r0 + CH), H);
  }
  flush();
  store.trim(new Set(keys.map(k => style + k)));
  return { W, H, data: out, tiles: keys.length };
}

// ------------------------------------------------------------------ jobs
// job = {mode, a:[lat,lon], b?:[lat,lon], style, size, ss, ...}
async function runJob(job, store, onProgress) {
  const opts = { style: job.style, ss: job.ss, maxTiles: job.maxTiles || 4000 };
  const A = job.a;
  if (job.mode === "disk" || job.mode === "square") {
    const lay = new LogRadial(job.size, job.centerRes || 0.35, Math.PI * RE, job.mode === "square", job.p || 0.3);
    return { images: [await render(lay, A[0], A[1], opts, store, onProgress)], overlay: lay.overlay() };
  }
  if (job.mode === "strip") {
    const lay = new Strip(job.size, job.stripMin || 120, 19.5e6, job.heading || 0, job.wedgeAngle);
    return { images: [await render(lay, A[0], A[1], opts, store, onProgress)], overlay: lay.overlay() };
  }
  if (job.mode === "multi") {
    const images = [];
    for (let i = 0; i < job.places.length; i++) {
      const p = job.places[i];
      const wa = p.wedgeAngle || (2 * Math.PI);
      const lay = new Strip(p.width || 800, p.stripMin || 120, 19.5e6, p.heading || 0, wa);
      images.push(await render(lay, p.lat, p.lon, opts, store,
        (ph, d, t) => onProgress && onProgress(ph + ` (${i+1}/${job.places.length})`, d, t)));
    }
    return { images, overlay: { kind: "multi" } };
  }
  const B = job.b;
  const standoff = job.standoff || 46, dMin = job.dMin || 9;
  const thab = inverse(A[0], A[1], B[0], B[1])[1] * R2D;
  const thba = inverse(B[0], B[1], A[0], A[1])[1] * R2D;
  // put each pole on the far side of its house from the other, so both houses sit on the middle row
  const pA = offset(A[0], A[1], thab + 180, standoff);
  const pB = offset(B[0], B[1], thba + 180, standoff);
  if (job.mode === "bipolar") {
    const lay = new Bipolar(pA, pB, job.size, dMin, dMin);
    if (lay.W > 6000) throw new Error("those two places make a very long image — try a smaller size");
    const img = await render(lay, pA[0], pA[1], opts, store, onProgress);
    const pts = [lay.xyOfPoint(A[0], A[1]), lay.xyOfPoint(B[0], B[1])];
    const extra = (job.places || []).map(p => ({ name: p.name, xy: lay.xyOfPoint(p.lat, p.lon) }));
    return { images: [img], overlay: { kind: "bipolar", points: pts, places: extra } };
  }
  if (job.mode === "dumbbell") {
    const thA = inverse(pA[0], pA[1], A[0], A[1])[1] * R2D;
    const thB = inverse(pB[0], pB[1], B[0], B[1])[1] * R2D;
    const images = [];
    let n = 0;
    for (const [p, th] of [[pA, thA], [pB, thB]]) {
      const lay = new Strip(job.size, dMin, 19.6e6, th);
      const half = n++;
      images.push(await render(lay, p[0], p[1], opts, store,
        (ph, d, t) => onProgress && onProgress(ph + (half ? " (2/2)" : " (1/2)"), d, t)));
    }
    return { images, overlay: { kind: "dumbbell" } };
  }
  throw new Error("unknown mode " + job.mode);
}

// ------------------------------------------------------------------ worker glue
if (typeof self !== "undefined" && typeof self.postMessage === "function" && typeof window === "undefined") {
  const canvas = new OffscreenCanvas(256, 256);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const fetcher = async (url) => {
    const r = await fetch(url, { mode: "cors" });
    if (!r.ok) return null;
    const bmp = await createImageBitmap(await r.blob());
    ctx.clearRect(0, 0, 256, 256);
    ctx.drawImage(bmp, 0, 0, 256, 256);
    bmp.close && bmp.close();
    const d = ctx.getImageData(0, 0, 256, 256).data, a = new Uint8Array(TILE_BYTES);
    for (let i = 0, j = 0; i < d.length; i += 4, j += 3) { a[j] = d[i]; a[j + 1] = d[i + 1]; a[j + 2] = d[i + 2]; }
    return a;
  };
  const store = new TileStore(fetcher, 900);
  self.onmessage = async (ev) => {
    const { id, job } = ev.data;
    try {
      const res = await runJob(job, store, (phase, done, total) => self.postMessage({ id, progress: { phase, done, total } }));
      self.postMessage({ id, result: res }, res.images.map(im => im.data.buffer));
    } catch (e) {
      self.postMessage({ id, error: String(e && e.message || e) });
    }
  };
}

if (typeof module !== "undefined") {
  module.exports = { RE, STYLES, inverse, destination, offset, LogRadial, Strip, Bipolar, Flat, TileStore, neededTiles, render, runJob, prep, zoomAt };
}
