// All artwork is local vector geometry. The page never fetches fonts or icons.
export const workspaceArt = `<svg class="workspace-art" viewBox="0 0 312 150" fill="none" aria-hidden="true">
  <defs>
    <pattern id="dots" width="13" height="13" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1" fill="#77b6ef" opacity=".53"/></pattern>
    <linearGradient id="panel" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#fff"/><stop offset="1" stop-color="#eff9ff"/></linearGradient>
    <linearGradient id="pointer" x2="1" y2="1"><stop stop-color="#479eff"/><stop offset="1" stop-color="#1563d9"/></linearGradient>
  </defs>
  <path fill="url(#dots)" d="M14 10h298v140H14z"/>
  <path d="M16 106h30q10 0 10-10V75q0-10 10-10h194q10 0 10 10v10q0 10 10 10h22" stroke="#88bbf2" stroke-dasharray="4 4" stroke-width="1.5"/>
  <circle cx="16" cy="106" r="4" fill="#fff" stroke="#86bcf9" stroke-width="2"/>
  <g transform="rotate(8 195 70)"><rect x="121" y="24" width="134" height="87" rx="11" fill="#a3d4ff" stroke="#80bafb" stroke-width="1.5"/>
  <path d="M130 35h116" stroke="#e2f2ff" stroke-width="3" stroke-linecap="round"/></g>
  <g transform="rotate(-5 143 76)"><rect x="77" y="31" width="148" height="96" rx="12" fill="#448ce5" opacity=".13"/>
  <rect x="77" y="26" width="148" height="96" rx="12" fill="url(#panel)" stroke="#72b0f4" stroke-width="1.5"/>
  <path d="M77 48h148" stroke="#c6e0ff" stroke-width="1.5"/>
  <path d="M90 37h.1m7 0h.1m7 0h.1" stroke="#7eb9ff" stroke-linecap="round" stroke-width="4"/>
  <rect x="91" y="60" width="32" height="50" rx="5" fill="#dfefff"/>
  <path d="M136 66h53m-53 10h35" stroke="#aed5fc" stroke-width="5" stroke-linecap="round"/>
  <rect x="134" y="89" width="73" height="19" rx="5" fill="#6cb4ff"/>
  <path d="M144 98.5h22" stroke="#fff" stroke-width="3" stroke-linecap="round"/></g>
  <g class="cursor-art">
  <path d="M192 88l40 15-15 6 10 14-9 6-10-15-10 12Z" fill="url(#pointer)" stroke="white" stroke-width="3.5" stroke-linejoin="round"/>
  <g stroke="#4597f7" stroke-width="2.4" stroke-linecap="round"><path d="m188 82-5-6m14 4 2-8m-16 16-8-2"/></g>
  </g>
  <g class="page-badge" fill="url(#pointer)" stroke="white" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
    <g class="web-art">
      <circle cx="221" cy="92" r="29"/><ellipse cx="221" cy="92" rx="12" ry="28" fill="none"/>
      <path d="M195 82q26 7 52 0m-52 20q26-7 52 0" fill="none"/>
    </g>
    <g class="book-art" transform="rotate(8 216 98)">
      <path d="M218 80q-14-8-31-5v42q20-3 31 5 12-8 31-5V75q-17-3-31 5Zm0 0v42"/>
      <path d="M196 87q7 0 13 3m-13 7q7 0 13 3m18-10q7-3 13-3m-13 13q7-3 13-3" fill="none"/>
      <path d="M240 42q1 14 15 15-14 1-15 15-1-14-15-15 14-1 15-15Z" fill="#80b5ff"/>
    </g>
    <g class="safety-art" transform="rotate(7 219 96)">
      <path d="M220 60q11 10 29 11v19q0 24-29 38-29-14-29-38V71q18-1 29-11Z"/>
      <path d="m206 93 10 10 18-21" stroke-width="5" fill="none"/>
    </g>
  </g>
  <rect x="49" y="53" width="41" height="36" rx="10" fill="#fff" stroke="#b1d6ff" stroke-width="1.5"/>
  <path d="m60 65 6 6-6 6m10 0h8" stroke="#2482ee" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M268 24v14m-7-7h14M54 22v8m-4-4h8" stroke="#79b6ff" stroke-width="2.5" stroke-linecap="round"/>
</svg>`;

export const managementStyles = `
:root{
  --bg:#f5f8fc;--card:#fff;--fg:#152a45;--muted:#5c7089;--line:#e0e8f2;
  --accent:#1167cb;--blue:#2685ef;--danger:#b72d43;--ok:#087660;--soft:#e5f2ff;
  --side:246px;--shadow:0 2px 4px #224c7905,0 5px 18px #224c7903;
}
*{box-sizing:border-box}
[hidden],cu-dialog:not([open]),cu-details:not([open])>:not(:first-child),.field-err:empty,pre:empty{display:none!important}
body{margin:0;font:14px/1.55 'Segoe UI Variable Text','Segoe UI','Microsoft YaHei UI',system-ui,sans-serif;color:var(--fg);background:var(--bg);-webkit-font-smoothing:antialiased}
h1,h2,h3,p{margin:0}
h2{font-size:26px;line-height:1.35;letter-spacing:-.035em;font-weight:680}
h3{font-weight:640;font-size:16px}
svg{display:block;flex-shrink:0}
:focus-visible{outline:3px solid #52a1ff;outline-offset:3px}
[disabled]{opacity:.55;cursor:not-allowed!important}
cu-button,cu-picker,cu-editor,cu-switch{font:inherit;min-width:0;max-width:100%;transition:background-color .16s,border-color .16s,box-shadow .16s}
cu-button,cu-picker,cu-switch{user-select:none;cursor:pointer;touch-action:manipulation}
cu-button,cu-picker,cu-editor{background:var(--card);border:1px solid #cddbea;border-radius:9px;color:var(--fg);padding:8px 13px;min-height:38px}
cu-button,cu-picker{display:inline-flex;align-items:center;gap:8px;font-weight:550}
cu-button{justify-content:center;font-size:13px;line-height:1.4}
cu-button:hover,cu-picker:hover,cu-editor:hover{border-color:#9fc3eb;background:#f8fbff}
cu-button:active{background:var(--soft)}
cu-button.primary{background:var(--accent);color:white;border-color:var(--accent)}
cu-button.primary:hover{background:#0e56a7}
cu-button.danger{color:var(--danger)}
cu-button.danger:hover{border-color:#ecc1cb;background:#fff5f7}
cu-picker,cu-editor{width:100%;font-size:14px;line-height:1.5;overflow-wrap:anywhere}
cu-picker{justify-content:space-between}
cu-picker>span{min-width:0}
cu-picker:after,cu-details>cu-button:after{content:'';width:7px;height:7px;flex:none;border:solid #69809c;border-width:0 1.7px 1.7px 0;transform:translateY(-2px) rotate(45deg);margin-inline:4px}
cu-picker[aria-expanded=true]:after,cu-details[open]>cu-button:after{transform:translateY(2px) rotate(225deg)}
cu-picker[aria-expanded=true],cu-editor:focus{outline:0;box-shadow:0 0 0 3px #308bed20;border-color:var(--blue);background:white}
.choices{position:fixed;inset:auto;margin:0;overflow-y:auto;overscroll-behavior:contain;padding:5px;background:white;color:var(--fg);border:1px solid var(--line);border-radius:12px;box-shadow:0 12px 36px #16386426,0 2px 6px #1638640d}
.choices [role=option]{display:flex;align-items:center;justify-content:space-between;padding:9px 11px;border-radius:7px;font-weight:450;gap:10px}
.choices .highlight,.choices [role=option]:hover{background:#f1f6fc}
.choices [aria-selected=true]{color:var(--accent);background:var(--soft)}
.choices [aria-selected=true]:after{content:'';width:10px;height:5px;flex:none;border:solid currentColor;border-width:0 0 2px 2px;transform:rotate(-45deg) translateY(-2px)}
cu-editor{display:block;white-space:pre-wrap;cursor:text;min-height:40px}
cu-editor:empty:before{content:attr(data-placeholder);color:#788ca5;pointer-events:none}
cu-editor[multiline]{min-height:90px}
cu-switch{display:block;justify-self:end;position:relative;border-radius:15px;width:44px;height:25px;background:#94a6bc;box-shadow:inset 0 1px 3px #142d4e12}
cu-switch:before{content:'';position:absolute;inset:-9px -5px}
cu-switch:after{content:'';position:absolute;width:19px;height:19px;background:white;box-shadow:0 1px 3px #12345640;border-radius:50%;top:3px;left:3px;transition:transform .16s}
cu-switch[aria-checked=true]{background:var(--blue)}
cu-switch[aria-checked=true]:after{transform:translateX(19px)}
cu-switch:hover{box-shadow:0 0 0 5px #2685ef12}
cu-dialog{position:fixed;z-index:10;inset:0;margin:auto;width:min(420px,91vw);height:fit-content;max-height:90dvh;overflow:auto;background:white;color:var(--fg);border:1px solid var(--line);border-radius:18px;padding:25px;box-shadow:0 20px 60px #122b5238,0 0 0 120vmax #11243f61;overflow-wrap:anywhere}
cu-dialog .row-actions{justify-content:flex-end;margin-top:24px}
cu-dialog p{margin-top:8px;color:var(--muted)}
cu-details>cu-button{color:var(--accent);background:none;border:0;padding-inline:0}
pre{background:#f4f7fc;padding:12px;border-radius:9px;overflow:auto;max-height:260px;font-size:12px}
.sidebar{width:var(--side);background:#fff;border-right:1px solid var(--line);position:fixed;inset:0 auto 0 0;display:flex;flex-direction:column;overflow:auto;padding:28px 17px 16px}
.brand,.hdr-actions,header,.row-actions,.advanced-bar,.page-heading,.section-heading,.status-wrap,.stat-bar,.learning-lead,.edition{display:flex;align-items:center}
.brand{gap:11px;padding:0 6px 26px}
.brand svg{width:37px;height:37px}
.brand h1{font-size:16px;letter-spacing:-.035em;font-weight:700;line-height:1.35}
.brand p{color:var(--muted);font-size:12px;margin-top:1px}
.nav-group{margin:18px 14px 8px;font-size:11px;color:#6a7e97;font-weight:600;letter-spacing:.1em;text-transform:uppercase}
.nav-group:not(:first-child){margin-top:28px}
nav cu-button{position:relative;width:100%;justify-content:flex-start;gap:13px;border:none;color:#465d76;background:transparent;font-size:14.5px;min-height:44px;margin:2px 0;padding:10px 14px;border-radius:10px;font-weight:500}
nav cu-button:hover{background:#f2f7fd;color:#244766}
nav cu-button.active{background:var(--soft);color:#0964c5;font-weight:650}
nav cu-button.active:after{content:'';position:absolute;right:13px;width:6px;height:6px;border-radius:50%;background:var(--blue)}
nav svg{width:19px;height:19px}
.edition{margin-top:auto;gap:9px;padding:26px 10px 6px;color:var(--muted);font-size:12px}
.edition span{font-family:Consolas,monospace}
.layout{margin-left:var(--side);padding:0 clamp(26px,4.5vw,80px) 44px}
header,main{max-width:964px;margin:auto}
header{justify-content:space-between;gap:12px;min-height:80px;padding:16px 0}
header .page-id{display:flex;align-items:center;gap:9px;font-size:14px;font-weight:550;color:#495e77}
.hdr-actions,.row-actions{gap:10px;flex-wrap:wrap}
.hdr-actions{justify-content:flex-end}
.status-wrap{gap:6px;color:var(--muted);font-size:13px;margin-right:10px;overflow-wrap:anywhere}
.status-wrap:has(.err),.status-wrap:has(.err) svg,.field-err,.library-status.err{color:var(--danger)}
.status-wrap svg{color:#169271}
.status-wrap:has(.err) svg,.status-wrap:has(.busy) svg{display:none}
#btn-locale{border:none;background:transparent;padding:6px;color:#3f5875}
#btn-locale:hover{color:var(--accent)}
#btn-reset-all{min-height:34px}
.page-heading{position:relative;overflow:hidden;border-radius:18px;min-height:140px;padding:26px 30px;background:linear-gradient(106deg,#e6f3ff 0%,#e0f1ff 52%,#c8e6ff 100%);border:1px solid #cfe7fd;isolation:isolate}
.page-heading>div{max-width:calc(100% - 236px)}
.page-heading h2{color:#102f56}
.page-badge>g,.page-heading:not([data-page=general]) .cursor-art{display:none}
[data-page=browser] .web-art,[data-page=tools] .book-art,[data-page=failsafe] .safety-art{display:block}
.workspace-art{position:absolute;right:2.5%;width:286px;z-index:-1}
.section-note{color:#4a6583;margin:7px 0 0;line-height:1.6}
.section-heading{font-size:15px;font-weight:650;letter-spacing:-.01em;margin:24px 1px 10px;justify-content:space-between;gap:10px}
.advanced-bar{flex-wrap:wrap;gap:12px;margin-bottom:23px}
.advanced-bar cu-editor{flex:1 1 220px}
.advanced-bar cu-picker{flex:0 1 245px}
#settings-content:not(.simple) .section-note{margin-bottom:18px}
.card{background:white;border-radius:16px;border:1px solid var(--line);box-shadow:var(--shadow);padding:0 24px;margin-bottom:16px}
.extra,.library{padding-block:22px}
.extra>p+cu-button{margin-top:12px}
.row-actions{margin-top:12px}
.extra .row-actions:first-child{margin:0}
.field-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(150px,32%) auto;gap:0 15px;align-items:center;padding:18px 0}
.field-row+.field-row{border-top:1px solid #e9eef5}
.simple .field-row{grid-template-columns:40px minmax(0,1fr) minmax(145px,28%);padding:20px 0;min-height:88px}
.simple .field-row:has(cu-switch){grid-template-columns:40px minmax(0,1fr) auto}
.glyph{display:grid;place-items:center;border-radius:12px;background:#eaf4ff;width:40px;height:40px;color:#207cdf}
.glyph svg{width:21px;height:21px}
[data-path^="browser."] .glyph{color:#168691;background:#e3f7f7}
[data-path^="overlay."] .glyph,[data-path^="learning."] .glyph{color:#6956c6;background:#f0eeff}
.field-row strong{font-weight:600;overflow-wrap:anywhere;font-size:14px}
.simple strong{font-size:15px}
.simple .field-help{font-size:13.5px}
.field-key{font:12px/1.55 Consolas,monospace;overflow-wrap:anywhere;color:var(--muted);margin-top:2px}
.field-help{font-size:13px;line-height:1.55;color:var(--muted);margin-top:4px;overflow-wrap:anywhere}
.field-err{grid-column:1/-1;font-size:13px;overflow-wrap:anywhere;margin-top:7px}
.field-row:has(.field-err:not(:empty)) :is(cu-editor,cu-picker){border-color:var(--danger)}
.field-row.tool-list{grid-template-columns:minmax(0,1fr) auto}
.simple .field-row.tool-list{grid-template-columns:40px minmax(0,1fr)}
.tool-list cu-editor{grid-column:1/-1;grid-row:2;margin-top:12px;font:14px/1.6 Consolas,monospace}
.field-row[data-path="indicator.text"]{grid-template-columns:minmax(140px,.7fr) minmax(0,1.6fr) auto}
.preview-stage{position:relative;height:180px;border:1px solid var(--line);border-radius:10px;background:radial-gradient(#cfdded 1px,transparent 1px) 0 0/15px 15px,#f1f6fc;overflow:hidden;margin:12px 0}
.preview-box{position:absolute;border:2px solid var(--accent);background:var(--soft);border-radius:8px;padding:8px;font-size:12px;max-width:90%}

.learning-lead,.stat-bar{gap:14px;flex-wrap:wrap;justify-content:space-between}
.learning-lead .section-heading{margin:0}
.stat-bar{margin:16px 0;display:grid;grid-template-columns:1fr 1fr 1.5fr;border-radius:10px;background:#f4f8fd;padding:15px 18px}
.stat-bar>div{display:grid;gap:3px;color:var(--muted);font-size:12px}
.stat-bar strong{font-size:16px;color:var(--fg);overflow-wrap:anywhere}
.stat-bar>div+div{border-left:1px solid #dce7f3;padding-left:18px}
.learning-hint{line-height:1.7;color:var(--muted);font-size:13px}
.learning-hint.warn{color:#8c5208}
.link{color:var(--accent);padding:2px;border:0;background:none;min-height:28px}
.library{overflow-wrap:anywhere}
.library-bar{display:flex;align-items:center;gap:9px;flex-wrap:wrap;justify-content:space-between}
.library h3{flex:1 1 150px}
.library p{line-height:1.65;margin:8px 0}
.library-meta{color:var(--muted);font-size:13px;margin:6px 0}
.library-status{font-size:14px;scroll-margin-top:24px}
.library-status.ok{color:var(--ok)}
.library-list{margin-top:20px}
.library-list>p:only-child{padding:48px 20px;background:#f6faff;border:1px dashed #c8d9ec;color:#5b7290;border-radius:13px;text-align:center}
.library-item{padding:20px 0;border-top:1px solid var(--line)}
.library-item:last-child{padding-bottom:0}
.library .pill{display:inline-block;border-radius:7px;padding:3px 8px;font-size:12px;background:var(--bg)}
.library .pill.on{background:#e7f6ee;color:#15603a}
.library .pill.warn{background:#fff2db;color:#85480c}
.library-field{display:grid;gap:6px;margin:14px 0}
.library-detail:not(:empty){margin-top:15px;padding:3px 18px 18px;background:var(--bg);border-radius:12px}
.library pre{white-space:pre-wrap;background:var(--card);overflow-wrap:anywhere}
.library ol{padding-left:22px;line-height:1.6;margin:8px 0}
.library li::marker{color:var(--muted)}
@media(max-width:1000px){
  :root{--side:215px}
  .sidebar{padding-inline:12px}
  .brand{gap:8px}
  .brand h1{font-size:15px}
  .layout{padding-inline:25px}
  .workspace-art{right:0;width:235px}
  .page-heading>div{max-width:calc(100% - 196px)}
}
@media(max-width:820px){
  .sidebar{display:block;position:static;width:100%;padding:16px 19px 10px;border-width:0 0 1px;border-style:solid;border-color:var(--line)}
  .brand{padding:0 0 12px}
  .brand svg{width:30px;height:30px}
  .brand h1{font-size:16px}
  .brand p,.nav-group,.edition,nav cu-button.active:after,header .page-id{display:none}
  nav{display:grid;grid-template-columns:repeat(4,1fr);gap:3px}
  nav cu-button{padding:7px;gap:7px;justify-content:flex-start;margin:0;font-size:13px}
  .layout{margin:0;padding-inline:19px}
  header{min-height:58px;justify-content:flex-end;padding-block:9px}
  .hdr-actions{width:100%}
  .status-wrap{margin-right:auto}
}
@media(max-width:620px){
  .sidebar{padding:14px 12px 10px}
  .brand{padding-left:4px}
  .layout{padding-inline:13px}
  nav cu-button{flex-direction:column;align-items:center;text-align:center;gap:5px;font-size:12px;line-height:1.3;padding:8px 2px;overflow-wrap:anywhere}
  nav svg{width:18px;height:18px}
  .hdr-actions{gap:6px}
  .status-wrap{font-size:12px}
  .page-heading{padding:20px;min-height:112px;border-radius:14px}
  .page-heading>div{max-width:80%}
  .workspace-art{width:135px;right:-30px;top:3px}
  .section-note{font-size:13px}
  .section-heading{margin-top:18px}
  h2{font-size:22px}
  .card{padding-inline:16px;border-radius:13px}
  .field-row,.field-row.tool-list,.field-row[data-path="indicator.text"]{grid-template-columns:minmax(0,1fr) auto;padding:16px 0;gap:10px}
  .field-row>cu-button{grid-column:2;grid-row:1}
  .field-row>cu-editor,.field-row>cu-picker{grid-column:1/-1}
  .field-row:has(cu-switch)>cu-button{grid-column:1;grid-row:2;justify-self:start}
  .simple .field-row,.simple .field-row.tool-list,.simple .field-row:has(cu-switch){grid-template-columns:32px minmax(0,1fr) auto;gap:10px;padding:16px 0;min-height:76px}
  .simple .field-row>cu-picker,.simple .field-row>cu-editor{grid-column:1/-1}
  .simple strong{font-size:14px}
  .glyph{width:32px;height:32px;border-radius:9px}
  .glyph svg{width:18px;height:18px}
  .tool-list cu-editor{margin:0}
  .field-help,.simple .field-help{font-size:13px}
  .advanced-bar cu-picker{flex-grow:1}
  .stat-bar{grid-template-columns:1fr 1fr;padding:14px}
  .stat-bar>div:last-child{grid-column:1/-1;border:0;padding:0}
}
@media(max-width:420px){.workspace-art{display:none}.page-heading>div{max-width:none}}
@media(prefers-reduced-motion:reduce){*,*:after{transition:none!important}}
@media(forced-colors:active){
  cu-switch{border:1px solid ButtonText}
  cu-switch:after{background:ButtonText;forced-color-adjust:none;top:2px}
  .active,[aria-selected=true],.highlight{outline:2px solid Highlight;outline-offset:-2px}
}
`;
