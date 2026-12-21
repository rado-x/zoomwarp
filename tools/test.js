// node tools/test.js — geometry parity vs python + tile budgets
const W = require("../docs/warp.js");
const { execFileSync } = require("child_process");
const py = (code) => JSON.parse(execFileSync("python3",["-c", code], { cwd: __dirname + "/../python" }).toString());
let fails = 0; const ok = (c, m) => { if (!c) { fails++; console.log("FAIL", m); } };
// parity: LogRadial / Strip / Bipolar map at a few pixels
const pts = [[10.5, 20.5], [400.5, 300.5], [799.5, 1.5], [123.5, 777.5]];
const ref = py(`
import json, numpy as np, zoomwarp as z, twopoint as t
X=np.array([p[0] for p in ${JSON.stringify(pts)}]);Y=np.array([p[1] for p in ${JSON.stringify(pts)}])
L=z.LogRadial(800,0.35,np.pi*z.RE,square=False,law="pow",p=0.3); S=z.Strip(800,120,19.5e6,heading=30)
B=t.Bipolar((47.6205,-122.3493),(40.6892,-74.0445),900,9,9)
out={}
for n,l in (("disk",L),("strip",S),("bip",B)):
  c,b,r,v=l.map(X,Y); out[n]=[list(map(float,c)),list(map(float,b)),list(map(float,r))]
out["bipW"]=B.W; out["bipxy"]=list(B.xy_of_point(45,-118))
print(json.dumps(out))`);
const lays = { disk: new W.LogRadial(800, 0.35, Math.PI * W.RE, false, 0.3), strip: new W.Strip(800, 120, 19.5e6, 30),
  bip: new W.Bipolar([47.6205, -122.3493], [40.6892, -74.0445], 900, 9, 9) };
for (const n in lays) pts.forEach(([x, y], i) => { const o = []; lays[n].map(x, y, o);
  for (let j = 0; j < 3; j++) { const a = o[j], b = ref[n][j][i]; ok(Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b)) || Math.abs(((a-b)+Math.PI)%(2*Math.PI)-Math.PI)<1e-9, `${n} px${i} f${j}: ${a} vs ${b}`); } });
ok(lays.bip.W === ref.bipW, `bipW ${lays.bip.W} vs ${ref.bipW}`);
const xy = lays.bip.xyOfPoint(45, -118); ok(Math.abs(xy[0]-ref.bipxy[0])<1e-6 && Math.abs(xy[1]-ref.bipxy[1])<1e-6, "xyOfPoint");
// tile budgets for the site's presets
const A = [47.6205, -122.3493], B = [40.6892, -74.0445];
for (const [name, lay, c] of [["disk 1600", new W.LogRadial(1600, .35, Math.PI*W.RE, false, .3), A], ["square 1600", new W.LogRadial(1600,.35,Math.PI*W.RE,true,.3), A],
  ["strip 1200", new W.Strip(1200, 120, 19.5e6, 0), A], ["bipolar 900", new W.Bipolar(A, B, 900, 9, 9), A]]) {
  const t0 = Date.now(); const n = W.neededTiles(lay, c[0], c[1], 1).length;
  console.log(`${name}: ${lay.W}x${lay.H}  tiles=${n}  plan ${Date.now()-t0}ms`);
}
console.log(fails ? `${fails} FAIL` : "all parity checks pass"); process.exit(fails ? 1 : 0);
