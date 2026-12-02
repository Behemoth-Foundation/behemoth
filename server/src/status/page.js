/**
 * =============================================================================
 * status/page.js — The public status page's fixed HTML (no database needed)
 * =============================================================================
 * Its one inline script is pinned by SCRIPT_HASH in the page's own CSP — and
 * in Behemoth's CSP (app.js), so the console can preview the very same page.
 * The title is the only thing filled in (escaped); every other text arrives
 * in status.json and goes in with textContent.
 * =============================================================================
 */

const crypto = require('node:crypto');

/** The page's one script (pinned by its hash in the CSP below). */
const SCRIPT = `(function(){
var S={up:'Operational',down:'Down',maintenance:'Maintenance',unknown:'No data'};
var O={operational:'All systems operational',partial:'Some systems are down',outage:'Major outage',maintenance:'Maintenance in progress',unknown:'Status unknown'};
var N={investigating:'Investigating',identified:'Identified',monitoring:'Monitoring',resolved:'Resolved'};
function el(t,c,x){var e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e;}
function when(s){try{return new Date(s).toLocaleString();}catch(e){return '';}}
function render(d){
 document.title=d.title;document.documentElement.style.setProperty('--accent',/^#[0-9a-f]{6}$/i.test(d.accent)?d.accent:'#4f7cff');
 var r=document.getElementById('app');r.textContent='';
 var h=el('header','head');if(d.logo){var i=el('img','logo');i.src=d.logo;i.alt='';h.appendChild(i);}h.appendChild(el('h1','',d.title));r.appendChild(h);
 if(d.intro)r.appendChild(el('p','intro',d.intro));
 r.appendChild(el('div','overall '+d.overall,O[d.overall]||''));
 (d.notes||[]).forEach(function(n){var b=el('section','note '+n.state);b.appendChild(el('strong','',(N[n.state]||'')+' — '+n.title));if(n.body)b.appendChild(el('p','',n.body));b.appendChild(el('small','',when(n.updatedAt||n.at)));r.appendChild(b);});
 (d.maintenance||[]).forEach(function(w){var b=el('section','note maint');b.appendChild(el('strong','',(w.phase==='active'?'Maintenance now':'Planned maintenance')+' — '+w.title));if(w.notice)b.appendChild(el('p','',w.notice));b.appendChild(el('small','',when(w.start)+' – '+when(w.end)));r.appendChild(b);});
 var l=el('section','list');
 (d.components||[]).forEach(function(c){var row=el('div','comp');var t=el('div','top');t.appendChild(el('span','name',c.name));t.appendChild(el('span','state '+c.state,S[c.state]||''));row.appendChild(t);
  var bars=el('div','bars');(c.days||[]).forEach(function(p,ix){var b=el('i',p==null?'none':p>=99.5?'good':p>=95?'warn':'bad');b.title=(p==null?'No data':p+'%');bars.appendChild(b);});row.appendChild(bars);
  row.appendChild(el('div','meta',(c.uptime90==null?'':c.uptime90+'% uptime')+' · last 90 days'));l.appendChild(row);});
 r.appendChild(l);
 r.appendChild(el('footer','foot','Updated '+when(d.generatedAt)));
}
function load(){fetch('status.json',{cache:'no-store'}).then(function(x){return x.json();}).then(render).catch(function(){});}
load();setInterval(load,60000);
})();`;
const SCRIPT_HASH = crypto.createHash('sha256').update(SCRIPT).digest('base64');

const STYLE = `:root{--accent:#4f7cff;--bg:#f6f7fb;--card:#fff;--text:#1d2433;--muted:#6b7385;--line:#e4e7ef;--good:#2fb36b;--warn:#f0b429;--bad:#e5484d;--none:#d9dde6}
@media (prefers-color-scheme:dark){:root{--bg:#0f1219;--card:#171b25;--text:#e8ecf4;--muted:#9aa3b5;--line:#262c3a;--none:#2b3242}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
#app{max-width:820px;margin:0 auto;padding:32px 16px 48px}.head{display:flex;align-items:center;gap:12px}.logo{height:40px;width:auto}h1{font-size:24px;margin:0}
.intro{color:var(--muted)}.overall{margin:20px 0;padding:14px 18px;border-radius:12px;color:#fff;font-weight:600;background:var(--good)}
.overall.partial{background:var(--warn);color:#1d2433}.overall.outage{background:var(--bad)}.overall.maintenance{background:var(--accent)}.overall.unknown{background:var(--muted)}
.note{background:var(--card);border:1px solid var(--line);border-left:4px solid var(--accent);border-radius:10px;padding:12px 14px;margin:10px 0}.note p{margin:6px 0}.note small{color:var(--muted)}
.note.resolved{border-left-color:var(--good)}.list{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:6px 18px;margin-top:16px}
.comp{padding:14px 0;border-bottom:1px solid var(--line)}.comp:last-child{border-bottom:0}.top{display:flex;justify-content:space-between;gap:12px}.name{font-weight:600}
.state.up{color:var(--good)}.state.down{color:var(--bad)}.state.maintenance{color:var(--accent)}.state.unknown{color:var(--muted)}
.bars{display:flex;gap:2px;margin:8px 0 4px;height:28px}.bars i{flex:1;border-radius:2px;background:var(--none)}.bars i.good{background:var(--good)}.bars i.warn{background:var(--warn)}.bars i.bad{background:var(--bad)}
.meta,.foot{color:var(--muted);font-size:13px}.foot{text-align:center;margin-top:24px}`;

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** The fixed page (the title is the only thing filled in — escaped). */
function pageHtml(title) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${SCRIPT_HASH}'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<meta name="generator" content="Behemoth status page">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main id="app"><h1>${escapeHtml(title)}</h1><p class="intro">Loading…</p></main>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

module.exports = { SCRIPT, SCRIPT_HASH, pageHtml };
