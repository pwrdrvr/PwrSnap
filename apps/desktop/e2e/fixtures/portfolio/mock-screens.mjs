// Invented app screens for the portfolio capture job. Every word, number and
// name here is fiction (a made-up cereal storefront). Rendered to PNG / video
// frames by build-fixtures.mjs with headless Chrome; nothing is read from the
// machine that runs it.

const BASE_CSS = `
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:100%;height:100%;overflow:hidden}
body{font-family:-apple-system,"SF Pro Text","Helvetica Neue",Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;font-size:14px}
.mono{font-family:"SF Mono",Menlo,Monaco,monospace}
.cursor{position:absolute;width:22px;height:30px;z-index:50;filter:drop-shadow(0 2px 3px rgba(0,0,0,.45))}
`;

function page(body, css, cursor) {
  const cur = cursor
    ? `<svg class="cursor" style="left:${cursor.x}px;top:${cursor.y}px" viewBox="0 0 22 30"><path d="M2 2 L2 24 L8 18.5 L12 27.5 L15.6 26 L11.7 17.2 L19.5 17.2 Z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>`
    : "";
  return `<!doctype html><html><head><meta charset="utf-8"><style>${BASE_CSS}${css}</style></head><body>${body}${cur}</body></html>`;
}

// ---------------------------------------------------------------- dashboard
const DASH_CSS = `
body{background:#0e1014;color:#e8eaf0}
.top{height:54px;display:flex;align-items:center;gap:18px;padding:0 28px;border-bottom:1px solid #20242d;background:#12151b}
.logo{width:26px;height:26px;border-radius:7px;background:linear-gradient(135deg,#ffb347,#ff7a1a)}
.brand{font-weight:700;font-size:16px}
.nav{display:flex;gap:22px;margin-left:26px;color:#8a92a3;font-size:13.5px}
.nav b{color:#e8eaf0;font-weight:600;border-bottom:2px solid #ff8a1f;padding-bottom:16px;margin-bottom:-18px}
.pill{margin-left:auto;border:1px solid #2a2f3a;border-radius:999px;padding:6px 14px;color:#aab1c0;font-size:12.5px}
.wrap{padding:26px 28px}
h1{font-size:25px;font-weight:700;letter-spacing:-.01em}
h1 span{color:#8a92a3;font-weight:500}
.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:16px;margin-top:20px}
.kpi{background:#151920;border:1px solid #232834;border-radius:12px;padding:16px 18px;transition:none}
.kpi.hot{border-color:#ff8a1f;box-shadow:0 0 0 3px rgba(255,138,31,.18)}
.kpi .l{font-size:11.5px;letter-spacing:.09em;color:#8a92a3;text-transform:uppercase;font-weight:600}
.kpi .v{font-size:34px;font-weight:700;margin-top:8px;letter-spacing:-.02em}
.kpi .d{font-size:13px;margin-top:6px}
.up{color:#3ecf8e}.down{color:#ff5d5d}
.row{display:grid;grid-template-columns:1fr 290px;gap:16px;margin-top:16px}
.card{background:#151920;border:1px solid #232834;border-radius:12px;padding:16px 18px}
.card .l{font-size:11.5px;letter-spacing:.09em;color:#8a92a3;text-transform:uppercase;font-weight:600}
.legend{display:flex;gap:18px;font-size:12.5px;color:#aab1c0;margin-top:10px}
.legend i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px}
.regions{list-style:none;margin-top:12px}
.regions li{display:flex;justify-content:space-between;padding:9px 10px;border-radius:8px;font-size:15px;margin:0 -10px}
.regions li span{color:#8a92a3;font-variant-numeric:tabular-nums}
.regions li.hot{background:rgba(255,138,31,.14);outline:1px solid rgba(255,138,31,.5)}
.foot{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;margin-top:16px}
.bar{height:8px;border-radius:99px;background:#232834;margin-top:12px;overflow:hidden}
.bar b{display:block;height:100%;border-radius:99px}
.small{font-size:13px;color:#aab1c0;margin-top:8px}
`;

function linePath(points, w, h, progress) {
  const max = 100;
  const n = points.length;
  const upto = Math.max(1, Math.round((n - 1) * progress));
  let d = "";
  for (let i = 0; i <= upto; i += 1) {
    const x = (i / (n - 1)) * w;
    const y = h - (points[i] / max) * h;
    d += `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)} `;
  }
  return d;
}

export function dashboard({ chart = 1, hotKpi = -1, hotRegion = -1, cursor = null, w = 1600, h = 1000 } = {}) {
  const cw = w - 56 - 290 - 16 - 38;
  const ch = Math.round(h * 0.33);
  const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const series = [
    { c: "#ff8a1f", p: [38, 52, 47, 74, 79, 94, 98], n: "Honey Loops" },
    { c: "#5aa2ff", p: [28, 35, 42, 40, 55, 57, 68], n: "Cocoa Crunch" },
    { c: "#3ecf8e", p: [14, 17, 24, 28, 27, 34, 36], n: "Oat Clusters" }
  ];
  const kpis = [
    ["Orders", "18,402", "up", "▲ 6.1% vs last week"],
    ["Conversion", "3.42%", "up", "▲ 0.3 pts"],
    ["Avg. basket", "$21.80", "down", "▼ 1.4%"],
    ["Returns", "0.8%", "up", "▼ 0.1 pts"]
  ];
  const regions = [
    ["Pacific Northwest", "4,210"],
    ["Great Lakes", "3,872"],
    ["New England", "3,105"],
    ["Gulf Coast", "2,640"],
    ["Mountain West", "1,988"],
    ["Mid-Atlantic", "1,507"]
  ];
  const body = `
<div class="top"><div class="logo"></div><div class="brand">Crunch Co.</div>
<div class="nav"><b>Storefront</b><span>Catalogue</span><span>Orders</span><span>Delivery zones</span><span>Customers</span></div>
<div class="pill">Week 41 · all boxes</div></div>
<div class="wrap">
<h1>Crunch Co. storefront <span>— week 41</span></h1>
<div class="kpis">${kpis
    .map(
      (k, i) =>
        `<div class="kpi${i === hotKpi ? " hot" : ""}"><div class="l">${k[0]}</div><div class="v">${k[1]}</div><div class="d ${k[2]}"><span data-mark="kpi-delta-${i}">${k[3]}</span></div></div>`
    )
    .join("")}</div>
<div class="row">
 <div class="card"><div class="l">Orders per day, by box</div>
  <div class="legend">${series.map((s) => `<span><i style="background:${s.c}"></i>${s.n}</span>`).join("")}</div>
  <svg width="${cw}" height="${ch + 34}" style="margin-top:14px;display:block">
   ${[0, 0.25, 0.5, 0.75, 1].map((f) => `<line x1="0" x2="${cw}" y1="${(ch * f).toFixed(1)}" y2="${(ch * f).toFixed(1)}" stroke="#222733" stroke-width="1"/>`).join("")}
   ${series.map((s) => `<path d="${linePath(s.p, cw, ch, chart)}" fill="none" stroke="${s.c}" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/>`).join("")}
   ${days.map((d, i) => `<text x="${((i / 6) * (cw - 30)).toFixed(1)}" y="${ch + 26}" fill="#8a92a3" font-size="13" font-family="-apple-system,Helvetica">${d}</text>`).join("")}
  </svg></div>
 <div class="card"><div class="l">Top regions</div><ol class="regions">${regions
   .map(
     (r, i) =>
       `<li class="${i === hotRegion ? "hot" : ""}"><b style="font-weight:500" data-mark="region-${i}">${i + 1}. ${r[0]}</b><span>${r[1]}</span></li>`
   )
   .join("")}</ol></div>
</div>
<div class="foot">
 <div class="card"><div class="l">Variety pack sell-through</div><div class="bar"><b style="width:72%;background:#ff8a1f"></b></div><div class="small">72% of launch stock · 9 days in</div></div>
 <div class="card"><div class="l">Subscriptions renewing</div><div class="bar"><b style="width:58%;background:#5aa2ff"></b></div><div class="small">1,284 boxes this week</div></div>
 <div class="card"><div class="l">Checkout errors</div><div class="bar"><b style="width:9%;background:#ff5d5d"></b></div><div class="small">0.9% · Thursday outage included</div></div>
</div></div>`;
  return page(body, DASH_CSS, cursor);
}

// ------------------------------------------------------------------- kanban
const KANBAN_CSS = `
body{background:#f4f5f8;color:#1d2230}
.top{height:54px;display:flex;align-items:center;gap:14px;padding:0 26px;background:#fff;border-bottom:1px solid #e2e5ec}
.logo{width:26px;height:26px;border-radius:7px;background:linear-gradient(135deg,#6f7cff,#3d49d6)}
.brand{font-weight:700;font-size:16px}
.crumb{color:#7a8194;font-size:13.5px}
.btn{margin-left:auto;background:#3d49d6;color:#fff;border-radius:8px;padding:8px 14px;font-size:13px;font-weight:600}
.board{display:grid;grid-template-columns:repeat(4,1fr);gap:16px;padding:22px 26px}
.col{background:#e9ebf1;border-radius:12px;padding:12px}
.col h3{font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#5d6478;padding:4px 6px 10px;display:flex;justify-content:space-between}
.c{background:#fff;border-radius:10px;padding:12px 13px;margin-bottom:10px;border:1px solid #dfe2ea;box-shadow:0 1px 2px rgba(20,25,40,.05)}
.c.hot{border-color:#ff8a1f;box-shadow:0 0 0 3px rgba(255,138,31,.22)}
.c .t{font-size:14.5px;font-weight:600;line-height:1.3}
.c .m{display:flex;gap:6px;margin-top:10px;align-items:center}
.tag{font-size:11px;font-weight:600;border-radius:5px;padding:2px 7px}
.t1{background:#ffe9d4;color:#a8500a}.t2{background:#dfe6ff;color:#2d3cb8}.t3{background:#d9f5e5;color:#12704a}.t4{background:#ffe0e0;color:#b02a2a}
.av{margin-left:auto;width:22px;height:22px;border-radius:50%}
`;

export function kanban({ hot = "", moved = false, cursor = null } = {}) {
  const cols = [
    ["Backlog", [["Holiday returns policy page", "t2", "copy", "#c9a6ff"], ["Warehouse pick-list export", "t3", "ops", "#7fd3b0"], ["Loyalty stamps on the box flap", "t1", "design", "#ffc078"]]],
    ["In progress", [["Storefront hero, oat-cluster artwork", "t1", "design", "#ffc078"], ["Shipping zone limit error on save", "t4", "bug", "#ff9d9d"], ["Catalogue grid tiles, 3-up", "t2", "web", "#9db4ff"]]],
    ["Review", [["Box dimensions for the variety pack", "t3", "ops", "#7fd3b0"], ["Recipe cards: overnight oats", "t2", "copy", "#c9a6ff"]]],
    ["Done", [["Cocoa Crunch relaunch copy", "t2", "copy", "#c9a6ff"], ["Newsletter header, spring palette", "t1", "design", "#ffc078"], ["Delivery zone map, v2", "t3", "ops", "#7fd3b0"]]]
  ];
  if (moved) {
    const card = cols[1][1].splice(1, 1)[0];
    cols[2][1].unshift(card);
  }
  const body = `<div class="top"><div class="logo"></div><div class="brand">Tasklane</div><div class="crumb">Crunch Co. / Spring catalogue launch</div><div class="btn">+ New card</div></div>
<div class="board">${cols
    .map(
      ([name, cards]) =>
        `<div class="col"><h3><span>${name}</span><span>${cards.length}</span></h3>${cards
          .map(
            (c) =>
              `<div class="c${c[0] === hot ? " hot" : ""}"><div class="t">${c[0]}</div><div class="m"><span class="tag ${c[1]}">${c[2]}</span><span class="av" style="background:${c[3]}"></span></div></div>`
          )
          .join("")}</div>`
    )
    .join("")}</div>`;
  return page(body, KANBAN_CSS, cursor);
}

// --------------------------------------------------------------------- form
const FORM_CSS = `
body{background:#fbfbfd;color:#1d2230}
.side{position:absolute;left:0;top:0;bottom:0;width:230px;background:#171a22;color:#aab1c0;padding:22px 18px;font-size:14px}
.side b{display:block;color:#fff;font-size:16px;margin-bottom:22px}
.side div{padding:9px 10px;border-radius:8px;margin-bottom:2px}
.side .on{background:#262b38;color:#fff}
.main{margin-left:230px;padding:34px 46px;max-width:1000px}
h1{font-size:26px;letter-spacing:-.01em}
p.sub{color:#6b7286;margin-top:6px;font-size:15px}
.err{margin-top:22px;border:1px solid #f3b4b4;background:#fff1f1;color:#a32222;border-radius:10px;padding:13px 16px;font-size:14.5px;font-weight:500}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:18px 22px;margin-top:24px}
label{display:block;font-size:12px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#6b7286;margin-bottom:7px}
.in{border:1px solid #cfd4df;border-radius:9px;padding:11px 13px;font-size:15.5px;background:#fff}
.in.bad{border-color:#e05252;box-shadow:0 0 0 3px rgba(224,82,82,.15)}
.actions{display:flex;gap:12px;margin-top:30px}
.b1{background:#ff8a1f;color:#1b1206;font-weight:700;border-radius:9px;padding:11px 20px;font-size:14.5px}
.b2{border:1px solid #cfd4df;border-radius:9px;padding:11px 20px;font-size:14.5px;background:#fff}
table{width:100%;border-collapse:collapse;margin-top:34px;font-size:14.5px}
th{text-align:left;font-size:11.5px;letter-spacing:.07em;text-transform:uppercase;color:#6b7286;padding:9px 10px;border-bottom:1px solid #dfe3ec}
td{padding:11px 10px;border-bottom:1px solid #eceef4}
`;

export function form() {
  const body = `<div class="side"><b>Crunch Co. admin</b><div>Orders</div><div>Catalogue</div><div class="on">Delivery zones</div><div>Carriers</div><div>Promotions</div><div>Staff</div></div>
<div class="main"><h1>New delivery zone</h1><p class="sub">Zones decide which carrier and cut-off time a box gets.</p>
<div class="err">This range overlaps “Puget Lowlands” (zones Z-410 to Z-455). Split it or change the end code.</div>
<div class="grid">
<div><label>Zone name</label><div class="in">Cascade Foothills</div></div>
<div><label>Carrier</label><div class="in">Evergreen Parcel · next day</div></div>
<div><label>Start code</label><div class="in">Z-430</div></div>
<div><label>End code</label><div class="in bad">Z-470</div></div>
<div><label>Order cut-off</label><div class="in">2:30 pm local</div></div>
<div><label>Box limit per stop</label><div class="in">12</div></div>
</div>
<div class="actions"><div class="b1">Save zone</div><div class="b2">Cancel</div></div>
<table><tr><th>Existing zone</th><th>Codes</th><th>Carrier</th><th>Boxes / week</th></tr>
<tr><td>Puget Lowlands</td><td>Z-410 – Z-455</td><td>Evergreen Parcel</td><td>2,140</td></tr>
<tr><td>Lakeshore North</td><td>Z-500 – Z-548</td><td>Bluewater Freight</td><td>1,765</td></tr>
<tr><td>Harbor District</td><td>Z-210 – Z-239</td><td>Evergreen Parcel</td><td>1,310</td></tr></table></div>`;
  return page(body, FORM_CSS);
}

// ---------------------------------------------------------------------- doc
const DOC_CSS = `
body{background:#fff;color:#1c2130}
.top{height:56px;border-bottom:1px solid #e6e8ef;display:flex;align-items:center;padding:0 40px;gap:26px;font-size:14px;color:#5d6478}
.top b{color:#1c2130;font-size:17px}
.top .v{margin-left:auto;border:1px solid #d7dbe6;border-radius:99px;padding:5px 12px;font-size:12.5px}
.toc{position:absolute;left:40px;top:96px;width:210px;font-size:13.5px;color:#5d6478;line-height:2.1}
.toc b{color:#d9661a}
.doc{margin-left:300px;padding:40px 60px 0 0;max-width:1150px}
h1{font-size:38px;letter-spacing:-.02em}
.meta{color:#7a8194;margin-top:8px;font-size:14.5px}
h2{font-size:22px;margin-top:30px}
ul{margin:12px 0 0 22px;font-size:16.5px;line-height:1.75;color:#2c3244}
code{font-family:"SF Mono",Menlo,monospace;font-size:14px;background:#f1f2f6;border-radius:5px;padding:2px 6px}
.note{margin-top:26px;border-left:4px solid #ff8a1f;background:#fff6ec;padding:14px 18px;font-size:15.5px;border-radius:0 8px 8px 0}
`;

export function doc() {
  const body = `<div class="top"><b>Lantern</b><span>Guides</span><span>Reference</span><span>Release notes</span><span class="v">2.4.0-rc.2</span></div>
<div class="toc"><b>2.4 release notes</b><br>Highlights<br>Zones<br>Checkout<br>Fixes<br>Upgrading<br><br>2.3 release notes<br>2.2 release notes</div>
<div class="doc"><h1>Lantern 2.4 release notes</h1><div class="meta">Storefront toolkit · release candidate 2</div>
<h2>Highlights</h2><ul><li>Delivery zones can be split in place; overlapping ranges are flagged before save.</li><li>The catalogue grid renders three tiles per row on tablets.</li><li>Checkout retries a declined carrier quote once before showing an error.</li></ul>
<h2>Zones</h2><ul><li>New <code>zones.split()</code> helper keeps box limits on both halves.</li><li><code>zones.overlaps(a, b)</code> now treats shared end codes as an overlap.</li></ul>
<h2>Fixes</h2><ul><li>Variety pack dimensions no longer round down to the nearest centimetre.</li><li>Newsletter header uses the spring palette in dark mail clients.</li></ul>
<div class="note">Upgrading from 2.3? Run <code>lantern migrate zones</code> once; it is safe to run twice.</div></div>`;
  return page(body, DOC_CSS);
}

// ----------------------------------------------------------------- terminal
const TERM_CSS = `
body{background:#101216;color:#d5d9e2}
.bar{height:38px;background:#1b1e25;display:flex;align-items:center;gap:8px;padding:0 14px;color:#8a92a3;font-size:13px}
.bar i{width:12px;height:12px;border-radius:50%;display:inline-block}
.bar span{margin:0 auto}
pre{font-family:"SF Mono",Menlo,monospace;font-size:16px;line-height:1.62;padding:20px 24px;white-space:pre-wrap}
.g{color:#3ecf8e}.y{color:#f2c14e}.b{color:#6aa9ff}.d{color:#727a8c}.o{color:#ff8a1f}
`;

export function terminal() {
  const body = `<div class="bar"><i style="background:#ff5f57"></i><i style="background:#febc2e"></i><i style="background:#28c840"></i><span>build-01 — lantern — 132×40</span></div>
<pre><span class="g">crunch@build-01</span> <span class="b">~/work/lantern</span> $ pnpm build

<span class="d">&gt; lantern@2.4.0-rc.2 build</span>
<span class="d">&gt; vite build &amp;&amp; node scripts/zones-manifest.mjs</span>

vite v7.1.4 <span class="g">building for production...</span>
<span class="g">✓</span> 412 modules transformed.
dist/index.html                    <span class="d">  1.92 kB │ gzip:  0.84 kB</span>
dist/assets/catalogue-D3kq.css     <span class="d"> 38.10 kB │ gzip:  7.31 kB</span>
dist/assets/zones-Bx92.js          <span class="d"> 64.75 kB │ gzip: 21.06 kB</span>
dist/assets/checkout-Qm41.js       <span class="d">118.33 kB │ gzip: 39.52 kB</span>
dist/assets/index-Lp07.js          <span class="d">241.87 kB │ gzip: 78.40 kB</span>
<span class="y">(!) zones/overlap.ts: shared end codes are treated as overlaps since 2.4</span>
<span class="g">✓ built in 4.21s</span>

<span class="o">zones-manifest</span> 14 zones · 3 carriers · 0 overlaps
<span class="o">zones-manifest</span> wrote dist/zones.json <span class="d">(6.2 kB)</span>

<span class="g">crunch@build-01</span> <span class="b">~/work/lantern</span> $ pnpm test zones
<span class="g"> ✓</span> zones/overlap.test.ts <span class="d">(18 tests) 41ms</span>
<span class="g"> ✓</span> zones/split.test.ts <span class="d">(11 tests) 28ms</span>
<span class="g"> ✓</span> zones/manifest.test.ts <span class="d">(6 tests) 12ms</span>

 Test Files  <span class="g">3 passed</span> (3)
      Tests  <span class="g">35 passed</span> (35)

<span class="g">crunch@build-01</span> <span class="b">~/work/lantern</span> $ <span style="background:#d5d9e2;color:#101216"> </span></pre>`;
  return page(body, TERM_CSS);
}

// -------------------------------------------------------------------- table
const TABLE_CSS = `
body{background:#fff;color:#1d2230}
.top{height:52px;background:#1f6f4a;color:#fff;display:flex;align-items:center;padding:0 22px;font-weight:600;font-size:15.5px;gap:22px}
.top span{font-weight:400;opacity:.8;font-size:13.5px}
.tabs{display:flex;gap:2px;background:#eef1f0;padding:8px 16px 0;font-size:13px}
.tabs div{padding:8px 16px;border-radius:8px 8px 0 0;color:#5d6478}
.tabs .on{background:#fff;color:#1d2230;font-weight:600}
table{border-collapse:collapse;width:100%;font-size:14.5px}
th{background:#f5f7f6;text-align:left;padding:10px 14px;border:1px solid #dfe4e2;font-size:12.5px;color:#4d5568}
td{padding:10px 14px;border:1px solid #e6eae8;font-variant-numeric:tabular-nums}
tr.low td{background:#fff5e9}
.chip{display:inline-block;border-radius:99px;padding:2px 10px;font-size:12px;font-weight:600}
.ok{background:#d9f5e5;color:#12704a}.lo{background:#ffe2c2;color:#9a4a08}.out{background:#ffdcdc;color:#a32222}
`;

export function table() {
  const rows = [
    ["HL-500", "Honey Loops 500 g", "Aisle 3 · bay 12", "4,820", "1,150", "ok", "In stock"],
    ["CC-500", "Cocoa Crunch 500 g", "Aisle 3 · bay 14", "3,964", "980", "ok", "In stock"],
    ["OC-750", "Oat Clusters 750 g", "Aisle 4 · bay 02", "612", "740", "lo", "Reorder"],
    ["VP-006", "Variety pack, 6 minis", "Aisle 1 · bay 07", "2,208", "600", "ok", "In stock"],
    ["MB-400", "Maple Bran 400 g", "Aisle 4 · bay 05", "0", "310", "out", "Out"],
    ["GR-350", "Granola, toasted 350 g", "Aisle 5 · bay 01", "1,476", "420", "ok", "In stock"],
    ["PB-500", "Peanut Puffs 500 g", "Aisle 3 · bay 18", "388", "510", "lo", "Reorder"],
    ["BX-GFT", "Gift box sleeve", "Packing · shelf C", "9,100", "1,200", "ok", "In stock"],
    ["RC-OAT", "Recipe card, overnight oats", "Packing · shelf A", "14,300", "2,000", "ok", "In stock"],
    ["CN-250", "Cinnamon Squares 250 g", "Aisle 2 · bay 09", "1,902", "560", "ok", "In stock"],
    ["FR-300", "Freeze-dried berries 300 g", "Aisle 6 · bay 03", "244", "300", "lo", "Reorder"],
    ["SP-SPN", "Spring spoon insert", "Packing · shelf B", "6,750", "900", "ok", "In stock"]
  ];
  const body = `<div class="top">Warehouse inventory<span>Crunch Co. · Tacoma dock</span></div>
<div class="tabs"><div class="on">Stock</div><div>Inbound</div><div>Pick lists</div><div>Counts</div></div>
<table><tr><th>SKU</th><th>Item</th><th>Location</th><th>On hand</th><th>Weekly demand</th><th>Status</th></tr>
${rows.map((r) => `<tr class="${r[5] === "ok" ? "" : "low"}"><td class="mono">${r[0]}</td><td>${r[1]}</td><td>${r[2]}</td><td>${r[3]}</td><td>${r[4]}</td><td><span class="chip ${r[5]}">${r[6]}</span></td></tr>`).join("")}
</table>`;
  return page(body, TABLE_CSS);
}

// --------------------------------------------------------------------- diff
const DIFF_CSS = `
body{background:#0f1116;color:#d5d9e2}
.top{padding:18px 26px;border-bottom:1px solid #222734}
.top h1{font-size:20px}
.top p{color:#8a92a3;font-size:13.5px;margin-top:6px}
.file{margin:18px 26px;border:1px solid #262b38;border-radius:10px;overflow:hidden}
.fh{background:#181c25;padding:10px 14px;font-family:"SF Mono",Menlo,monospace;font-size:13.5px;color:#aab1c0;display:flex;justify-content:space-between}
pre{font-family:"SF Mono",Menlo,monospace;font-size:14.5px;line-height:1.7}
pre div{padding:0 16px;white-space:pre}
.a{background:rgba(62,207,142,.14);color:#aef0cf}.r{background:rgba(255,93,93,.14);color:#ffc1c1}.h{background:#161b2a;color:#7f9cf5}
.cm{margin:14px 26px;border:1px solid #2a3040;border-radius:10px;padding:14px 16px;background:#151922;font-size:14.5px;line-height:1.55}
.cm b{color:#ff8a1f}
`;

export function diff() {
  const lines = [
    ["h", "@@ -18,11 +18,14 @@ export function overlaps(a: Zone, b: Zone): boolean {"],
    ["", "   const [aStart, aEnd] = codeRange(a);"],
    ["", "   const [bStart, bEnd] = codeRange(b);"],
    ["r", "-  return aStart < bEnd && bStart < aEnd;"],
    ["a", "+  // A shared end code is an overlap: two carriers cannot both own Z-455."],
    ["a", "+  return aStart <= bEnd && bStart <= aEnd;"],
    ["", " }"],
    ["", ""],
    ["h", "@@ -41,6 +44,15 @@ export function split(zone: Zone, at: number): [Zone, Zone] {"],
    ["", "   assertInside(zone, at);"],
    ["a", "+  const limit = zone.boxLimitPerStop;"],
    ["a", "+  const left = { ...zone, end: at, boxLimitPerStop: limit };"],
    ["a", "+  const right = { ...zone, start: at + 1, boxLimitPerStop: limit };"],
    ["r", "-  return [{ ...zone, end: at }, { ...zone, start: at }];"],
    ["a", "+  return [left, right];"],
    ["", " }"]
  ];
  const body = `<div class="top"><h1>Treat shared end codes as an overlap</h1><p>lantern · zones/overlap.ts · +9 −2 · 35 tests passing</p></div>
<div class="file"><div class="fh"><span>src/zones/overlap.ts</span><span>+9 −2</span></div><pre>${lines.map((l) => `<div class="${l[0]}">${l[1].replace(/</g, "&lt;") || " "}</div>`).join("")}</pre></div>
<div class="cm"><b>Review note</b> — the split keeps the box limit on both halves, which is what the delivery form expects. Worth a line in the 2.4 notes.</div>`;
  return page(body, DIFF_CSS);
}

// ----------------------------------------------------------------- calendar
const CAL_CSS = `
body{background:#fff;color:#1d2230}
.top{display:flex;align-items:baseline;gap:16px;padding:26px 30px 16px}
.top h1{font-size:28px;letter-spacing:-.01em}.top span{color:#7a8194;font-size:15px}
.grid{display:grid;grid-template-columns:repeat(7,1fr);border-top:1px solid #e2e5ec;border-left:1px solid #e2e5ec;margin:0 30px}
.dh{font-size:11.5px;letter-spacing:.08em;text-transform:uppercase;color:#7a8194;padding:9px 10px;border-right:1px solid #e2e5ec;border-bottom:1px solid #e2e5ec;background:#f7f8fb}
.d{height:140px;border-right:1px solid #e2e5ec;border-bottom:1px solid #e2e5ec;padding:8px 9px;font-size:13px;color:#5d6478}
.ev{margin-top:6px;border-radius:6px;padding:4px 8px;font-size:12.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.e1{background:#ffe9d4;color:#8f4406}.e2{background:#dfe6ff;color:#2d3cb8}.e3{background:#d9f5e5;color:#12704a}.e4{background:#fde2f1;color:#9c2466}
`;

export function calendar() {
  const ev = {
    3: [["e2", "Catalogue copy freeze"]],
    6: [["e1", "Hero artwork review"]],
    9: [["e3", "Variety pack arrives"]],
    11: [["e2", "Newsletter draft"], ["e4", "Photo shoot"]],
    14: [["e1", "Storefront dry run"]],
    17: [["e3", "Zones go live"]],
    19: [["e4", "Spring catalogue launch"]],
    20: [["e2", "Newsletter send"]],
    24: [["e3", "First-week numbers"]],
    27: [["e1", "Retro"]]
  };
  let cells = "";
  for (let i = 1; i <= 28; i += 1) {
    cells += `<div class="d">${i}${(ev[i] ?? []).map((e) => `<div class="ev ${e[0]}">${e[1]}</div>`).join("")}</div>`;
  }
  const body = `<div class="top"><h1>Launch calendar</h1><span>Spring catalogue · four weeks</span></div>
<div class="grid">${["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => `<div class="dh">${d}</div>`).join("")}${cells}</div>`;
  return page(body, CAL_CSS);
}

// ------------------------------------------------------------------- funnel
const FUNNEL_CSS = `
body{background:#12131a;color:#e8eaf0;padding:34px 40px}
h1{font-size:26px}p{color:#8a92a3;margin-top:6px;font-size:15px}
.f{margin-top:30px}
.s{display:flex;align-items:center;gap:18px;margin-bottom:16px}
.s .n{width:190px;font-size:15.5px;color:#c4c9d6}
.s .b{height:58px;border-radius:10px;display:flex;align-items:center;padding:0 18px;font-weight:700;font-size:19px;color:#14100a}
.s .p{color:#8a92a3;font-size:14.5px}
.cards{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;margin-top:30px}
.k{background:#1a1c26;border:1px solid #272a38;border-radius:12px;padding:16px 18px}
.k .l{font-size:11.5px;letter-spacing:.09em;text-transform:uppercase;color:#8a92a3}
.k .v{font-size:28px;font-weight:700;margin-top:8px}
`;

export function funnel() {
  const steps = [
    ["Visited storefront", 100, "53,810", "#ffb866"],
    ["Viewed a box", 71, "38,205", "#ffa64d"],
    ["Added to basket", 34, "18,296", "#ff9633"],
    ["Started checkout", 19, "10,224", "#ff8a1f"],
    ["Paid", 12.6, "6,780", "#f07a0e"]
  ];
  const body = `<h1>Checkout funnel</h1><p>Crunch Co. storefront · week 41 · new visitors only</p>
<div class="f">${steps.map((s) => `<div class="s"><div class="n">${s[0]}</div><div class="b" style="width:${s[1] * 9.6 + 120}px;background:${s[3]}">${s[2]}</div><div class="p">${s[1]}%</div></div>`).join("")}</div>
<div class="cards"><div class="k"><div class="l">Biggest drop</div><div class="v">Box → basket</div></div><div class="k"><div class="l">Checkout completion</div><div class="v">66.3%</div></div><div class="k"><div class="l">Median time to pay</div><div class="v">2 m 48 s</div></div></div>`;
  return page(body, FUNNEL_CSS);
}

// ------------------------------------------------------------------ palette
const PALETTE_CSS = `
body{background:#faf7f2;color:#2a2118;padding:36px 42px}
h1{font-size:30px;letter-spacing:-.01em}p{color:#7c6f60;margin-top:6px;font-size:15.5px}
.sw{display:grid;grid-template-columns:repeat(5,1fr);gap:18px;margin-top:28px}
.s{border-radius:16px;overflow:hidden;background:#fff;box-shadow:0 2px 8px rgba(60,40,10,.08)}
.s .c{height:210px}.s .t{padding:13px 15px}.s b{display:block;font-size:15.5px}.s span{font-family:"SF Mono",Menlo,monospace;font-size:12.5px;color:#7c6f60}
.type{margin-top:34px;display:grid;grid-template-columns:1fr 1fr;gap:26px}
.type div{background:#fff;border-radius:16px;padding:24px 26px;box-shadow:0 2px 8px rgba(60,40,10,.08)}
.big{font-size:44px;font-weight:800;letter-spacing:-.03em;line-height:1.05}
.body{font-size:17px;line-height:1.6;color:#4a3f33;margin-top:10px}
`;

export function palette() {
  const sw = [
    ["Honey", "#F2A93B"], ["Cocoa", "#5B3A29"], ["Oat", "#E9DCC3"], ["Berry", "#C2416B"], ["Mint", "#6FBF9B"]
  ];
  const body = `<h1>Spring box palette</h1><p>Crunch Co. packaging · five colours, two type sizes</p>
<div class="sw">${sw.map((s) => `<div class="s"><div class="c" style="background:${s[1]}"></div><div class="t"><b>${s[0]}</b><span>${s[1]}</span></div></div>`).join("")}</div>
<div class="type"><div><div class="big" style="color:#5B3A29">Breakfast,<br>but louder.</div><div class="body">Front of box. Cocoa on Oat, never on Honey.</div></div>
<div><div class="big" style="color:#C2416B">Six minis.<br>One box.</div><div class="body">Variety pack sleeve. Berry on Oat with a Mint spoon.</div></div></div>`;
  return page(body, PALETTE_CSS);
}

// ---------------------------------------------------------------------- map
const MAP_CSS = `
body{background:#e8eef2;color:#1d2230}
.panel{position:absolute;right:26px;top:26px;width:310px;background:#fff;border-radius:14px;padding:18px 20px;box-shadow:0 6px 24px rgba(20,30,50,.16)}
.panel h2{font-size:18px}.panel p{color:#6b7286;font-size:13.5px;margin-top:4px}
.z{display:flex;align-items:center;gap:10px;margin-top:13px;font-size:14.5px}
.z i{width:14px;height:14px;border-radius:4px}.z span{margin-left:auto;color:#6b7286;font-variant-numeric:tabular-nums}
`;

export function map() {
  const body = `<svg width="1600" height="1000" viewBox="0 0 1600 1000" style="position:absolute;inset:0">
<rect width="1600" height="1000" fill="#dfe8ee"/>
<path d="M0 640 C200 600 300 720 520 690 S860 560 1040 640 1400 760 1600 700 V1000 H0Z" fill="#b9d6ea"/>
<path d="M80 80 L520 60 L600 300 L420 470 L120 420Z" fill="#ffd9ae" stroke="#ff8a1f" stroke-width="4"/>
<path d="M600 300 L520 60 L980 90 L1060 330 L820 480Z" fill="#cfe0ff" stroke="#5a7fe0" stroke-width="4"/>
<path d="M420 470 L600 300 L820 480 L760 640 L470 650Z" fill="#cdeedd" stroke="#2f9e6e" stroke-width="4"/>
<path d="M980 90 L1240 150 L1210 420 L1060 330Z" fill="#f5d3e6" stroke="#c2416b" stroke-width="4" stroke-dasharray="14 9"/>
<g fill="none" stroke="#fff" stroke-width="7" opacity=".8"><path d="M60 250 C400 220 700 260 1250 240"/><path d="M560 40 C540 300 600 480 640 700"/></g>
<g font-family="-apple-system,Helvetica" font-weight="700" font-size="24" fill="#2a2f3d"><text x="230" y="270">Puget Lowlands</text><text x="700" y="250">Cascade Foothills</text><text x="540" y="540">Harbor District</text><text x="1075" y="250" font-size="19">Proposed</text></g>
<g fill="#1d2230"><circle cx="330" cy="330" r="9"/><circle cx="760" cy="330" r="9"/><circle cx="610" cy="590" r="9"/></g>
</svg>
<div class="panel"><h2>Delivery zones</h2><p>14 zones · 3 carriers · 0 overlaps</p>
<div class="z"><i style="background:#ff8a1f"></i>Puget Lowlands<span>2,140</span></div>
<div class="z"><i style="background:#5a7fe0"></i>Cascade Foothills<span>1,420</span></div>
<div class="z"><i style="background:#2f9e6e"></i>Harbor District<span>1,310</span></div>
<div class="z"><i style="background:#c2416b"></i>Proposed: Ridge East<span>—</span></div></div>`;
  return page(body, MAP_CSS);
}

// ------------------------------------------------------------------- status
const STATUS_CSS = `
body{background:#f6f7f9;color:#1d2230;padding:40px 0}
.w{max-width:1100px;margin:0 auto}
.ok{background:#1f9d63;color:#fff;border-radius:12px;padding:20px 24px;font-size:21px;font-weight:700}
.svc{background:#fff;border:1px solid #e2e5ec;border-radius:12px;padding:18px 22px;margin-top:16px}
.svc .h{display:flex;justify-content:space-between;font-size:16px;font-weight:600}
.svc .h span{font-weight:500;color:#1f9d63;font-size:14px}
.svc .h span.w2{color:#c9831a}
.bars{display:flex;gap:3px;margin-top:12px}
.bars i{flex:1;height:38px;border-radius:3px;background:#3ecf8e}
.bars i.y{background:#f2c14e}.bars i.r{background:#ff6b6b}
.cap{display:flex;justify-content:space-between;color:#7a8194;font-size:12.5px;margin-top:8px}
`;

export function status() {
  const svc = (name, state, marks) => {
    let bars = "";
    for (let i = 0; i < 60; i += 1) bars += `<i class="${marks[i] ?? ""}"></i>`;
    return `<div class="svc"><div class="h">${name}<span class="${state === "Operational" ? "" : "w2"}">${state}</span></div><div class="bars">${bars}</div><div class="cap"><span>60 days ago</span><span>Today</span></div></div>`;
  };
  const body = `<div class="w"><div class="ok">All storefront systems operational</div>
${svc("Storefront", "Operational", {})}
${svc("Checkout", "Operational", { 52: "r", 53: "y" })}
${svc("Delivery zone lookup", "Operational", { 31: "y" })}
${svc("Carrier quotes", "Degraded last Thursday", { 52: "r", 53: "r", 54: "y" })}
${svc("Newsletter sends", "Operational", {})}</div>`;
  return page(body, STATUS_CSS);
}

// ------------------------------------------------------------------ pricing
const PRICING_CSS = `
body{background:linear-gradient(180deg,#fff8ee,#ffffff);color:#2a2118;padding:44px 60px}
h1{font-size:36px;text-align:center;letter-spacing:-.02em}
p.s{text-align:center;color:#7c6f60;margin-top:8px;font-size:16.5px}
.g{display:grid;grid-template-columns:repeat(3,1fr);gap:24px;margin-top:36px}
.p{background:#fff;border:1px solid #eadfce;border-radius:18px;padding:28px 28px 30px}
.p.f{border:2px solid #ff8a1f;box-shadow:0 10px 30px rgba(255,138,31,.18)}
.p h2{font-size:21px}.p .pr{font-size:46px;font-weight:800;letter-spacing:-.03em;margin-top:12px}
.p .pr small{font-size:16px;font-weight:500;color:#7c6f60}
.p ul{list-style:none;margin-top:18px;font-size:15.5px;line-height:2.1;color:#4a3f33}
.p li:before{content:"✓  ";color:#ff8a1f;font-weight:700}
.cta{margin-top:22px;border-radius:10px;padding:12px;text-align:center;font-weight:700;background:#2a2118;color:#fff}
.p.f .cta{background:#ff8a1f;color:#1b1206}
.badge{display:inline-block;background:#ffe9d4;color:#a8500a;font-size:12px;font-weight:700;border-radius:99px;padding:3px 10px;margin-left:8px;vertical-align:middle}
`;

export function pricing() {
  const plans = [
    ["Taster", "$14", ["3 mini boxes", "Ships every 4 weeks", "Skip any month"], false],
    ["Variety pack", "$24", ["6 mini boxes", "Ships every 2 weeks", "Recipe card in every box", "Free spoon insert"], true],
    ["Pantry", "$39", ["4 full-size boxes", "Ships weekly", "Pick your own mix", "Priority delivery zone"], false]
  ];
  const body = `<h1>Pick your breakfast box</h1><p class="s">Crunch Co. subscriptions · change or cancel any time</p>
<div class="g">${plans.map((p) => `<div class="p${p[3] ? " f" : ""}"><h2>${p[0]}${p[3] ? '<span class="badge">Most picked</span>' : ""}</h2><div class="pr">${p[1]}<small> / box</small></div><ul>${p[2].map((f) => `<li>${f}</li>`).join("")}</ul><div class="cta">Choose ${p[0]}</div></div>`).join("")}</div>`;
  return page(body, PRICING_CSS);
}

// --------------------------------------------------------------- newsletter
const NEWS_CSS = `
body{background:#ece9e4;color:#2a2118}
.mail{width:820px;margin:34px auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 8px 30px rgba(60,40,10,.14)}
.hero{height:300px;background:linear-gradient(135deg,#F2A93B,#C2416B);display:flex;flex-direction:column;justify-content:flex-end;padding:30px 36px;color:#fff}
.hero small{letter-spacing:.14em;text-transform:uppercase;font-size:12.5px;font-weight:700;opacity:.9}
.hero h1{font-size:46px;letter-spacing:-.03em;line-height:1.05;margin-top:8px}
.b{padding:28px 36px 34px;font-size:17px;line-height:1.65;color:#4a3f33}
.b h2{font-size:22px;color:#2a2118;margin:20px 0 6px}
.cta{display:inline-block;margin-top:20px;background:#2a2118;color:#fff;border-radius:10px;padding:13px 22px;font-weight:700;font-size:15.5px}
.tiles{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin-top:20px}
.tiles div{height:120px;border-radius:12px}
`;

export function newsletter() {
  const body = `<div class="mail"><div class="hero"><small>The Crunch letter · issue 12</small><h1>The spring catalogue<br>is here.</h1></div>
<div class="b">Six new boxes, one very loud granola, and a variety pack that finally fits the letterbox.
<h2>New this season</h2>Maple Bran is back, Cinnamon Squares got crunchier, and the mini boxes now come with a recipe card.
<div class="tiles"><div style="background:#F2A93B"></div><div style="background:#6FBF9B"></div><div style="background:#5B3A29"></div></div>
<div class="cta">Browse the catalogue</div></div></div>`;
  return page(body, NEWS_CSS);
}

/** Still captures: slug → html. All rendered at 1600×1000 CSS px, 2x. */
export const STILLS = {
  "storefront-dashboard": () => dashboard(),
  "launch-board": () => kanban(),
  "delivery-zone-form": () => form(),
  "release-notes": () => doc(),
  "build-log": () => terminal(),
  "warehouse-inventory": () => table(),
  "zones-diff": () => diff(),
  "launch-calendar": () => calendar(),
  "checkout-funnel": () => funnel(),
  "box-palette": () => palette(),
  "delivery-map": () => map(),
  "status-page": () => status(),
  "pricing-page": () => pricing(),
  "newsletter-preview": () => newsletter()
};
