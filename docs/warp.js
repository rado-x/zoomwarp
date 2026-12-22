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

class Flow {
  /* N places, one conformal picture. Stereographic plane centered on the "hub"
   * pole S, then the multi-pole potential
   *        w(z) = -log(z - z_S) + sum_i q_i log(z - z_i),   q_i = 1/(N-1)
   * (N = 2 is exactly the bridge, log(z/(b-z)) up to sign). Re w runs from the hub
   * (+inf, right edge) to every other place (-inf, left); Im w is the angle around
   * the hub, so the full height is 2*pi*k there and each other place gets an arm of
   * height 2*pi*k*q_i. The arms split at the potential's critical points, i.e.
   * exactly where the distances say they should — no hand-placed junctions.
   *
   * Each row is one flow line of grad Re w (constant Im w): start it next to the hub
   * at the row's angle and integrate dz/ds = 1/w'(z) leftward, one column per
   * pixel. The flow crosses the hub's antipode (z = inf) freely by switching to the
   * chart zeta = 1/z. A row stops (transparent beyond) when it reaches the
   * standoff circle of the place it flows into. */
  constructor(poles, height, ss, eps) {
    // poles: [{lat, lon}] with poles[0] = hub; eps[i] = cut radius (m) around pole i
    this.H = height; this.k = height / (2 * Math.PI); this.ss = ss;
    const N = poles.length, c0 = poles[0];
    this.center = [c0.lat, c0.lon];
    const zr = [0], zi = [0], q = [-1];
    for (let i = 1; i < N; i++) {
      const [c, th] = inverse(c0.lat, c0.lon, poles[i].lat, poles[i].lon);
      const t = Math.tan(c / 2); zr.push(t * Math.cos(th)); zi.push(t * Math.sin(th)); q.push(1 / (N - 1));
    }
    this.zr = zr; this.zi = zi; this.q = q; this.N = N;
    // cut radii in plane units: |dz| = (1+|z|^2)/2 * dsigma
    this.ez = eps.map((e, i) => (e / RE) * (1 + zr[i] * zr[i] + zi[i] * zi[i]) / 2);
    // Re w at each cut circle
    const rew = (i) => {
      let v = q[i] * Math.log(this.ez[i]);
      for (let j = 0; j < N; j++) if (j !== i) v += q[j] * Math.log(Math.hypot(zr[i] - zr[j], zi[i] - zi[j]));
      return v;
    };
    this.sR = rew(0);
    this.sEnd = [Infinity]; for (let i = 1; i < N; i++) this.sEnd.push(rew(i));
    this.sL = Math.min(...this.sEnd.slice(1));
    this.W = Math.round(this.k * (this.sR - this.sL));
  }
  // w'(z) in the z chart (ch=0) or zeta chart (ch=1); returns dz/ds = 1/w' (or dzeta/ds)
  _vel(ch, xr, xi, o) {
    let ar = 0, ai = 0;
    const { zr, zi, q, N } = this;
    if (ch === 0) {
      for (let j = 0; j < N; j++) {
        const dr = xr - zr[j], di = xi - zi[j], d = dr * dr + di * di;
        ar += q[j] * dr / d; ai -= q[j] * di / d;          // q / (z - zj)
      }
      const d = ar * ar + ai * ai; o[0] = ar / d; o[1] = -ai / d; // 1 / w'
    } else {
      // dzeta/ds = -zeta / sum q_j/(1 - z_j zeta)
      for (let j = 0; j < N; j++) {
        const dr = 1 - (zr[j] * xr - zi[j] * xi), di = -(zr[j] * xi + zi[j] * xr), d = dr * dr + di * di;
        ar += q[j] * dr / d; ai -= q[j] * di / d;
      }
      const d = ar * ar + ai * ai, ir = ar / d, ii = -ai / d;
      o[0] = -(xr * ir - xi * ii); o[1] = -(xr * ii + xi * ir);
    }
  }
  build() {
    const ss = this.ss, Ws = this.W * ss, Hs = this.H * ss, ks = this.k * ss;
    const C = new Float64Array(Ws * Hs), B = new Float64Array(Ws * Hs), R = new Float32Array(Ws * Hs);
    const V = new Uint8Array(Ws * Hs), dest = new Int8Array(Hs);
    const { zr, zi, N, ez } = this;
    // pole positions in the zeta chart
    const pr = [], pi_ = [];
    for (let j = 0; j < N; j++) { const d = zr[j] * zr[j] + zi[j] * zi[j]; pr.push(d ? zr[j] / d : Infinity); pi_.push(d ? -zi[j] / d : 0); }
    // W0 = sum_{j>0} q_j log(-z_j): z ~ exp(W0 - w) next to the hub
    let w0r = 0, w0i = 0;
    for (let j = 1; j < N; j++) { w0r += this.q[j] * Math.log(Math.hypot(zr[j], zi[j])); w0i += this.q[j] * Math.atan2(-zi[j], -zr[j]); }
    const v1 = [0, 0], v2 = [0, 0], v3 = [0, 0], v4 = [0, 0];
    const ds = -1 / ks;
    for (let row = 0; row < Hs; row++) {
      const th = (row + 0.5) / ks - Math.PI;
      // start a hair right of the right edge so the first sample center is half a column in
      const s0 = this.sR, mag = Math.exp(w0r - s0), ang = w0i - th;
      let ch = 0, xr = mag * Math.cos(ang), xi = mag * Math.sin(ang);
      let s = s0, ended = false;
      for (let col = Ws - 1; col >= 0; col--) {
        const target = this.sL + (col + 0.5) / ks;
        const idx = row * Ws + col;
        if (ended) continue;
        // integrate from s to target in RK4 substeps sized to the nearest pole
        let rem = target - s;
        while (rem < -1e-12) {
          this._vel(ch, xr, xi, v1);
          let rho = Infinity;
          for (let j = 0; j < N; j++) {
            const px = ch === 0 ? zr[j] : pr[j], py = ch === 0 ? zi[j] : pi_[j];
            if (px !== Infinity) rho = Math.min(rho, Math.hypot(xr - px, xi - py));
          }
          const sp = Math.hypot(v1[0], v1[1]);
          let h = Math.max(rem, -0.15 * rho / Math.max(sp, 1e-30), ds);
          h = Math.max(h, rem);
          if (Math.abs(h) < 1e-6 * Math.abs(ds)) h = Math.max(rem, ds * 1e-3);
          this._vel(ch, xr + 0.5 * h * v1[0], xi + 0.5 * h * v1[1], v2);
          this._vel(ch, xr + 0.5 * h * v2[0], xi + 0.5 * h * v2[1], v3);
          this._vel(ch, xr + h * v3[0], xi + h * v3[1], v4);
          xr += h / 6 * (v1[0] + 2 * v2[0] + 2 * v3[0] + v4[0]);
          xi += h / 6 * (v1[1] + 2 * v2[1] + 2 * v3[1] + v4[1]);
          rem -= h; s += h;
          // chart switch across the hub's antipode
          const m2 = xr * xr + xi * xi;
          if (m2 > 4) { xr = xr / m2; xi = -xi / m2; ch ^= 1; }
        }
        // which pole are we nearest, in true plane units?
        let zx = xr, zy = xi;
        if (ch === 1) { const m2 = xr * xr + xi * xi; zx = xr / m2; zy = -xi / m2; }
        for (let j = 1; j < N; j++) {
          if (Math.hypot(zx - zr[j], zy - zi[j]) < ez[j]) { ended = true; dest[row] = j; break; }
        }
        if (ended) continue;
        this._vel(ch, xr, xi, v1);
        const sp = Math.hypot(v1[0], v1[1]), m2 = xr * xr + xi * xi;
        if (ch === 0) { C[idx] = 2 * Math.atan(Math.sqrt(m2)); B[idx] = Math.atan2(xi, xr); }
        else { C[idx] = Math.PI - 2 * Math.atan(Math.sqrt(m2)); B[idx] = Math.atan2(-xi, xr); }
        R[idx] = 2 * RE * sp / (1 + m2) / ks * ss; V[idx] = 1;
      }
      if (!ended) {
        // never reached a cut (hub-adjacent rows that end off-image): nearest pole at the left edge
        let best = 1, bd = Infinity;
        let zx = xr, zy = xi; if (ch === 1) { const m2 = xr * xr + xi * xi; zx = xr / m2; zy = -xi / m2; }
        for (let j = 1; j < N; j++) { const d = Math.hypot(zx - zr[j], zy - zi[j]) / ez[j]; if (d < bd) { bd = d; best = j; } }
        dest[row] = best;
      }
    }
    // Seams: where neighbouring rows flow into different places. Junction = the column
    // where the rows either side of a seam stop showing neighbouring ground (the arms split).
    const ang = (i, j) => {
      const c1 = C[i], b1 = B[i], c2 = C[j], b2 = B[j];
      const x1 = Math.sin(c1) * Math.cos(b1), y1 = Math.sin(c1) * Math.sin(b1), z1 = Math.cos(c1);
      const x2 = Math.sin(c2) * Math.cos(b2), y2 = Math.sin(c2) * Math.sin(b2), z2 = Math.cos(c2);
      return Math.hypot(x1 - x2, y1 - y2, z1 - z2);
    };
    const seams = [];
    for (let r = 0; r < Hs; r++) {
      const r0 = (r - 1 + Hs) % Hs;
      if (dest[r] === dest[r0]) continue;
      let xj = Ws - 1;
      for (let col = Ws - 1; col >= 0; col--) {
        const i = r * Ws + col, j = r0 * Ws + col;
        if (!V[i] || !V[j]) { xj = col; break; }
        const step = 2 * Math.max(R[i], R[j]) / RE / ss;
        if (ang(i, j) > 40 * step) { xj = col; break; }
      }
      seams.push({ row: r, xj: (xj + 0.5) / ss, above: dest[r0], below: dest[r] });
    }
    this.Ca = C; this.Ba = B; this.Ra = R; this.Va = V; this.dest = dest; this.Ws = Ws; this.Hs = Hs;
    this.seams = seams; this.Wn = this.W; this.Hn = this.H;
    return this;
  }
  /* Lay the arms out: roll the rows so one seam sits on the top/bottom edge, then bend
   * the arms apart past each junction (gap grows as t^2, so every edge is a smooth curve
   * that leaves its junction tangentially), and squeeze the middle if the picture would
   * be wider than MAX_ASPECT. Bending moves whole rows up/down, never drops pixels. */
  finalize(houses, rot, bendFrac) {
    const Hn = this.Hn, ss = this.ss, seams = this.seams;
    let wrap = seams[0], bestLat = -Infinity;
    for (const sm of seams) {
      const top = rot === 0 ? sm.below : sm.above;
      if (houses[top].lat > bestLat) { bestLat = houses[top].lat; wrap = sm; }
    }
    this.shift = wrap ? wrap.row / ss : 0;
    const roll = (r) => (((r / ss - this.shift) % Hn) + Hn) % Hn;
    this.inner = seams.filter(sm => sm !== wrap).map(sm => ({ y: roll(sm.row), xj: Math.max(1, sm.xj) })).sort((p, q) => p.y - q.y);
    this.gmax = (bendFrac == null ? 0.35 : bendFrac) * Hn / (this.N - 1);
    this.E = this.gmax * this.inner.length;
    this.H = Math.round(Hn + this.E);
    this.xmap = makeXMap(this.Wn, MAX_ASPECT * this.H, this.H);
    this.W = this.xmap ? this.xmap.W : this.Wn;
    return this;
  }
  map(X, Y, o) {
    let nX = X, g = 1;
    if (this.xmap) { nX = this.xmap.n(X); g = this.xmap.g(X); }
    let nY = Y;
    if (this.inner) {
      const bends = this.inner.map(sm => { const t = Math.min(1, Math.max(0, (sm.xj - nX) / sm.xj)); return this.gmax * t * t; });
      let off = this.E / 2 - bends.reduce((a, b) => a + b, 0) / 2, lo = 0, found = false;
      for (let b = 0; b <= this.inner.length; b++) {
        const hi = b < this.inner.length ? this.inner[b].y : this.Hn;
        if (Y >= lo + off && Y < hi + off) { nY = ((Y - off + this.shift) % this.Hn + this.Hn) % this.Hn; found = true; break; }
        if (b < this.inner.length) { off += bends[b]; lo = hi; }
      }
      if (!found) { o[3] = false; return; }
    }
    const ix = Math.min(this.Ws - 1, Math.max(0, Math.floor(nX * this.ss))), iy = Math.min(this.Hs - 1, Math.floor(nY * this.ss));
    const i = iy * this.Ws + ix;
    o[0] = this.Ca[i]; o[1] = this.Ba[i]; o[2] = this.Ra[i] * Math.sqrt(g); o[3] = this.Va[i] === 1;
  }
}

/* Horizontal squeeze for pictures that would be wider than MAX_ASPECT: output column x
 * reads native column n(x), n' = g(x) = 1 in the end zones (house scale stays exactly
 * conformal) rising smoothly to G mid-picture (continental scale, where a squeeze is
 * least noticeable). */
function makeXMap(Wn, Wmax, H) {
  if (Wn <= Wmax) return null;
  const W = Math.round(Wmax), e = Math.min(0.2, 0.5 * H / W);
  const b = (u) => { const d = Math.min(u, 1 - u), t = Math.min(1, Math.max(0, (d - e) / (0.5 - e))); return t * t * (3 - 2 * t); };
  const M = W * 8;
  let I = 0; for (let i = 0; i < M; i++) I += b((i + 0.5) / M) / M;
  const G = 1 + (Wn / W - 1) / I;
  const tab = new Float64Array(M + 1), gt = new Float64Array(M + 1);
  for (let i = 0; i <= M; i++) gt[i] = 1 + (G - 1) * b(i / M);
  for (let i = 1; i <= M; i++) tab[i] = tab[i - 1] + (gt[i - 1] + gt[i]) / 2 * (W / M);
  const sc = Wn / tab[M]; for (let i = 0; i <= M; i++) tab[i] *= sc;
  const at = (arr, X) => { const f = Math.min(M, Math.max(0, X / W * M)), i = Math.min(M - 1, Math.floor(f)); return arr[i] + (arr[i + 1] - arr[i]) * (f - i); };
  return { W, G, n: (X) => at(tab, X), g: (X) => at(gt, X) * sc };
}

class Warped {
  // a closed-form layout (the bridge) squeezed to MAX_ASPECT and/or rolled half a turn
  constructor(base, yshift) {
    this.base = base; this.H = base.H; this.yshift = yshift || 0;
    this.xmap = makeXMap(base.W, MAX_ASPECT * base.H, base.H);
    this.W = this.xmap ? this.xmap.W : base.W;
  }
  map(X, Y, o) {
    const nX = this.xmap ? this.xmap.n(X) : X, g = this.xmap ? this.xmap.g(X) : 1;
    this.base.map(nX, (Y + this.yshift) % this.H, o);
    o[2] *= Math.sqrt(g);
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
  // fetch one tile; null = the server has no imagery there (404 or its grey placeholder)
  async _get(style, k) {
    const y = k % 1048576, x = Math.floor(k / 1048576) % 1048576, z = Math.floor(k / 1099511627776);
    const url = STYLES[style].replace("{z}", z).replace("{x}", x).replace("{y}", y);
    for (let tries = 0; tries < 3; tries++) {
      try { return await this.fetcher(url); } catch (e) { /* network hiccup: retry */ }
    }
    return null;
  }
  // a missing tile is rebuilt from the nearest ancestor that has imagery, upsampled
  async _fallback(style, k) {
    const y = k % 1048576, x = Math.floor(k / 1048576) % 1048576, z = Math.floor(k / 1099511627776);
    for (let d = 1; d <= Math.min(z, 10); d++) {
      const ak = key3(z - d, x >> d, y >> d);
      let a = this.anc.get(style + ak);
      if (a === undefined) { a = await this._get(style, ak); this.anc.set(style + ak, a); }
      if (!a) continue;
      const span = 256 / (1 << d), ox = (x & ((1 << d) - 1)) * span, oy = (y & ((1 << d) - 1)) * span;
      const out = new Uint8Array(TILE_BYTES);
      for (let py = 0; py < 256; py++) {
        const fy = Math.min(255, Math.max(0, oy + (py + 0.5) * span / 256 - 0.5)), y0 = Math.floor(fy), y1 = Math.min(255, y0 + 1), ty = fy - y0;
        for (let px = 0; px < 256; px++) {
          const fx = Math.min(255, Math.max(0, ox + (px + 0.5) * span / 256 - 0.5)), x0 = Math.floor(fx), x1 = Math.min(255, x0 + 1), tx = fx - x0;
          for (let c = 0; c < 3; c++) {
            const v = (a[(y0 * 256 + x0) * 3 + c] * (1 - tx) + a[(y0 * 256 + x1) * 3 + c] * tx) * (1 - ty)
              + (a[(y1 * 256 + x0) * 3 + c] * (1 - tx) + a[(y1 * 256 + x1) * 3 + c] * tx) * ty;
            out[(py * 256 + px) * 3 + c] = v;
          }
        }
      }
      return out;
    }
    return this.blank;
  }
  async ensure(style, keys, onProgress) {
    const todo = keys.filter(k => !this.mem.has(style + k));
    let done = 0, i = 0;
    this.anc = this.anc || new Map();
    const worker = async () => {
      while (i < todo.length) {
        const k = todo[i++];
        const a = (await this._get(style, k)) || (await this._fallback(style, k));
        this.mem.set(style + k, a);
        done++;
        if (onProgress && (done % 8 === 0 || done === todo.length)) onProgress(done, todo.length);
      }
    };
    await Promise.all(Array.from({ length: 12 }, worker));
    if (this.anc.size > 400) this.anc.clear();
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
    if (cnt === 0) { out[i] = out[i + 1] = out[i + 2] = 255; out[i + 3] = 0; }
    else { const q = 1 / cnt; out[i] = cr * q; out[i + 1] = cg * q; out[i + 2] = cb * q; out[i + 3] = 255 * cnt * inv; }
    cr = cg = cb = 0; cnt = 0;
  };
  const CH = 32;
  for (let r0 = 0; r0 < H; r0 += CH) {
    forEachSample(layout, lat0, lon0, ss, r0, Math.min(H, r0 + CH), (row, col, lat, lon, zf) => {
      if (row !== prevRow || col !== prevCol) { flush(); prevRow = row; prevCol = col; }
      if (lat === null) return;
      cnt++;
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


// ------------------------------------------------------------------ N places
// No aspect cap (Nathaniel 2026-12-21): squeezing to fit broke conformality. makeXMap stays
// for reference but never fires; pictures are as long as the geometry says.
const MAX_ASPECT = Infinity;
const HOUSE_CUT = 9, HOUSE_STANDOFF = 46; // m: cut circle around each pole, house this far in from it
function tooClose(pl) {
  for (let i = 0; i < pl.length; i++) for (let j = i + 1; j < pl.length; j++)
    if (inverse(pl[i].lat, pl[i].lon, pl[j].lat, pl[j].lon)[0] * RE < 300) throw new Error(`${pl[i].label || "Two places"} and ${pl[j].label || "another"} are too close together (under 300 m)`);
}

async function runPair(job, opts, store, onProgress) {
  let [P, Q] = job.places;
  tooClose(job.places);
  // flat strip, horizontal when the pair is more west-east, vertical when more north-south
  // (compare the north-south and east-west separations, east-west measured at the mean latitude)
  const dLon = ((Q.lon - P.lon + 540) % 360) - 180, dLat = Q.lat - P.lat;
  const vertical = Math.abs(dLat) > Math.abs(dLon * Math.cos((P.lat + Q.lat) / 2 * D2R));
  // left end = west place (horizontal) / north place (vertical, then rotated 90 deg clockwise)
  if (vertical ? Q.lat > P.lat : dLon < 0) [P, Q] = [Q, P];
  const A = [P.lat, P.lon], B = [Q.lat, Q.lon];
  const thab = inverse(A[0], A[1], B[0], B[1])[1] * R2D, thba = inverse(B[0], B[1], A[0], A[1])[1] * R2D;
  // Each pole sits a standoff from its house so the house shows up whole, on the middle
  // row, a little in from the end. Short way: poles on the far side of each house (house
  // lies on the short great circle). Long way: poles on the near side, so each house lies
  // on the long great circle, which is the row half a turn away; roll it to the middle.
  // Every row of the bridge is a circular arc from A to B (row 0 = the short great circle,
  // half a turn = the long one), and the whole Earth is in every view. "turn" picks the arc
  // down the middle: roll the rows by it, and swing each pole round its house by the same
  // angle (opposite senses at the two ends; tools/flowtest.js checks both houses land mid-row) so both houses sit on that middle arc.
  const t = (job.turn != null ? job.turn : (job.route === "long" ? 180 : 0));
  const pA = offset(A[0], A[1], thab + 180 + t, HOUSE_STANDOFF);
  const pB = offset(B[0], B[1], thba + 180 - t, HOUSE_STANDOFF);
  const base = new Bipolar(pA, pB, job.size, HOUSE_CUT, HOUSE_CUT);
  const lay = new Warped(base, ((t / 360) % 1 + 1) % 1 * base.H);
  const img = await render(lay, pA[0], pA[1], opts, store, onProgress);
  return { images: [img], rot: vertical ? 90 : 0, kind: "pair", turn: t, squeeze: lay.xmap ? lay.xmap.G : 1 };
}

async function runFlow(job, opts, store, onProgress) {
  const pl = job.places, N = pl.length;
  tooClose(pl);
  // hub = the outlier (largest total distance to the rest); it owns the full-height end
  const dist = (a, b) => inverse(a.lat, a.lon, b.lat, b.lon)[0];
  let hub = 0, best = -Infinity;
  pl.forEach((p, i) => { const t = pl.reduce((acc, r, j) => acc + (i === j ? 0 : Math.log(dist(p, r))), 0); if (t > best) { best = t; hub = i; } });
  const order = [hub, ...pl.map((_, i) => i).filter(i => i !== hub)];
  const houses = order.map(i => pl[i]);
  // each pole sits a standoff behind its house, away from its nearest neighbour
  const away = houses.map((h, i) => {
    let nb = -1, nd = Infinity;
    houses.forEach((r, j) => { if (j !== i) { const d = dist(h, r); if (d < nd) { nd = d; nb = j; } } });
    return inverse(h.lat, h.lon, houses[nb].lat, houses[nb].lon)[1] * R2D + 180;
  });
  onProgress && onProgress("plan", 0, 1);
  // Cuts scale with each pole's charge (an arm of charge q is 1/q coarser at the same
  // distance), so every house shows at the same pixel scale. Then flush the arm ends: an arm
  // that would stop short gets a tighter cut (up to 6x), and if that is not enough the
  // longest arms give a little back. The house stays the same number of pixels in from its end.
  const q = houses.map((_, i) => i === 0 ? 1 : 1 / (N - 1));
  const base = q.map(qi => HOUSE_CUT * qi);
  let cut = base.slice(), lay = null;
  const make = () => {
    const poles = houses.map((h, i) => { const o = offset(h.lat, h.lon, away[i], cut[i] * HOUSE_STANDOFF / HOUSE_CUT); return { lat: o[0], lon: o[1] }; });
    return new Flow(poles, job.size, opts.ss || 1, cut);
  };
  for (let it = 0; it < 3; it++) {
    lay = make();
    // sEnd at the base cut, then pick the common end
    const sb = lay.sEnd.map((se, i) => i === 0 ? se : se + q[i] * Math.log(base[i] / cut[i]));
    let target = Math.min(...sb.slice(1));
    for (let i = 1; i < N; i++) target = Math.max(target, sb[i] + q[i] * Math.log(1 / 6));
    for (let i = 1; i < N; i++) cut[i] = base[i] * Math.exp((target - sb[i]) / q[i]);
  }
  lay = make().build();
  // hub natively on the right; turn the picture over if the others lie east of it
  let sx = 0;
  for (let i = 1; i < N; i++) sx += Math.sin(inverse(houses[0].lat, houses[0].lon, houses[i].lat, houses[i].lon)[1]);
  const rot = sx > 0 ? 180 : 0;
  lay.finalize(houses, rot, job.bend);
  const img = await render(lay, lay.center[0], lay.center[1], opts, store, onProgress);
  return { images: [img], rot, kind: "flow", squeeze: lay.xmap ? lay.xmap.G : 1 };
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
  if (job.mode === "pair") return runPair(job, opts, store, onProgress);
  if (job.mode === "flow") return runFlow(job, opts, store, onProgress);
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
    let grey = 0;
    for (let i = 0, j = 0; i < d.length; i += 4, j += 3) {
      a[j] = d[i]; a[j + 1] = d[i + 1]; a[j + 2] = d[i + 2];
      if (Math.abs(d[i] - 204) + Math.abs(d[i + 1] - 204) + Math.abs(d[i + 2] - 204) < 12) grey++;
    }
    // Esri answers "no imagery here" with a flat grey (204) tile + a line of text
    if (grey > 0.9 * 65536) return null;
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
  module.exports = { RE, STYLES, inverse, destination, offset, LogRadial, Strip, Bipolar, Flat, Flow, makeXMap, Warped, TileStore, neededTiles, render, runJob, prep, zoomAt };
}
