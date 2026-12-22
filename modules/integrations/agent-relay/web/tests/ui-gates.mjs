#!/usr/bin/env node
// S0 UI gates: one command, zero npm deps, real Chromium via CDP.
//
//   nix-shell -p chromium --run "node web/tests/ui-gates.mjs --base http://127.0.0.1:7821 --out /tmp/relay-ui-gates/S0"
//
// Prints one line per gate per width (<width> <gate> PASS|FAIL|N/A <detail>) and a summary table.
// Exit 1 when any gate FAILs. G17 (config/login) reports N/A until S2/S4 implements those routes.
// Only the fixture is written to (POST /__fixture/send); the live 7810 is read-only and is used
// only as a negative control (G1@390, G7, G9 must FAIL there, or the harness is vacuous).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function parseArgs(argv) {
  const out = { base: "http://127.0.0.1:7821", out: "/tmp/relay-ui-gates", widths: "390x844,820x1180,1440x900", gate: null, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[i + 1];
    if (a.startsWith("--base")) { out.base = v; if (!a.includes("=")) i++; }
    else if (a.startsWith("--out")) { out.out = v; if (!a.includes("=")) i++; }
    else if (a.startsWith("--widths")) { out.widths = v; if (!a.includes("=")) i++; }
    else if (a.startsWith("--gate")) { out.gate = v; if (!a.includes("=")) i++; }
    else if (a === "--quiet") out.quiet = true;
    else if (a === "--help" || a === "-h") { console.log("usage: ui-gates.mjs [--base URL] [--out DIR] [--widths 390x844,820x1180,1440x900] [--gate G7] [--quiet]"); process.exit(0); }
  }
  return out;
}

const A = parseArgs(process.argv.slice(2));
const BASE = A.base.replace(/\/$/, "");
const ONLY = A.gate ? new Set(A.gate.split(",").map((s) => s.trim().toUpperCase())) : null;
const WIDTHS = A.widths.split(",").map((s) => { const [w, h] = s.split("x").map(Number); return { w, h }; });
const CHROME = process.env.CHROME || "chromium";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- CDP ----------
class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = new Map();
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) { const { res, rej } = this.pending.get(m.id); this.pending.delete(m.id); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result); return; }
      const hs = this.handlers.get(m.method); if (hs) for (const h of hs) h(m.params);
    });
  }
  send(method, params = {}, sessionId) {
    return new Promise((res, rej) => { const id = ++this.id; this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); });
  }
  on(method, fn) { if (!this.handlers.has(method)) this.handlers.set(method, []); this.handlers.get(method).push(fn); }
}

async function launch() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "relay-ui-gates-chrome-"));
  const proc = spawn(CHROME, [
    "--headless=new", "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage",
    "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
    "--window-size=1440,900", "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let wsUrl = null; let log = "";
  const deadline = Date.now() + 30000;
  await new Promise((resolve, reject) => {
    proc.stderr.on("data", (d) => { log += d.toString(); const m = log.match(/DevTools listening on (ws:\/\/\S+)/); if (m && !wsUrl) { wsUrl = m[1]; resolve(); } });
    proc.once("exit", (code) => reject(new Error(`chromium exited ${code}\n${log.slice(-800)}`)));
    const t = setInterval(() => { if (Date.now() > deadline) { clearInterval(t); reject(new Error("no devtools url\n" + log.slice(-800))); } }, 100);
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.addEventListener("open", r, { once: true }); ws.addEventListener("error", j, { once: true }); });
  const cdp = new CDP(ws);
  const { targetInfos } = await cdp.send("Target.getTargets");
  const target = targetInfos.find((t) => t.type === "page") || { targetId: (await cdp.send("Target.createTarget", { url: "about:blank" })).targetId };
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
  const S = (m, p) => cdp.send(m, p, sessionId);
  await S("Page.enable"); await S("Runtime.enable"); await S("DOM.enable"); await S("Log.enable");
  await S("Emulation.setFocusEmulationEnabled", { enabled: true });
  // A Notification stub for G14; harmless elsewhere.
  await S("Page.addScriptToEvaluateOnNewDocument", { source: `window.__notes=[];(()=>{class N{constructor(t,o){window.__notes.push(Object.assign({title:t},o||{}))}static permission="granted";static requestPermission(){return Promise.resolve("granted")}}Object.defineProperty(window,"Notification",{value:N,configurable:true})})();` });
  return { proc, ws, cdp, S, profile, close: async () => { try { ws.close(); } catch {} try { proc.kill("SIGKILL"); } catch {} await new Promise((r) => { if (proc.exitCode !== null) return r(); proc.once("exit", r); setTimeout(r, 1500); }); for (let i = 0; i < 5; i++) { try { fs.rmSync(profile, { recursive: true, force: true }); if (!fs.existsSync(profile)) break; } catch {} await sleep(100); } } };
}

// ---------- page helpers ----------
const LIB = String.raw`
const R = (el) => el.getBoundingClientRect();
const vis = (el) => { if (!el || !el.isConnected) return false; const r = R(el); if (r.width < 1 || r.height < 1) return false; const s = getComputedStyle(el); return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.01; };
const nm = (el) => ((el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent || "").trim().replace(/\s+/g, " ")).slice(0, 80);
const INTER = 'button,[role=button],a[href],input,select,textarea,[tabindex]:not([tabindex="-1"]),[role=option],[role=menuitem],[role=menuitemradio],[role=tab],[role=checkbox],[role=switch],[role=link],summary';
const inter = () => [...document.querySelectorAll(INTER)].filter(vis);
const boxOf = (el) => { const r = R(el); if (["input", "select", "textarea"].includes(el.tagName.toLowerCase()) && el.closest("label")) { const lr = R(el.closest("label")); if (lr.width > r.width || lr.height > r.height) return lr; } return r; };
const cvs = document.createElement("canvas"); cvs.width = cvs.height = 1; const cctx = cvs.getContext("2d", { willReadFrequently: true });
const parse = (c) => { cctx.clearRect(0, 0, 1, 1); cctx.fillStyle = "#000"; cctx.fillStyle = String(c); cctx.fillRect(0, 0, 1, 1); const d = cctx.getImageData(0, 0, 1, 1).data; return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 }; };
const blend = (f, b) => ({ r: f.r * f.a + b.r * (1 - f.a), g: f.g * f.a + b.g * (1 - f.a), b: f.b * f.a + b.b * (1 - f.a), a: 1 });
const bgOf = (el) => { const chain = []; let cur = el; while (cur) { chain.push(cur); cur = cur.parentElement; } cctx.clearRect(0, 0, 1, 1); cctx.fillStyle = "#ffffff"; cctx.fillRect(0, 0, 1, 1); for (const n of chain.reverse()) { const c = getComputedStyle(n).backgroundColor; if (c && c !== "rgba(0, 0, 0, 0)" && c !== "transparent") { cctx.fillStyle = c; cctx.fillRect(0, 0, 1, 1); } } const d = cctx.getImageData(0, 0, 1, 1).data; return { r: d[0], g: d[1], b: d[2], a: 1 }; };
const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const textLeaves = () => [...document.querySelectorAll("body *")].filter((el) => { if (!vis(el) || el.closest("script,style,noscript")) return false; const own = [...el.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim().length > 1); if (!own.length) return false; return ![...el.children].some((c) => [...c.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 1)); });
const heads = () => [...document.querySelectorAll("h1,h2,h3,h4,h5,h6")];
const mainEl = () => document.querySelector("main,[role=main]");
const logEl = () => document.querySelector('[role=log],[aria-live="polite"],[aria-live="assertive"]');
const dialogEl = () => [...document.querySelectorAll('[role=dialog],[role=alertdialog]')].filter(vis)[0] || null;
const scrollBox = () => { const cands = [...document.querySelectorAll("main div,main section,main,[role=log]")].filter((el) => { const s = getComputedStyle(el); return /(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 4; }); return cands.sort((a, b) => b.scrollHeight - a.scrollHeight)[0] || null; };
const active = () => document.activeElement;
const onScreen = (el) => { if (!el || !el.isConnected || !vis(el)) return false; const r = R(el); return r.width >= 1 && r.height >= 1 && r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight; };
const lmState = (el) => { if (!el) return "missing"; if (!vis(el)) return "hidden"; if (!onScreen(el)) return "offscreen"; const txt = (el.textContent || "").trim(); const kids = [...el.querySelectorAll("button,a[href],[role=option],input,select,textarea,[tabindex]")].filter(vis).length; return (txt.length || kids) ? "ok" : "empty"; };
`;

function makePage(S) {
  const evBody = async (stmts) => {
    const r = await S("Runtime.evaluate", { expression: `(async()=>{${LIB}\n${stmts}\n})()`, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || "evaluate failed");
    return r.result.value;
  };
  const ev = (expr) => evBody(`return (${expr});`);
  const waitFor = async (expr, timeout = 3000, step = 60) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) { try { if (await ev(expr)) return true; } catch {} await sleep(step); }
    return false;
  };
  const mouse = async (x, y, button = "left") => {
    await S("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await S("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: 1 });
    await S("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: 1 });
  };
  const centerOf = (expr) => ev(`(()=>{const el=${expr}; if(!el) return null; el.scrollIntoView({block:"center",inline:"center"}); const r=R(el); return {x:r.left+r.width/2,y:r.top+r.height/2,w:r.width,h:r.height};})()`);
  const clickExpr = async (expr) => { const c = await centerOf(expr); if (!c) return null; await mouse(c.x, c.y); return c; };
  const clickText = async (re, sel = "button,[role=button],[role=menuitem],[role=menuitemradio],[role=option],a[href],label") => {
    const c = await ev(`(()=>{const re=new RegExp(${JSON.stringify(re)},"i"); const el=[...document.querySelectorAll(${JSON.stringify(sel)})].filter(vis).find(e=>re.test(nm(e))); if(!el) return null; el.setAttribute("data-gate-target","1"); el.scrollIntoView({block:"center",inline:"center"}); const r=R(el); return {x:r.left+r.width/2,y:r.top+r.height/2,w:r.width,h:r.height};})()`);
    if (!c) return null; await mouse(c.x, c.y); return c;
  };
  // Phone navigation lives in a left drawer. Gates that act on sidebar rows must open it
  // first, and re-open it after an Escape that may have closed the drawer.
  const drawerOpen = () => ev(`(()=>{const d=dialogEl(); const n=document.querySelector('nav[aria-label="Conversations"]'); return !!(d&&n&&vis(n)&&n.textContent.trim().length>0);})()`);
  const ensureDrawer = async (w) => {
    if (w.w >= 768) return true;
    if (await drawerOpen()) return true;
    if (!(await clickText("^open navigation$", "button,[role=button]"))) return false;
    await waitFor(`(()=>{const d=dialogEl(); const n=document.querySelector('nav[aria-label="Conversations"]'); return !!(d&&n&&vis(n)&&n.textContent.trim().length>0);})()`, 2500);
    await sleep(250);
    return drawerOpen();
  };
  const sidebarRowAt = (re) => ev(`(()=>{const n=document.querySelector('nav[aria-label="Conversations"]'); if(!n||!vis(n)) return null; const el=[...n.querySelectorAll("[role=option],button,a[href],[role=row]")].filter(vis).find((e)=>new RegExp(${JSON.stringify(re)},"i").test(nm(e))); if(!el) return null; el.scrollIntoView({block:"center"}); const r=R(el); return {x:r.left+r.width/2,y:r.top+r.height/2};})()`);
  const focusSidebarRow = (re) => evBody(`const n=document.querySelector('nav[aria-label="Conversations"]'); if(!n) return false; const el=[...n.querySelectorAll("[role=option],button,a[href],[role=row]")].filter(vis).find((e)=>new RegExp(${JSON.stringify(re)},"i").test(nm(e))); if(!el) return false; el.focus(); return true;`);
  const openSidebarRowMenu = async (re, w) => {
    if (!(await ensureDrawer(w))) return { ok: false, why: "drawer" };
    const row = await sidebarRowAt(re);
    if (!row) return { ok: false, why: "row" };
    if (w.w < 768) {
      if (!(await focusSidebarRow(re))) return { ok: false, why: "focus" };
      await press("ContextMenu"); await sleep(350);
    } else {
      await mouse(row.x, row.y, "right"); await sleep(350);
    }
    const open = await waitFor(`[...document.querySelectorAll('[role=menuitem],[role=menuitemradio],[role=menu] [role=option]')].some((e)=>vis(e)&&/mark as read/i.test(nm(e)))`, 2000);
    if (!open) return { ok: false, why: "menu", row };
    // A menu can exist in the DOM but be painted behind a drawer. Require the first
    // item to be the topmost hit target before claiming the menu is usable.
    const topmost = await ev(`(()=>{const m=[...document.querySelectorAll('[role=menu]')].filter(vis)[0]; if(!m) return false; const it=[...m.querySelectorAll('[role=menuitem],[role=menuitemradio]')].filter(vis)[0]; if(!it) return false; const r=R(it); const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2); return !!hit&&(m.contains(hit)||it.contains(hit));})()`);
    return { ok: topmost, why: topmost ? "" : "menu-obscured", row };
  };
  const press = async (key) => {
    const map = { Tab: [9, "Tab"], Escape: [27, "Escape"], ArrowDown: [40, "ArrowDown"], Enter: [13, "Enter"], ContextMenu: [93, "ContextMenu"] };
    const [code, k] = map[key] || [0, key];
    await S("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code: k, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code });
    await S("Input.dispatchKeyEvent", { type: "keyUp", key, code: k, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code });
  };
  const screenshot = async (file) => { const { data } = await S("Page.captureScreenshot", { format: "png" }); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, Buffer.from(data, "base64")); return file; };
  const navigate = async (url) => {
    await S("Page.navigate", { url });
    const end = Date.now() + 25000;
    while (Date.now() < end) { try { if (await ev(`document.readyState === "complete"`)) break; } catch {} await sleep(100); }
    await waitFor(`!!document.querySelector("h1") && document.querySelectorAll("button").length >= 3`, 20000);
    await sleep(400);
  };
  return { S, evBody, ev, waitFor, mouse, centerOf, clickExpr, clickText, press, screenshot, navigate, drawerOpen, ensureDrawer, sidebarRowAt, focusSidebarRow, openSidebarRowMenu };
}

// ---------- fixture control ----------
async function fixtureSend(body) {
  const r = await fetch(`${BASE}/__fixture/send`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(`fixture send failed ${r.status}: ${j.error || ""}`);
  return j.result;
}

// ---------- gates ----------
const GATES = [];
const gate = (id, title, fn, opts = {}) => GATES.push({ id, title, fn, ...opts });

gate("G1", "no overflow", async (p, w) => {
  const r = await p.ev(`(()=>{const de=document.documentElement,b=document.body,iw=innerWidth;
    const over=[...document.querySelectorAll("body *")].filter((el)=>{ if(!vis(el)) return false; const s=getComputedStyle(el); if(s.position==="fixed") return false; const r=R(el); return r.right>iw+1||r.left<-1; }).slice(0,6).map((el)=>el.tagName.toLowerCase()+" "+(el.getAttribute("aria-label")||String(el.className).slice(0,24))+" right="+Math.round(R(el).right));
    return {sw:de.scrollWidth,bw:b.scrollWidth,iw,over};})()`);
  const ok = r.sw <= r.iw && r.bw <= r.iw;
  return { ok, detail: `scrollWidth ${r.sw}/${r.bw} vs innerWidth ${r.iw}` + (r.over.length ? `; beyond: ${r.over.join(" | ")}` : "") };
});

gate("G2", "desktop columns", async (p) => {
  const r = await p.ev(`(()=>{const g=document.querySelector('nav[aria-label="Groups"]'),c=document.querySelector('nav[aria-label="Conversations"]'),m=mainEl(),a=document.querySelector('aside[aria-label="Members"]');
    const w=(el)=>el?Math.round(R(el).width):null; return {gw:w(g),cw:w(c),mw:w(m),aside:!!a,apos:a?getComputedStyle(a).position:null,missing:[!g&&"nav[aria-label=Groups]",!c&&"nav[aria-label=Conversations]",!m&&"main",!a&&"aside[aria-label=Members]"].filter(Boolean)};})()`);
  const ok = !r.missing.length && Math.abs(r.gw - 72) <= 2 && Math.abs(r.cw - 240) <= 8 && r.mw >= 600 && r.aside && !["fixed", "absolute"].includes(r.apos);
  return { ok, detail: r.missing.length ? `missing ${r.missing.join(", ")}` : `rail ${r.gw}, sidebar ${r.cw}, chat ${r.mw}, members ${r.aside ? r.apos : "missing"}` };
}, { widths: [1440] });

gate("G3", "tablet overlay", async (p) => {
  const base = await p.ev(`(()=>{const c=document.querySelector('nav[aria-label="Conversations"]'),m=mainEl(),a=document.querySelector('aside[aria-label="Members"]');
    const cr=c?R(c):null; return {conv:!!c,convW:c?Math.round(cr.width):0,convOn:c?cr.left>=-1&&cr.right<=innerWidth+1:false,mw:m?Math.round(R(m).width):0,asideVis:!!(a&&vis(a))};})()`);
  if (!base.conv || !base.mw) return { ok: false, detail: `missing nav[aria-label=Conversations] or main (conv=${base.conv}, chat=${base.mw})` };
  const toggle = await p.clickText("members", "button,[role=button],[aria-expanded]");
  if (!toggle) return { ok: false, detail: `sidebar ${base.convW}, chat ${base.mw}, but no members toggle` };
  const opened = await p.waitFor(`!!(()=>{const a=document.querySelector('aside[aria-label="Members"]'); return a&&vis(a)&&["fixed","absolute"].includes(getComputedStyle(a).position)})()`, 1500);
  await p.press("Escape"); await sleep(350);
  const closed = await p.ev(`(()=>{const a=document.querySelector('aside[aria-label="Members"]'); return !a||!vis(a)||!["fixed","absolute"].includes(getComputedStyle(a).position)})()`);
  const ok = base.convOn && base.convW >= 200 && base.mw >= 476 && !base.asideVis && opened && closed;
  return { ok, detail: `sidebar ${base.convW} on=${base.convOn}, chat ${base.mw}, members closed=${!base.asideVis}, toggle opens overlay=${opened}, Esc closes=${closed}` };
}, { widths: [820] });

gate("G4", "phone single pane + drawers", async (p) => {
  const base = await p.ev(`(()=>{const m=mainEl(),c=document.querySelector('nav[aria-label="Conversations"]'),a=document.querySelector('aside[aria-label="Members"]'); const off=(el)=>{ if(!el) return true; if(!vis(el)) return true; const r=R(el); return r.right<=1||r.left>=innerWidth-1; }; return {mw:m?Math.round(R(m).width):0,iw:innerWidth,leftOff:off(c),rightOff:off(a),sw:document.documentElement.scrollWidth};})()`);
  const left = await p.clickText("menu|navigation|conversations", "button,[role=button]");
  const leftOpen = left ? await p.waitFor(`!!(()=>{const c=document.querySelector('nav[aria-label="Conversations"]'); return c&&vis(c)&&R(c).left>=-1&&R(c).right<=innerWidth+1})()`, 1500) : false;
  if (left) { await p.press("Escape"); await sleep(300); }
  const right = await p.clickText("members", "button,[role=button]");
  const rightOpen = right ? await p.waitFor(`!!(()=>{const a=document.querySelector('aside[aria-label="Members"]'); return a&&vis(a)&&R(a).left>=-1&&R(a).right<=innerWidth+1})()`, 1500) : false;
  if (right) { await p.press("Escape"); await sleep(300); }
  const ok = base.mw >= base.iw - 2 && base.leftOff && base.rightOff && base.sw <= base.iw && leftOpen && rightOpen;
  return { ok, detail: `chat ${base.mw}/${base.iw}, sidebar off-canvas=${base.leftOff}, members off-canvas=${base.rightOff}, overflow=${base.sw > base.iw}, left drawer=${left ? leftOpen : "no trigger"}, right drawer=${right ? rightOpen : "no trigger"}` };
}, { widths: [390] });

gate("G5", "header height", async (p) => {
  const r = await p.ev(`(()=>{const m=mainEl(); const h=(m&&m.querySelector("header"))||document.querySelector("[role=banner]")||document.querySelector("header"); return h?{h:Math.round(R(h).height),t:nm(h).slice(0,40)}:null;})()`);
  const ok = !!r && Math.abs(r.h - 48) <= 2;
  return { ok, detail: r ? `header ${r.h}px (want 48±2) "${r.t}"` : "no header" };
});

gate("G6", "composer", async (p, w) => {
  const r = await p.ev(`(()=>{const ta=document.querySelector("main textarea,textarea,[role=textbox]"); if(!ta) return {missing:true}; const b=R(ta); const bar=ta.closest("form")||ta.parentElement; return {w:Math.round(b.width),h:Math.round(b.height),right:Math.round(b.right),iw:innerWidth,barRight:bar?Math.round(R(bar).right):null};})()`);
  if (r.missing) return { ok: false, detail: "no textarea" };
  const minW = w.w >= 820 ? 200 : 200;
  const ok = r.w >= minW && r.h <= 56 && r.right <= r.iw + 1 && (r.barRight === null || r.barRight <= r.iw + 1);
  return { ok, detail: `textarea ${r.w}x${r.h}, right ${r.right}/${r.iw}, bar right ${r.barRight}` };
});

gate("G7", "tap targets", async (p, w) => {
  const r = await p.ev(`(()=>{const list=inter().map((el)=>{const b=boxOf(el); return {n:nm(el)||el.tagName,w:Math.round(b.width),h:Math.round(b.height),tag:el.tagName.toLowerCase(),exempt:!!el.closest("[data-receipt-faces]")||(!!el.closest("a[href]")&&!!el.closest("main,[role=log]"))};}).filter((x)=>!x.exempt);
    const small24=list.filter((x)=>x.w<24||x.h<24), small44=list.filter((x)=>x.w<44||x.h<44);
    return {n:list.length,s24:small24.length,s44:small44.length,ex24:small24.slice(0,10),ex44:small44.slice(0,10)};})()`);
  const need44 = w.w < 1200;
  const ok = r.s24 === 0 && (!need44 || r.s44 === 0);
  const list = (r.s24 ? r.ex24 : need44 ? r.ex44 : []).map((x) => `${x.n.slice(0, 22)}[${x.w}x${x.h}]`).join(", ");
  return { ok, detail: `${r.n} interactive; <24px: ${r.s24}${r.s24 ? ` (${list})` : ""}; <44px: ${r.s44}${need44 ? " (required 0)" : " (only enforced <1200)"}` };
});

gate("G8", "focus ring", async (p) => {
  await p.evBody(`document.activeElement && document.activeElement.blur && document.activeElement.blur(); document.body.focus(); document.querySelectorAll("[data-gate8]").forEach((e)=>e.removeAttribute("data-gate8")); return true;`);
  const stops = [];
  for (let i = 0; i < 30; i++) {
    await p.press("Tab");
    const info = await p.evBody(`const a=document.activeElement; if(!a||a===document.body||a===document.documentElement) return {skip:true}; a.dataset.gate8=String(${i}); const s=getComputedStyle(a); return {skip:false,name:nm(a).slice(0,30),style:s.outlineStyle+"|"+s.outlineWidth+"|"+s.outlineColor+"|"+s.boxShadow};`);
    if (!info.skip) stops.push({ i, ...info });
  }
  await p.evBody(`document.activeElement && document.activeElement.blur && document.activeElement.blur(); return true;`);
  const after = await p.evBody(`const out={}; for(const el of document.querySelectorAll("[data-gate8]")){ const s=getComputedStyle(el); out[el.dataset.gate8]=s.outlineStyle+"|"+s.outlineWidth+"|"+s.outlineColor+"|"+s.boxShadow; } return out;`);
  const bad = stops.filter((s) => after[String(s.i)] === s.style).map((s) => s.name || `stop${s.i}`);
  const ok = stops.length >= 5 && bad.length === 0;
  return { ok, detail: `${stops.length} stops; no visible ring: ${bad.length}${bad.length ? ` (${bad.slice(0, 6).join(", ")})` : ""}` };
});

gate("G9", "contrast", async (p) => {
  const run = () => p.ev(`(()=>{const rows=textLeaves().map((el)=>{const s=getComputedStyle(el),bg=bgOf(el),raw=parse(s.color),fg=raw.a<1?blend(raw,bg):raw,size=parseFloat(s.fontSize),bold=Number(s.fontWeight)>=700,need=(size>=24||(bold&&size>=18.66))?3:4.5,cr=ratio(fg,bg); return {t:(el.textContent||"").trim().slice(0,28),fg:s.color,bg:"rgb("+Math.round(bg.r)+","+Math.round(bg.g)+","+Math.round(bg.b)+")",size:Math.round(size*10)/10,need,cr:Math.round(cr*100)/100};});
    const bad=rows.filter((r)=>r.cr<r.need).sort((a,b)=>a.cr-b.cr); return {n:rows.length,bad:bad.length,ex:bad.slice(0,8)};})()`);
  const a = await run();
  let b = null;
  const control = await p.ev(`(()=>{const el=[...document.querySelectorAll("button,[role=button],[role=switch]")].filter(vis).find((e)=>/theme/i.test(nm(e))); if(!el) return null; el.dataset.gate9="1"; return nm(el);})()`);
  if (control) { await p.clickExpr(`document.querySelector('[data-gate9="1"]')`); await sleep(400); b = await run(); await p.clickExpr(`document.querySelector('[data-gate9="1"]')`); await sleep(300); }
  const fmt = (x) => `${x.n} leaves, ${x.bad} under 4.5` + (x.ex.length ? ` (${x.ex.map((e) => `"${e.t}" ${e.cr}:1 ${e.fg} on ${e.bg}`).join("; ")})` : "");
  const ok = a.bad === 0 && (!b || b.bad === 0);
  return { ok, detail: (control ? `theme control "${control}": ` : "single theme: ") + fmt(a) + (b ? `; second theme: ${fmt(b)}` : "") };
});

gate("G10", "structure + names", async (p, w) => {
  const base = await p.ev(`(()=>{const hs=heads(),levels=hs.map((h)=>Number(h.tagName[1])); const skip=levels.some((l,i)=>i>0&&l-levels[i-1]>1);
    const unnamed=inter().filter((el)=>!nm(el)).map((el)=>el.tagName.toLowerCase()).slice(0,8);
    const state=(sel)=>[...document.querySelectorAll(sel)].map(lmState);
    return {h1:document.querySelectorAll("h1").length,first:levels[0]||null,skip,unnamed:unnamed.length,ex:unnamed,
      direct:{groups:state('nav[aria-label="Groups"]'),conv:state('nav[aria-label="Conversations"]'),members:state('aside[aria-label="Members"]')}};})()`);
  let groups, conv, members; const notes = [];
  if (w.w >= 1200) {
    groups = base.direct.groups.includes("ok") ? "ok" : (base.direct.groups.join(",") || "missing");
    conv = base.direct.conv.includes("ok") ? "ok" : (base.direct.conv.join(",") || "missing");
    members = base.direct.members.includes("ok") ? "ok" : (base.direct.members.join(",") || "missing");
  } else {
    // Below desktop the rail/sidebar are reached through the left drawer (phone) or stay inline (tablet).
    await p.evBody(`document.querySelectorAll("[data-gate10]").forEach((e)=>e.removeAttribute("data-gate10")); return true;`);
    const hamburger = await p.ev(`(()=>{const el=[...document.querySelectorAll("button,[role=button]")].filter(vis).find((e)=>/open navigation|^menu$|navigation/i.test(nm(e))); if(!el) return null; el.setAttribute("data-gate10","h"); return {name:nm(el)};})()`);
    if (hamburger) {
      await p.clickExpr(`document.querySelector('[data-gate10="h"]')`);
      const opened = await p.waitFor(`!!(()=>{const d=[...document.querySelectorAll('[role=dialog],[role=alertdialog]')].filter(vis).find((d)=>d.querySelector('nav[aria-label="Groups"]')||d.querySelector('nav[aria-label="Conversations"]')); return !!d && lmState(d.querySelector('nav[aria-label="Groups"]'))==="ok" && lmState(d.querySelector('nav[aria-label="Conversations"]'))==="ok";})()`, 2000);
      const d = await p.ev(`(()=>{const ds=[...document.querySelectorAll('[role=dialog],[role=alertdialog]')].filter(vis); const d=ds.find((d)=>d.querySelector('nav[aria-label="Groups"]')||d.querySelector('nav[aria-label="Conversations"]')); return {dialogs:ds.length,groups:d?lmState(d.querySelector('nav[aria-label="Groups"]')):"missing",conv:d?lmState(d.querySelector('nav[aria-label="Conversations"]')):"missing"};})()`);
      groups = opened ? "ok" : `drawer:${d.groups}`;
      conv = opened ? "ok" : `drawer:${d.conv}`;
      notes.push(`left=${hamburger.name}:open=${opened}`);
      await p.press("Escape"); await sleep(350);
    } else {
      groups = base.direct.groups.includes("ok") ? "ok" : (base.direct.groups.join(",") || "missing");
      conv = base.direct.conv.includes("ok") ? "ok" : (base.direct.conv.join(",") || "missing");
      notes.push("left=inline");
    }
    // Members: open the members toggle/drawer and require a visible, non-empty aside.
    const memTrigger = await p.clickText("^members$|members", "button,[role=button]");
    if (!memTrigger) {
      members = "no members toggle";
    } else {
      const opened = await p.waitFor(`[...document.querySelectorAll('aside[aria-label="Members"]')].some((el)=>lmState(el)==="ok")`, 2000);
      const st = await p.ev(`(()=>{const els=[...document.querySelectorAll('aside[aria-label="Members"]')]; return {states:els.map(lmState)};})()`);
      members = opened ? "ok" : `drawer:${st.states.join(",") || "missing"}`;
      notes.push(`members=${opened ? "open" : st.states.join(",") || "missing"}`);
      await p.press("Escape"); await sleep(350);
    }
  }
  const ok = base.h1 === 1 && base.first === 1 && !base.skip && groups === "ok" && conv === "ok" && members === "ok" && base.unnamed === 0;
  return { ok, detail: `h1=${base.h1} first=${base.first} skip=${base.skip} unnamed=${base.unnamed}${base.unnamed ? ` (${base.ex.join(",")})` : ""}; landmarks groups=${groups} conv=${conv} members=${members}${notes.length ? ` [${notes.join(" ")}]` : ""}` };
});

gate("G11", "live update", async (p, w) => {
  const stamp = `G11-${w.w}-${Date.now().toString(36)}`;
  const agents = { 390: "a0002", 820: "a0003", 1440: "a0005" };
  try { await fixtureSend({ agent: agents[w.w] || "a0002", to: "#all@fixture-group", text: `${stamp} live update` }); }
  catch (e) { return { ok: false, detail: `fixture send failed: ${e.message}` }; }
  const seen = await p.waitFor(`document.body.textContent.includes(${JSON.stringify(stamp)})`, 2000);
  const inLog = await p.ev(`(()=>{const l=logEl(); return !!(l&&l.textContent.includes(${JSON.stringify(stamp)}))})()`);
  return { ok: seen && inLog, detail: `visible in 2s=${seen}, inside role=log/aria-live=${inLog}` };
}, { hard: true });

gate("G12", "dialogs", async (p, w) => {
  const markTrigger = () => p.evBody(`const t=document.querySelector("[data-gate-target]"); if(t){t.dataset.gate12="trigger"; t.removeAttribute("data-gate-target");} return true;`);
  const clearMarks = () => p.evBody(`document.querySelectorAll("[data-gate-target]").forEach((e)=>e.removeAttribute("data-gate-target")); return true;`);
  // Menu-opened dialogs: the clicked menuitem unmounts with the menu, so the focus-back
  // target has to be the persistent ... trigger that opened the menu.
  const openFromMenu = async (itemRe) => {
    if (!(await p.clickText("actions$|⋯|more", "button,[role=button]"))) return null;
    await markTrigger();
    await sleep(250);
    const it = await p.clickText(itemRe, "[role=menuitem],[role=menuitemradio],button,[role=option]");
    await clearMarks();
    return it;
  };
  const cases = [
    { name: "new-group", open: async () => {
      if (w.w < 768) return openFromMenu("new group");
      const c = await p.clickText("^\\+ group|new group", "button,[role=button]");
      if (c) await markTrigger();
      return c;
    } },
    { name: "new-channel", open: () => openFromMenu("new channel") },
    { name: "add-agent", open: async () => {
      // Phone keeps Add agent in the header ... menu; tablet has a direct header button.
      if (w.w < 768) return openFromMenu("add agent");
      const c = await p.clickText("add an agent|add agent", "button,[role=button]");
      if (c) await markTrigger();
      return c;
    } },
    { name: "confirm-delete", close: "cancel", open: () => openFromMenu("delete group") },
  ];
  const results = [];
  for (const c of cases) {
    await p.press("Escape"); await sleep(200);
    await p.evBody(`document.querySelectorAll("[data-gate12]").forEach((e)=>e.removeAttribute("data-gate12")); document.querySelectorAll("[data-gate-target]").forEach((e)=>e.removeAttribute("data-gate-target")); return true;`);
    const clicked = await c.open();
    if (!clicked) { results.push(`${c.name}: trigger not found`); continue; }
    const opened = await p.waitFor(`!!dialogEl()`, 2000);
    const inside = opened ? await p.ev(`(()=>{const d=dialogEl(); return !!d&&d.contains(document.activeElement)})()`) : false;
    if (c.close === "cancel") await p.clickText("^cancel$|cancel|keep", "button,[role=button]");
    else await p.press("Escape");
    await sleep(450);
    const gone = await p.ev(`!dialogEl()`);
    const back = await p.ev(`(()=>{const t=document.querySelector('[data-gate12="trigger"]'); return !!t&&t.isConnected&&(document.activeElement===t||t.contains(document.activeElement))})()`);
    results.push(`${c.name}: open=${opened} focus-inside=${inside} esc=${gone} focus-back=${back}`);
  }
  const ok = results.every((r) => !/false/.test(r) && !/not found/.test(r));
  return { ok, detail: results.join("; ") };
}, { hard: true });

gate("G13", "screenshots", async (p, w, ctx) => {
  const dir = path.join(ctx.out, String(w.w));
  const shots = [];
  const shot = async (name) => { shots.push(await p.screenshot(path.join(dir, `${name}.png`))); };
  await shot("initial");
  if (await p.clickText("menu|navigation|conversations", "button,[role=button]")) { await sleep(400); await shot("drawer-left"); await p.press("Escape"); await sleep(250); }
  if (await p.clickText("members", "button,[role=button]")) { await sleep(400); await shot("drawer-members"); await p.press("Escape"); await sleep(250); }
  if (await p.clickText("^\\+ group|new group", "button,[role=button]")) { await sleep(400); await shot("dialog-new-group"); await p.press("Escape"); await sleep(300); }
  if (await p.clickText("add an agent|add agent", "button,[role=button]")) { await sleep(400); await shot("dialog-add-agent"); await p.press("Escape"); await sleep(300); }
  const card = await p.clickExpr(`[...document.querySelectorAll("main button,[role=button],button")].filter(vis).find((e)=>/card$|^open .* card/i.test(nm(e))||/^(HeroUI|QA|Planner|Inventory|Layout|Script)/.test(nm(e))&&e.closest("aside,main")===null)`);
  if (card) { await sleep(500); await shot("agent-card"); await p.press("Escape"); await sleep(250); }
  const img = await p.clickExpr(`document.querySelector("main img,[role=log] img")`);
  if (img) { await sleep(500); await shot("gallery"); await p.press("Escape"); await sleep(250); }
  return { ok: shots.length >= 3, detail: `${shots.length} shots in ${dir}` };
}, { hard: true });

gate("G14", "notifications", async (p, w) => {
  await p.evBody(`window.__notes.length=0; const sb=scrollBox(); if(sb) sb.scrollTop=sb.scrollHeight; return true;`);
  const stamp = `G14-${w.w}`;
  try {
    await fixtureSend({ agent: "a0001", to: "#design@fixture-group", text: `${stamp}-bg new message [image: /tmp/relay-ui-fixture/uploads/leak.png]` });
  } catch (e) { return { ok: false, detail: `fixture send failed: ${e.message}` }; }
  await sleep(1600);
  const bg = await p.ev(`window.__notes.slice()`);
  const one = bg.length === 1;
  const gs = await fetch(`${BASE}/api/groups`).then((r) => r.json()).catch(() => null);
  const gid = gs?.groups?.find((g) => g.name === "fixture-group")?.id;
  const expectedTag = gid ? `${gid}#design` : null;
  const tag = one && expectedTag !== null && String(bg[0].tag || "") === expectedTag;
  const clean = one && !String(bg[0].body || "").includes("/uploads/");
  await p.evBody(`const sb=scrollBox(); if(sb) sb.scrollTop=sb.scrollHeight; return true;`);
  await fixtureSend({ agent: "a0002", to: "#all@fixture-group", text: `${stamp}-open at bottom` });
  await sleep(1200);
  const n2 = await p.ev(`window.__notes.length`);
  await p.evBody(`const sb=scrollBox(); if(sb) sb.scrollTop=0; return true;`);
  await sleep(200);
  await fixtureSend({ agent: "a0003", to: "#all@fixture-group", text: `${stamp}-open scrolled up` });
  await sleep(1200);
  const n3 = await p.ev(`window.__notes.length`);
  const ok = one && tag && clean && n2 === 1 && n3 === 2;
  return { ok, detail: `background→${bg.length} (tag=${tag}, expected=${expectedTag}, body clean=${clean}); open@bottom→${n2 - bg.length} new; open scrolled→${n3 - n2} new` };
}, { hard: true });

gate("G15", "mute menu", async (p, w) => {
  const opened = await p.openSidebarRowMenu("^#?all$", w);
  if (!opened.ok) return { ok: false, detail: `no #all row menu (${opened.why})` };
  // S4a keeps durations in a "Mute channel >" submenu, but accept a root duration too.
  const durationRe = "15\\s*min|15m|1\\s*hour|1h";
  let depth = "root";
  let item = await p.clickText(durationRe, "[role=menuitem],[role=menuitemradio],[role=option]");
  if (!item) {
    depth = "submenu";
    const parent = await p.clickText("^mute\\b", "[role=menuitem],[role=menuitemradio]");
    if (parent) {
      await p.waitFor(`[...document.querySelectorAll('[role=menuitem]')].some((e)=>vis(e)&&/15\\s*min|15m|1\\s*hour|1h/i.test(nm(e)))`, 1500);
      item = await p.clickText(durationRe, "[role=menuitem],[role=menuitemradio],[role=option]");
    }
  }
  if (!item) return { ok: false, detail: `menu opened but no 15m/1h duration (${depth})` };
  await sleep(450);
  const prefs = await p.ev(`(()=>{const out={}; for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i); if(/relay|prefs|mute/i.test(k)) out[k]=localStorage.getItem(k);} return out;})()`);
  const stored = JSON.stringify(prefs);
  const muted = /muted(Views|Agents)|until/i.test(stored);
  await p.evBody(`location.reload(); return true;`); await sleep(1200); await p.waitFor(`!!document.querySelector("h1")`, 15000); await sleep(400);
  const persisted = await p.ev(`(()=>{const out={}; for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i); if(/relay|prefs|mute/i.test(k)) out[k]=localStorage.getItem(k);} return out;})()`);
  if (w.w < 768) await p.ensureDrawer(w);
  const rowContrast = await p.ev(`(()=>{const n=document.querySelector('nav[aria-label="Conversations"]'); if(!n||!vis(n)) return null; const el=[...n.querySelectorAll("[role=option],button,a[href],[role=row]")].filter(vis).find((e)=>/^#?all$/i.test(nm(e))); if(!el) return null; const fg=parse(getComputedStyle(el).color), bg=bgOf(el); return Math.round(ratio(fg,bg)*100)/100;})()`);
  const ok = !!(muted && JSON.stringify(persisted) === stored && rowContrast && rowContrast >= 4.5);
  return { ok, detail: `menu=${opened.ok} depth=${depth} chose=${!!item} prefs-stored=${muted} reload-keeps=${JSON.stringify(persisted) === stored} muted-row-contrast=${rowContrast}` };
}, { hard: true });

gate("G16", "theme control", async (p, w) => {
  const read = () => p.ev(`(()=>{const st=document.documentElement.style,root=document.documentElement; return {inline:!!st.getPropertyValue("--background"),bg:getComputedStyle(document.body).backgroundColor,theme:root.dataset.theme||null,source:root.dataset.themeSource||null};})()`);
  const mark = () => p.evBody(`const t=document.querySelector("[data-gate-target]"); if(t){t.dataset.gate16="trigger"; t.removeAttribute("data-gate-target");} document.querySelectorAll("[data-gate-target]").forEach((e)=>e.removeAttribute("data-gate-target")); return true;`);
  const r = await read();
  let clicked = null;
  if (w.w < 768) {
    // The phone header keeps Settings in the ... Group actions menu. The menu closes when
    // the dialog opens, so the ... trigger is the persistent focus-back target.
    clicked = await p.clickText("^group actions$", "button,[role=button]");
    if (clicked) {
      await mark();
      await sleep(250);
      const item = await p.clickText("^settings$", "[role=menuitem],[role=menuitemradio]");
      if (!item) return { ok: false, detail: "phone Group actions menu has no Settings item" };
      await p.evBody(`document.querySelectorAll("[data-gate-target]").forEach((e)=>e.removeAttribute("data-gate-target")); return true;`);
    }
  } else {
    clicked = await p.clickText("settings|:7810|:7821", "button,[role=button],a[href]");
    if (clicked) await mark();
  }
  if (!clicked) return { ok: false, detail: `no settings trigger (stylix inline=${r.inline}, theme=${r.theme}, body ${r.bg})` };
  const opened = await p.waitFor(`!!dialogEl() && /theme|appearance/i.test(dialogEl().textContent||"")`, 2000);
  if (!opened) return { ok: false, detail: `settings dialog did not open (stylix inline=${r.inline}, theme=${r.theme}, body ${r.bg})` };
  const pick = (word) => p.evBody(`const d=dialogEl(); if(!d) return null; const re=new RegExp("^"+${JSON.stringify(word)}+"(?:[^a-z]|$)","i"); const all=[...d.querySelectorAll("button,[role=button],[role=radio],[role=menuitemradio],[role=option],label")].filter(vis); const hit=(e)=>re.test(nm(e))||re.test((e.textContent||"").trim()); const ctl=(e)=>/radio|button/.test(e.getAttribute("role")||e.tagName.toLowerCase()); const el=all.find((e)=>ctl(e)&&hit(e))||all.find(hit); if(!el) return null; el.scrollIntoView({block:"center",inline:"center"}); const rr=R(el); return {x:rr.left+rr.width/2,y:rr.top+rr.height/2,name:nm(el)};`);
  const choose = async (word) => { const c = await pick(word); if (!c) return null; await p.mouse(c.x, c.y); await sleep(450); return c.name; };
  const darkCtl = await choose("dark");
  const afterDark = await read();
  const lightCtl = await choose("light");
  const afterLight = await read();
  const systemCtl = await choose("system");
  const afterSystem = await read();
  await p.press("Escape"); await sleep(350);
  const back = await p.ev(`(()=>{const t=document.querySelector('[data-gate16="trigger"]'); return !!t&&t.isConnected&&(document.activeElement===t||t.contains(document.activeElement))})()`);
  // Under the stylix palette (inline vars on <html>), forcing dark/light must drop every
  // inline var and switch the stylesheet palette; system must bring the desktop palette back.
  const darkOk = !!darkCtl && !afterDark.inline && afterDark.bg !== r.bg && afterDark.theme === "dark";
  const lightOk = !!lightCtl && !afterLight.inline && afterLight.bg !== afterDark.bg && afterLight.theme === "light";
  const systemOk = !!systemCtl && afterSystem.inline === r.inline && afterSystem.bg === r.bg && afterSystem.source === "system";
  const ok = darkOk && lightOk && systemOk && back;
  return { ok, detail: `stylix inline=${r.inline} theme=${r.theme} source=${r.source} bg=${r.bg}; dark(${darkCtl||"missing"})=${darkOk}[inline=${afterDark.inline} theme=${afterDark.theme} bg=${afterDark.bg}]; light(${lightCtl||"missing"})=${lightOk}[inline=${afterLight.inline} theme=${afterLight.theme} bg=${afterLight.bg}]; system(${systemCtl||"missing"})=${systemOk}[inline=${afterSystem.inline} source=${afterSystem.source} bg=${afterSystem.bg}]; esc-focus-back=${back}` };
}, { hard: true });

gate("G17", "config + login", async (p) => {
  const cfg = await fetch(`${BASE}/api/config`).catch(() => null);
  const login = await fetch(`${BASE}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => null);
  const cfgMissing = !cfg || cfg.status === 404;
  const loginMissing = !login || login.status === 404;
  if (cfgMissing && loginMissing) return { status: "N/A", detail: "config: n/a until S2; login: n/a until S2/S4" };
  const problems = [];
  if (!cfgMissing) {
    const j = await cfg.json().catch(() => ({}));
    if (!["system", "dark", "light"].includes(j.theme)) problems.push(`theme=${j.theme}`);
    const n = j.notifications || {};
    if (!["system", "sound", "both", "none"].includes(n.mode)) problems.push(`notifications.mode=${n.mode}`);
    if (!["any", "direct"].includes(n.trigger)) problems.push(`notifications.trigger=${n.trigger}`);
    if (typeof n.muted !== "boolean") problems.push("notifications.muted not bool");
    const known = new Set(["5m", "15m", "1h", "8h", "1d", "1w", "forever"]);
    const bad = (j.muteDurations || []).filter((d) => !known.has(d));
    if (bad.length) problems.push(`unknown muteDurations ${bad.join(",")}`);
  }
  if (!loginMissing) {
    if (![200, 401].includes(login.status)) problems.push(`POST /api/login → ${login.status}`);
  }
  const ok = problems.length === 0;
  return { ok, detail: (cfgMissing ? "config n/a until S2; " : "") + (loginMissing ? "login n/a until S2/S4" : "") + (problems.length ? ` problems: ${problems.join("; ")}` : " contract ok") };
});

gate("G18", "settings dialog", async (p, w) => {
  const mark = () => p.evBody(`const t=document.querySelector("[data-gate-target]"); if(t){t.dataset.gate18="trigger"; t.removeAttribute("data-gate-target");} document.querySelectorAll("[data-gate-target]").forEach((e)=>e.removeAttribute("data-gate-target")); return true;`);
  let trigger = null;
  if (w.w < 768) {
    trigger = await p.clickText("^group actions$", "button,[role=button]");
    if (trigger) {
      await mark();
      await sleep(250);
      const item = await p.clickText("^settings$", "[role=menuitem],[role=menuitemradio]");
      if (!item) return { ok: false, detail: "phone Group actions menu has no Settings item" };
      await p.evBody(`document.querySelectorAll("[data-gate-target]").forEach((e)=>e.removeAttribute("data-gate-target")); return true;`);
    }
  } else {
    trigger = await p.clickText("settings|:7810|:7821", "button,[role=button],a[href]");
    if (trigger) await mark();
  }
  if (!trigger) return { ok: false, detail: "no settings trigger (rail gear / user panel / phone Group actions)" };
  const opened = await p.waitFor(`!!dialogEl()`, 2000);
  const inside = opened ? await p.ev(`(()=>{const d=dialogEl(); return !!d&&d.contains(document.activeElement)})()`) : false;
  const tabs = [];
  for (let i = 0; i < 3; i++) { await p.press("Tab"); tabs.push(await p.ev(`(()=>{const d=dialogEl(); return !!d&&d.contains(document.activeElement)})()`)); }
  await p.press("Escape"); await sleep(350);
  const back = await p.ev(`(()=>{const t=document.querySelector('[data-gate18="trigger"]'); return !!t&&t.isConnected&&(document.activeElement===t||t.contains(document.activeElement))})()`);
  const ok = opened && inside && tabs.every(Boolean) && back;
  return { ok, detail: `open=${opened} focus-inside=${inside} tab-stays-inside=${tabs.join("/")} esc-focus-back=${back}` };
}, { hard: true });

gate("G19", "context menus", async (p, w) => {
  const itemsNow = () => p.ev(`[...document.querySelectorAll('[role=menuitem],[role=menuitemradio],[role=menu] [role=option]')].filter(vis).map((e)=>nm(e))`);
  const menuMark = () => p.waitFor(`[...document.querySelectorAll('[role=menuitem],[role=menuitemradio],[role=menu] [role=option]')].some((e)=>vis(e)&&/mark as read/i.test(nm(e)))`, 1500);
  const first = await p.openSidebarRowMenu("design", w);
  if (!first.ok) return { ok: false, detail: `#design context menu unavailable (${first.why})` };
  const items = await itemsNow();
  const need = ["mark as read", "mute", "notification settings", "delete channel"];
  const missing = need.filter((n) => !items.some((i) => i.toLowerCase().includes(n)));
  await p.press("Escape"); await sleep(200);
  // Keyboard: focus the row and open the same menu with the ContextMenu key.
  const focused = await p.focusSidebarRow("design");
  let kb = false;
  if (focused) { await p.press("ContextMenu"); await sleep(350); kb = await menuMark(); }
  await p.press("Escape"); await sleep(200);
  // #all offers no delete.
  const allOpen = await p.openSidebarRowMenu("^#?all$", w);
  let allHasDelete = null;
  if (allOpen.ok) {
    const ai = await itemsNow();
    allHasDelete = ai.some((i) => /delete/i.test(i));
    await p.press("Escape"); await sleep(200);
  } else allHasDelete = `unavailable:${allOpen.why}`;
  // Notification settings -> Nothing suppresses /__fixture/send (needs the S4a engine).
  let nothing = "not attempted";
  const no = await p.openSidebarRowMenu("design", w);
  if (!no.ok) nothing = `menu ${no.why}`;
  else {
    const ns = await p.clickText("^notification settings$", "[role=menuitem],[role=menuitemradio]");
    if (!ns) nothing = "no Notification settings item";
    else {
      await p.waitFor(`[...document.querySelectorAll('[role=menuitem]')].some((e)=>vis(e)&&/^nothing$/i.test(nm(e)))`, 1500);
      const ni = await p.clickText("^nothing$", "[role=menuitem],[role=menuitemradio],[role=option]");
      if (!ni) nothing = "no Nothing item";
      else {
        await sleep(350);
        await p.evBody(`window.__notes.length=0; return true;`);
        const okSend = await fixtureSend({ agent: "a0005", to: "#design@fixture-group", text: `G19 nothing-${w.w}` }).then(() => true).catch(() => false);
        await sleep(1200);
        const n = await p.ev(`window.__notes.length`);
        nothing = okSend ? `suppressed=${n === 0}` : "send failed";
      }
    }
    await p.press("Escape"); await sleep(200);
  }
  // Delete channel on #design: confirm, row disappears; then recreate it for the next width.
  let del = "not attempted";
  const dOpen = await p.openSidebarRowMenu("design", w);
  if (!dOpen.ok) del = `menu ${dOpen.why}`;
  else {
    const clicked = await p.clickText("^delete channel$", "[role=menuitem],[role=menuitemradio]");
    await sleep(450);
    if (!clicked) del = "delete item not clickable";
    else {
      const dlg = await p.waitFor(`!!dialogEl()`, 1500);
      const confirmed = await p.clickText("delete|remove", "button,[role=button]");
      await sleep(700);
      const gone = await p.ev(`(()=>{const n=document.querySelector('nav[aria-label="Conversations"]'); if(!n||!vis(n)) return false; return ![...n.querySelectorAll("[role=option],button,a[href],[role=row]")].filter(vis).some((e)=>/^#?design$/i.test(nm(e)));})()`);
      del = `dialog=${dlg} confirm=${!!confirmed} gone=${gone}`;
      try { const gs = await (await fetch(`${BASE}/api/groups`)).json(); const gid = gs.groups.find((x) => x.name === "fixture-group").id;
        await fetch(`${BASE}/api/channels`, { method: "POST", headers: { "content-type": "application/json", origin: BASE }, body: JSON.stringify({ group: gid, name: "design" }) });
        await sleep(500);
        await fixtureSend({ agent: "a0005", to: "#design@fixture-group", text: "QA in #design again." });
      } catch {}
    }
  }
  const ok = !missing.length && kb && allHasDelete === false && /gone=true/.test(del) && /suppressed=true/.test(nothing);
  return { ok, detail: `items=${items.join(",")} missing=[${missing.join(",")}] kb=${kb} #all-delete=${allHasDelete} nothing=${nothing} delete:${del}` };
}, { hard: true });

gate("G20", "member card", async (p, w, ctx) => {
  const AGENT = "QA";
  const membersOnScreen = `(()=>{const a=document.querySelector('aside[aria-label="Members"]'); return !!(a&&vis(a)&&R(a).left>=-1&&R(a).right<=innerWidth+1);})()`;
  const openMembers = async () => {
    if (await p.ev(membersOnScreen)) return true;
    if (!(await p.clickText("^members$|members", "button,[role=button]"))) return false;
    await p.waitFor(membersOnScreen, 2000);
    await sleep(250);
    return p.ev(membersOnScreen);
  };
  const shot = async (name) => { await sleep(450); return p.screenshot(path.join(ctx.out, String(w.w), name)); };
  const inspect = () => p.ev(`(()=>{
    const name=${JSON.stringify(AGENT)};
    const ds=[...document.querySelectorAll('[role=dialog],[role=alertdialog]')].filter(vis);
    const d=ds.find((x)=>{const al=(x.getAttribute('aria-label')||''); const tx=(x.textContent||'');
      return al.includes(name+' card') || (tx.includes(name) && x.querySelector('textarea[aria-label^="Message "]'));});
    const tooltips=[...document.querySelectorAll('.tooltip')].filter(vis).map((e)=>nm(e));
    if (!d) return { found:false, dialogs:ds.length, addTooltip:tooltips.some((t)=>/add agent/i.test(t)) };
    const r=R(d); const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
    let opacity=1, bgAlpha=0, el=d;
    while(el&&el!==document.documentElement){
      const cs=getComputedStyle(el);
      opacity=Math.min(opacity,Number(cs.opacity));
      if(!bgAlpha){
        const m=cs.backgroundColor.match(/^rgba?\\(([^)]+)\\)$/);
        if(m){const v=m[1].split(/[ ,/]+/).map(Number); const a=v.length>3?v[3]:1; if(a>0) bgAlpha=a;}
      }
      el=el.parentElement;
    }
    return { found:true, nameText:(d.textContent||'').includes(name), onTop:!!hit&&d.contains(hit), label:d.getAttribute('aria-label')||'',
      dialogs:ds.length, opacity:Number(opacity.toFixed(3)), bgAlpha, opaque:opacity>=0.999&&bgAlpha>=0.999,
      addTooltip:tooltips.some((t)=>/add agent/i.test(t)) };
  })()`);
  const waitCard = async () => {
    const end = Date.now() + 2500;
    while (Date.now() < end) {
      const s = await inspect();
      if (s.found && s.nameText && s.onTop && s.opaque && !s.addTooltip) return true;
      await sleep(60);
    }
    return false;
  };
  const placement = () => p.ev(`(()=>{
    const t=document.querySelector('aside[aria-label="Members"] [aria-label="Open ${AGENT} card"]');
    const name=${JSON.stringify(AGENT)};
    const d=[...document.querySelectorAll('[role=dialog],[role=alertdialog]')].filter(vis).find((x)=>{const al=(x.getAttribute('aria-label')||''); const tx=(x.textContent||'');
      return al.includes(name+' card') || (tx.includes(name) && x.querySelector('textarea[aria-label^="Message "]'));});
    if(!t||!d) return { ok:false };
    const tr=R(t), dr=R(d);
    return { ok:true, leftOf:dr.right<=tr.left+1, gap:Math.round(tr.left-dr.right), card:[Math.round(dr.left),Math.round(dr.right)], row:[Math.round(tr.left),Math.round(tr.right)] };
  })()`);
  const closeCard = async () => {
    await p.press("Escape"); await sleep(250);
    // Wait for both the card dialog and the phone Drawer backdrop to finish exiting,
    // so the next click is not swallowed by an exiting tray.
    return p.waitFor(`(()=>{const name=${JSON.stringify(AGENT)}; const card=[...document.querySelectorAll('[role=dialog],[role=alertdialog]')].filter(vis).some((x)=>{const al=(x.getAttribute('aria-label')||''); return al.includes(name+' card')||x.querySelector('textarea[aria-label^="Message "]');}); const backdrop=[...document.querySelectorAll('.drawer__backdrop')].filter(vis).length>0; return !card&&!backdrop;})()`, 3000);
  };
  const rowCase = async () => {
    if (!(await openMembers())) return { ok:false, detail:"members panel unavailable" };
    await sleep(200);
    const trigger = await p.clickExpr(`document.querySelector('aside[aria-label="Members"] [aria-label="Open ${AGENT} card"]')`);
    const card = trigger ? await waitCard() : false;
    const place = w.w >= 768 ? await placement() : { ok:true, leftOf:true, drawer:true };
    if (card) await shot(w.w < 768 ? "member-card-drawer.png" : "member-card-row.png");
    const state = await inspect();
    const closed = card ? await closeCard() : false;
    const ok = !!trigger && card && closed && (w.w < 768 || place.leftOf === true);
    return { ok, detail:`row-click: trigger=${!!trigger} card=${card} place=${JSON.stringify(place)} state=${JSON.stringify(state)} close=${closed}` };
  };
  const menuCase = async () => {
    if (!(await openMembers())) return { ok:false, detail:"menu: members panel unavailable" };
    await sleep(200);
    const menuBtn = await p.clickExpr(`document.querySelector('aside[aria-label="Members"] button[aria-label="${AGENT} actions"]')`);
    let menuOpened = false, itemClicked = null;
    if (menuBtn) {
      menuOpened = await p.waitFor(`[...document.querySelectorAll('[role=menuitem],[role=menuitemradio]')].some((e)=>vis(e)&&/^open card$/i.test(nm(e)))`, 1800);
      if (menuOpened) itemClicked = await p.clickText("^open card$", "[role=menuitem],[role=menuitemradio]");
    }
    const card = itemClicked ? await waitCard() : false;
    const place = w.w >= 768 ? await placement() : { ok:true, leftOf:true, drawer:true };
    if (card) await shot(w.w < 768 ? "member-card-drawer-menu.png" : "member-card-menu.png");
    const state = await inspect();
    const closed = card ? await closeCard() : false;
    const ok = !!menuBtn && menuOpened && !!itemClicked && card && closed && (w.w < 768 || place.leftOf === true);
    return { ok, detail:`menu: trigger=${!!menuBtn} open=${menuOpened} item=${!!itemClicked} card=${card} place=${JSON.stringify(place)} state=${JSON.stringify(state)} close=${closed}` };
  };
  const messageCase = async () => {
    await p.navigate(ctx.base);
    const trigger = await p.clickExpr(`document.querySelector('main [aria-label="Open ${AGENT} card"]')`);
    const card = trigger ? await waitCard() : false;
    if (card) await shot("message-pane-card.png");
    const state = await inspect();
    const closed = card ? await closeCard() : false;
    return { ok: !!trigger && card && closed, detail:`message-pin: trigger=${!!trigger} card=${card} state=${JSON.stringify(state)} close=${closed}` };
  };
  const r = await rowCase();
  // Escape on a narrow screen also closes the plain members aside (App's own handler),
  // so reload for a clean second path instead of testing against a half-torn-down panel.
  await p.navigate(ctx.base);
  const m = await menuCase();
  let msg = { ok:true, detail:"" };
  if (w.w === 1440) {
    await p.navigate(ctx.base);
    msg = await messageCase();
  }
  return { ok: r.ok && m.ok && msg.ok, detail: `${r.detail}; ${m.detail}${msg.detail ? `; ${msg.detail}` : ""}` };
}, { hard: true });

// ---------- runner ----------
const results = [];
const launchInfo = await launch().catch((e) => { console.error(`launch failed: ${e.message}`); process.exit(3); });
const { S, close } = launchInfo;
const page = makePage(S);
let failed = 0, passed = 0, na = 0;
const rows = [];
try {
  for (const w of WIDTHS) {
    await S("Storage.clearDataForOrigin", { origin: BASE, storageTypes: "local_storage,session_storage" });
    await S("Emulation.setDeviceMetricsOverride", { width: w.w, height: w.h, deviceScaleFactor: 1, mobile: false });
    await S("Emulation.setTouchEmulationEnabled", { enabled: w.w < 768, maxTouchPoints: 5 });
    await page.navigate(`${BASE}/`);
    if (!(await page.ev(`!!document.querySelector("h1")`))) { console.error(`${w.w} FAIL load: no h1 after 25s`); failed++; continue; }
    for (const g of GATES) {
      if (g.widths && !g.widths.includes(w.w)) continue;
      if (ONLY && !ONLY.has(g.id)) continue;
      let res;
      try {
        if (g.hard) await page.navigate(`${BASE}/`);
        else { await page.press("Escape"); await sleep(150); }
        res = await g.fn(page, w, { out: A.out, base: BASE });
      } catch (e) { res = { ok: false, detail: `error: ${e.message}` }; }
      const status = res.status || (res.ok ? "PASS" : "FAIL");
      if (status === "PASS") passed++; else if (status === "N/A") na++; else failed++;
      const line = `${String(w.w).padEnd(5)} ${g.id.padEnd(4)} ${status.padEnd(4)} ${res.detail}`;
      rows.push({ w: w.w, gate: g.id, title: g.title, status, detail: res.detail });
      if (!A.quiet) console.log(line);
    }
  }
} finally {
  await close();
}
const summary = `${passed} pass, ${failed} fail, ${na} n/a across ${WIDTHS.map((w) => w.w).join("/")}`;
console.log(`\nSUMMARY ${summary}`);
fs.mkdirSync(A.out, { recursive: true });
fs.writeFileSync(path.join(A.out, "gates.json"), JSON.stringify({ base: BASE, when: new Date().toISOString(), summary, rows }, null, 2));
if (failed) process.exit(1);
