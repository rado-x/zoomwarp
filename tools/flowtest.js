// node tools/flowtest.js — sanity for the multi-pole Flow layout
const W = require("../docs/warp.js");
let fails = 0; const ok = (c, m) => { if (!c) { fails++; console.log("FAIL", m); } else console.log("ok  ", m); };
const SEA = { lat: 47.6205, lon: -122.3493 }, NYC = { lat: 40.6892, lon: -74.0445 }, SEL = { lat: 37.5512, lon: 126.9882 }, SLC = { lat: 40.7608, lon: -111.891 };
// N=2: same family as the bridge -> same width (up to cut-circle approximations) and the
// middle row is the great circle hub->other (constant bearing from the hub)
const f2 = new W.Flow([NYC, SEA], 300, 1, [9, 9]).build();
const b2 = new W.Bipolar([SEA.lat, SEA.lon], [NYC.lat, NYC.lon], 300, 9, 9);
ok(Math.abs(f2.W - b2.W) <= 2, `N=2 width flow ${f2.W} vs bridge ${b2.W}`);
const th = W.inverse(NYC.lat, NYC.lon, SEA.lat, SEA.lon)[1];
const w0i = Math.atan2(-f2.zi[1], -f2.zr[1]);
let thr = w0i - th; thr = ((thr + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
const mid = (thr + Math.PI) * f2.k, o = [];
let worst = 0;
for (let x = 5; x < f2.W - 5; x += 7) { f2.map(x + 0.5, mid, o); if (o[3]) worst = Math.max(worst, Math.abs(Math.atan2(Math.sin(o[1] - th), Math.cos(o[1] - th)))); }
ok(worst < 0.02, `N=2 middle row is the great circle (max bearing err ${worst.toFixed(4)} rad)`);
// pixel-for-pixel vs closed-form bridge (centered differently -> w differs by a constant; compare c of matched rows via nearest pole distance)
// N=3: Y — arms of height H/2 each, every row ends at SEA or SLC, hub = Seoul
const t0 = Date.now();
const f3 = new W.Flow([SEL, SEA, SLC], 600, 1, [9, 9, 9]).build();
const dt = Date.now() - t0;
const counts = {}; for (const d of f3.dest) counts[d] = (counts[d] || 0) + 1;
ok(Math.abs(counts[1] - 300) < 8 && Math.abs(counts[2] - 300) < 8, `N=3 arm heights ${JSON.stringify(counts)} (expect 300/300)`);
let changes = 0; for (let r = 0; r < f3.dest.length; r++) if (f3.dest[r] !== f3.dest[(r + 1) % f3.dest.length]) changes++;
ok(changes === 2, `N=3 two seams (got ${changes})`);
console.log(`N=3 ${f3.W}x${f3.H} built in ${dt} ms`);
// resolution sanity: near each arm end, res small; at the hub end, small
let valid = 0; for (const v of f3.Va) valid += v; console.log("valid frac", (valid / f3.Va.length).toFixed(3));
const f5 = new W.Flow([SEL, SEA, SLC, NYC, { lat: 51.5, lon: -0.12 }], 600, 1, [9, 9, 9, 9, 9]).build();
const c5 = {}; for (const d of f5.dest) c5[d] = (c5[d] || 0) + 1;
ok(Object.keys(c5).length === 4, `N=5 four arms ${JSON.stringify(c5)} ${f5.W}x${f5.H}`);
// two places, any turn: both houses must sit on the middle row (same pole placement as runPair)
{
  const R2D = 180 / Math.PI, A = [47.677635, -121.999355], Bh = [38.897639, -77.036552];
  const thab = W.inverse(...A, ...Bh)[1] * R2D, thba = W.inverse(...Bh, ...A)[1] * R2D;
  let worst = 0;
  for (let t = 0; t < 360; t += 15) {
    const pA = W.offset(A[0], A[1], thab + 180 + t, 46), pB = W.offset(Bh[0], Bh[1], thba + 180 - t, 46);
    const b = new W.Bipolar(pA, pB, 500, 9, 9), ys = t / 360 * b.H;
    for (const p of [A, Bh]) { const y = b.xyOfPoint(...p)[1]; worst = Math.max(worst, Math.abs(((y - ys) % b.H + b.H) % b.H - b.H / 2)); }
  }
  ok(worst < 1, `pair: houses on the middle row at every turn (worst ${worst.toFixed(2)} px)`);
  const src = require("fs").readFileSync(__dirname + "/../docs/warp.js", "utf8");
  ok(/thab \+ 180 \+ t/.test(src) && /thba \+ 180 - t/.test(src), "runPair uses the tested pole placement");
}
process.exit(fails ? 1 : 0);
