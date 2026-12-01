const css = `
*{box-sizing:border-box}body{margin:0;background:#f5f6fa;color:#15152a;font:18px system-ui}
main{min-height:100vh;background:#f5f6fa}
header{min-height:440px;padding:70px clamp(24px,12vw,180px);display:grid;align-content:center}
h1{font-size:clamp(45px,8vw,100px);line-height:1.01;letter-spacing:-.05em;margin:8px 0 26px;max-width:12ch}
button{width:max-content;border:0;border-radius:12px;background:#161536;color:white;font:700 22px system-ui;padding:17px 26px}
p{max-width:44ch}section{padding:32px clamp(24px,12vw,180px)}
[hidden]{display:none!important}
`;

function document(body: string, style = "", script = "", favicon = "data:,"): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Pivoi fixture</title><link rel="icon" href="${favicon}"><style>${css}${style}</style></head><body>${body}${script ? `<script>${script}</script>` : ""}</body></html>`;
}

function clean(): string {
  return document(`<main><header><h1 id="hero-title">A better first look</h1><button id="hero-cta">Get started</button></header>
  <section><p>Fresh tools for a calm and focused workspace.</p><img width="260" height="130"
  style="aspect-ratio:2/1;max-width:100%" alt="" src="/asset/reserved.svg"></section></main>`,
  `#hero-title{max-width:none;white-space:nowrap}`);
}

function focalShift(): string {
  return document(`<main><header><h1 id="hero-title" hidden>A better first look</h1></header>
  <section><p>A focused workspace for your next project.</p></section><section><p>Start with the essentials.</p></section></main>`,
  `header{min-height:460px;background:#fafaff}section{border-top:1px solid #dfe2eb;min-height:190px}
  #promo-banner{height:140px;background:#b50020;color:#fff;font-size:50px;font-weight:900;
    display:flex;align-items:center;justify-content:center;text-align:center}`,
  `setTimeout(()=>{document.querySelector("#hero-title").hidden=false},200);
    setTimeout(()=>{const promo=document.createElement("div");promo.id="promo-banner";
    promo.setAttribute("role","banner");promo.textContent="FLASH SALE TODAY";
    document.querySelector("main").prepend(promo)},650);`);
}

function belowFold(): string {
  return document(`<main><header><h1 id="hero-title">Build with focus</h1><button id="hero-cta">Get started</button></header>
  <div id="edge">Edition 01</div><section id="off"><div id="spacer"></div><p id="footer-item">Offscreen details</p></section></main>`,
  `#off{position:absolute;top:2400px;width:100%}#edge{position:absolute;top:96vh;width:100%;height:15px;color:#737883;font-size:11px}`,
  `setTimeout(()=>{document.querySelector("#spacer").style.height="200px";
    document.querySelector("#edge").style.marginTop="3px"},650);`);
}

function fontFlash(): string {
  return document(`<main><header><h1 id="font-title">WIDE WORK FOR WEB</h1><button id="hero-cta">Read more</button></header>
  <section><p>Watch the heading settle as the display font arrives.</p></section></main>`,
  `@font-face{font-family:PivoiFixture;src:url("/asset/fixture.ttf?delayMs=550") format("truetype");font-display:swap}
  #font-title{font-family:PivoiFixture,Arial,sans-serif;font-size:80px;line-height:1.12;width:min(80vw,890px);max-width:none}`);
}

function skeleton(): string {
  return document(`<main id="surface"><section id="skeleton" aria-busy="true"><i data-skeleton></i><i data-skeleton></i><i data-skeleton></i></section></main>`,
  `#skeleton{display:grid;grid-template-columns:repeat(3,1fr);gap:28px;padding:55px}
  #skeleton i{height:480px;background:repeating-linear-gradient(0deg,#e0e3eb 0 31px,#f5f6fa 31px 57px);border:2px solid #d5d9e4;border-radius:15px}
  #billboard{height:370px;background:#28124f;color:#ffdb38;padding:48px;font:900 90px system-ui}
  #details{display:grid;grid-template-columns:1fr 1fr;padding:36px;gap:60px}`,
  `setTimeout(()=>{document.querySelector("#surface").innerHTML='<section id="billboard" role="banner">Make a bold start</section><section id="details"><p>Explore the details</p><p>Find your next project</p></section>'},700);`);
}

function cornerMotion(): string {
  return document(`<main><header><h1 id="hero-title">Stay in focus</h1><button id="hero-cta">Read more</button></header></main>`,
  `#help-bubble{position:fixed;bottom:24px;right:24px;background:#ef0060;color:white;box-shadow:0 0 0 8px #fbf10b;
  width:168px;height:140px;padding:12px;border-radius:44%;animation:flash .18s steps(2) 4}
  #help-bubble i{display:block;margin:9px auto;width:54px;height:54px;border:9px dashed #fff;border-right-color:#080018;border-radius:50%;animation:spin .22s linear 3}
  @keyframes spin{to{transform:rotate(360deg)}} @keyframes flash{50%{background:#000625;color:#fff517}}`,
  `setTimeout(()=>{const help=document.createElement("button");help.id="help-bubble";
  help.innerHTML='<i aria-hidden="true"></i>Chat now';document.body.append(help)},850);`);
}

function hydration(): string {
  return document(`<main><header><button id="buy-now" hidden>Buy now</button></header></main>`,
  `#buy-now{width:min(58vw,680px);height:210px;background:#26005f;color:#ffff18;font-size:82px}`,
  `setTimeout(()=>{document.querySelector("#buy-now").hidden=false},180);
    setTimeout(()=>{const task=document.createElement("script");task.src="/asset/block.js";document.body.append(task)},280);`);
}

function chaos(): string {
  return document(`<main><header><h1 id="hero-title">Still here</h1><button id="hero-cta">View health</button>
  <img width="30" height="30" src="/asset/failed?status=404"><img width="30" height="30" src="/asset/failed?status=500"></header>
  <div id="noise"></div></main>`,
  `#noise{position:absolute;top:2400px;height:80px;overflow:hidden;contain:strict}`,
  `setInterval(()=>{const noise=document.querySelector("#noise");
    if(noise.childElementCount>1200)noise.replaceChildren();
    const group=document.createDocumentFragment();for(let i=0;i<300;i++)group.append(document.createElement("span"));noise.append(group)},50);`);
}

function sectionDiscontinuity(): string {
  return document(`<main><section id="sec-a"><h1>Overview</h1></section><section id="sec-b"><p>Pricing summary</p></section>
  <section id="sec-c"><p>Customer notes</p></section><section id="sec-d"><p>Next steps</p></section></main>`,
  `main{padding:16px 48px}section{padding:14px 24px;height:76px;margin-bottom:12px;background:#f5f6fa;border:1px solid #d5d9e4}
  h1{font-size:32px;margin:0}p{margin:0}`,
  `setTimeout(()=>{document.querySelector("#sec-b").style.background="#b50020";
    document.querySelector("#sec-b").style.color="#ffffff";
    document.querySelector("#sec-c").style.marginBottom="180px"},350);`);
}

const diagnosticCta = '<button id="primary-cta">Start now</button>';
const diagnosticStyle = 'main{padding:80px 0}#primary-cta{display:block;margin:25px auto;width:420px;height:120px;font-size:56px}';

function unsizedHero(): string {
  return document(`<main><img id="hero-image" alt="" src="/asset/reserved.svg?delayMs=250">${diagnosticCta}</main>`,
    diagnosticStyle + '#hero-image{display:block;width:480px;margin:auto}');
}

function injectedBanner(): string {
  return document(`<main>${diagnosticCta}</main>`, diagnosticStyle +
    '#primary-cta{width:740px;height:170px;margin:185px auto 25px}#promo-banner{height:240px;background:#a80030;color:white;font:900 68px system-ui;text-align:center}',
    `setTimeout(()=>{const banner=document.createElement("aside");banner.id="promo-banner";banner.setAttribute("role","banner");
      banner.textContent="FLASH SALE TODAY";document.querySelector("main").prepend(banner)},300);`);
}

function longTask(): string {
  return document(`<main><button id="primary-cta" data-pivoi-unhydrated>Start now</button></main>`, diagnosticStyle,
    `setTimeout(()=>{const stop=performance.now()+350;while(performance.now()<stop){}
      const button=document.querySelector("#primary-cta");button.addEventListener("click",()=>{});button.removeAttribute("data-pivoi-unhydrated");
      button.textContent="Start now →"},300);`);
}

export const fixtures: Readonly<Record<string, () => string>> = {
  "01-clean-baseline": clean,
  "02-focal-cls-hijack": focalShift,
  "03-below-fold-cls-noise": belowFold,
  "04-fout-font-flash": fontFlash,
  "05-skeleton-morph-mismatch": skeleton,
  "06-corner-motion-magnet": cornerMotion,
  "07-dead-gaze-unhydrated": hydration,
  "08-chaos-resilience": chaos,
  "09-rapid-first-paint": () => document('<main><header><h1 id="hero-title">First paint</h1></header></main>', "",
    `requestAnimationFrame(()=>{document.querySelector("h1").style.color="#162655";document.body.append(document.createElement("hr"))})`),
  "10-section-discontinuity": sectionDiscontinuity,
  "11-offline-audit-replay": () => document(`<main><header><h1 id="replay-headline">The first edition</h1>
    <button id="replay-cta">See the highlights</button></header></main>`, "",
    `setTimeout(()=>{document.querySelector("#replay-headline").textContent="The evening edition"},350)`, "/asset/reserved.svg"),
  "12-portrait-filmstrip": () => document(`<main><h1>Product preview</h1>
    <svg role="img" aria-label="Blue swatch" width="150" height="150"><rect width="150" height="150" fill="blue"/></svg></main>`,
     `main{padding:100px 30px}h1{font-size:34px}`),
  "13-loading-overlay": () => document(`<main><h1 id="hud">Scene HUD</h1>
    <div class="preloader"><strong>Loading scene</strong></div><span role="progressbar">HUD meter</span></main>`,
    `.preloader{position:fixed;inset:0;display:grid;place-items:center;background:#112b42;color:white;z-index:2}
     .preloader strong{animation:sway .5s linear 8 alternate}
     .playing h1{animation:sway .5s linear infinite alternate}@keyframes sway{to{transform:translateX(90px)}}`,
    `setTimeout(()=>{document.querySelector(".preloader").hidden=true;document.body.className="playing"},8500)`),
  "14-device-cold-starts": () => document(`<main><header><h1 id="device"></h1></header></main>`, "",
    `const fresh=!localStorage.getItem("visited");localStorage.setItem("visited","yes");
     const mobile=navigator.maxTouchPoints>0 && /Mobile/.test(navigator.userAgent) && matchMedia("(pointer: coarse)").matches;
     document.querySelector("h1").textContent=(fresh?"Cold ":"Warm ")+(mobile?"touch HUD":"desktop HUD");`),
  "15-always-animating": () => document(`<main><header><h1>Motion never stops</h1><div id="orbit"></div></header></main>`,
    `#orbit{width:160px;height:100px;background:#ba184f;border-radius:24px;will-change:transform;
       animation:orbit .7s linear infinite alternate}
     @keyframes orbit{to{transform:translateX(280px)}}`),
  "16-stalled-image": () => document(`<main><header><h1 id="stalled-image-hero">Ready without the image</h1>
    <img width="100" height="100" alt="" src="/asset/stalled.png"></header></main>`),
  "18-unsized-hero-image": unsizedHero,
  "19-injected-top-banner": injectedBanner,
  "20-long-task-dead-gaze": longTask,
  "17-delayed-stylesheet": () => document(`<main><header><h1 id="slow-hero">Worth waiting for</h1></header></main>`)
    .replace("</head>", '<link rel="stylesheet" href="/asset/delayed.css"></head>'),
};
