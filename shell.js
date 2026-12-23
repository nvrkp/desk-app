// The phone app's empty shell. It holds no figures, no names and no strategy: with the keys from the pairing code it fetches sealed
// files from a private GitHub repo, opens them here on the phone and runs the desk's own page on them. Design: docs/CLOUD-APP.md.
const API = "https://api.github.com/repos/";
const SILENT_MS = 45 * 60e3;          // as SILENT_MIN in standby.py
const LATE_MS = 15 * 60e3;            // the Mac sends at least every 10 minutes
const HELLO_MS = 4 * 60e3, POLL_MS = 20e3, WAIT_POLL_MS = 3e3, WAIT_MS = 100e3;
const SEEN = ["id", "created_utc", "mode", "state", "broker", "symbol", "side", "qty", "limit_price", "tap_text", "limit", "account", "question"];
const enc = new TextEncoder(), dec = new TextDecoder();
const $ = (id) => document.getElementById(id);

// ---- bytes, keys, boxes -------------------------------------------------------------------------------------------
export const b64 = (buf) => { let s = ""; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
export const unb64 = (t) => Uint8Array.from(atob(t.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const aad = (kind) => enc.encode("desk-cloud|1|" + kind);
const pipe = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
export const importKey = (t) => crypto.subtle.importKey("raw", unb64(t), "AES-GCM", false, ["encrypt", "decrypt"]);      // false: the key can be used here but never read out again

export async function open(key, kind, blob) {
  if (dec.decode(blob.slice(0, 3)) !== "DK1") throw new Error("not a desk file");
  const raw = await crypto.subtle.decrypt({ name: "AES-GCM", iv: blob.slice(3, 15), additionalData: aad(kind) }, key, blob.slice(15));
  return JSON.parse(dec.decode(await pipe(raw, new DecompressionStream("gzip"))));
}
export async function seal(key, kind, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(kind) }, key, await pipe(enc.encode(JSON.stringify(obj)), new CompressionStream("gzip")));
  const out = new Uint8Array(15 + body.byteLength);
  out.set(enc.encode("DK1")); out.set(iv, 3); out.set(new Uint8Array(body), 15);
  return b64(out);
}

// ---- what a tap approves: the same texts as seen_of() and tap_text() in bridge.py ------------------------------------
export function text(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return v.toFixed(10).replace(/0+$/, "").replace(/\.$/, "");
  return String(v);
}
export function seenOf(row) {
  let n = {};
  try { n = JSON.parse(row.note || "{}"); } catch { /* a plain note */ }
  if (!n || typeof n !== "object" || Array.isArray(n)) n = {};
  const all = { ...row, limit: n.limit, account: n.whatif?.account, question: (n.question?.messages || []).join(" / ") };
  return Object.fromEntries(SEEN.map((k) => [k, text(all[k])]));
}
export const challengeOf = (cmd) => crypto.subtle.digest("SHA-256", enc.encode(JSON.stringify(["desk-tap", cmd.id, cmd.at, cmd.path, cmd.body.step || "", SEEN.map((k) => cmd.seen[k] || "")])));

// ---- the phone's own storage ---------------------------------------------------------------------------------------
const idb = () => new Promise((ok, no) => { const r = indexedDB.open("desk", 1); r.onupgradeneeded = () => r.result.createObjectStore("kv"); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
async function kv(mode, fn) {
  const db = await idb();
  try { return await new Promise((ok, no) => { const t = db.transaction("kv", mode), r = fn(t.objectStore("kv")); t.oncomplete = () => ok(r?.result); t.onerror = t.onabort = () => no(t.error); }); } finally { db.close(); }
}
const get = (k) => kv("readonly", (s) => s.get(k)), put = (k, v) => kv("readwrite", (s) => s.put(v, k)), wipe = () => kv("readwrite", (s) => s.clear());

// ---- GitHub --------------------------------------------------------------------------------------------------------
let me = null;                                    // { repo, token, view, cmd, cred, inbox }
const etags = {};
class Refused extends Error {}
async function gh(path, { method = "GET", body, raw = false, tag } = {}) {
  const h = { Authorization: "Bearer " + me.token, "X-GitHub-Api-Version": "2022-11-28", Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json" };
  if (tag && etags[tag]) h["If-None-Match"] = etags[tag];
  const r = await fetch0(API + me.repo + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined, cache: "no-store" });
  if (r.status === 304) return null;
  if (r.status === 401 || r.status === 403) throw new Refused(r.status === 401 ? "GitHub refused the key of this phone. It may have expired: pair again from the Mac." : "GitHub refused this for now.");
  if (r.status === 404 && raw) return undefined;
  if (!r.ok) throw Object.assign(new Error("GitHub answered " + r.status), { status: r.status });
  if (tag) etags[tag] = r.headers.get("ETag");
  return raw ? new Uint8Array(await r.arrayBuffer()) : r.status === 204 ? {} : r.json();
}
const file = (branch, name, tag) => gh(`/contents/${name}?ref=${branch}`, { raw: true, tag });
const fetch0 = globalThis.fetch?.bind(globalThis);

// ---- the snapshots -------------------------------------------------------------------------------------------------
let mac = null, cloud = null, reachable = true, highest = 0;
const waiting = new Map();                        // command id -> resolve
const streams = new Set();
const ageOf = (v) => v ? Date.now() - Date.parse(v.made_utc) : Infinity;
const silent = () => ageOf(mac) > SILENT_MS;
// While the Mac is silent the stand-in's newer figures go on top; tickets, notices and connections stay as the Mac last sent them.
export function merged(m, c, isSilent) {
  if (!m) return {};
  return isSilent && c?.reads && Date.parse(c.made_utc) > Date.parse(m.made_utc) ? { ...m.reads, ...c.reads } : m.reads || {};
}

async function readMac() {
  const b = await file("mac", "view.bin", "mac");
  if (!b) return false;
  const v = await open(me.view, "view", b);
  if (v.from !== "mac" || v.seq < highest) return false;          // an old file put back is not news
  highest = v.seq;
  if (v.desk_down && mac?.reads) v.reads = mac.reads;
  mac = v;
  await put("mac", b); await put("seq", highest);
  if (v.reads && !v.desk_down) await put("good", b);
  const got = new Map((v.answers || []).map((a) => [a.id, a]));
  left = left.filter((id) => !got.has(id));
  for (const [id, done] of waiting) if (got.has(id)) { waiting.delete(id); done(got.get(id)); }
  return true;
}
async function readCloud() {
  const b = await file("cloud", "view.bin", "cloud");
  if (!b) return false;
  const v = await open(me.view, "view", b);
  if (v.from !== "cloud") return false;
  cloud = v;
  await put("cloud", b);
  return true;
}

let left = [];                                    // ids of changes that wait in the inbox for a sleeping Mac
let polling = null;
function poll() { return polling ||= (async () => {
  try {
    let news = await readMac();
    if (silent()) news = (await readCloud()) || news;
    setReach(true);
    if (news) emit("message", { changed: ["*"] });
    return news;
  } catch (e) { setReach(false, e); return false; } finally { polling = null; status(); }
})(); }
let trouble = "";
function setReach(ok, e) {
  trouble = ok ? "" : e instanceof Refused ? e.message : "No contact with GitHub.";
  if (reachable !== ok) { reachable = ok; if (!ok) streams.forEach((s) => s.onerror?.({})); }
}
const connName = () => (ageOf(mac) > LATE_MS ? "mac-silent" : "snapshot");
let said = null;
function status() {
  const el = $("sh-state"), late = ageOf(mac) > LATE_MS || !reachable || mac?.desk_down;
  const ago = (ms) => { const m = Math.round(ms / 60e3); return m < 1 ? "just now" : m < 100 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
  let t = mac ? `From your Mac ${ago(ageOf(mac))}` : "Nothing from your Mac yet";
  if (mac && silent()) t = `Mac silent, last heard ${ago(ageOf(mac))}` + (cloud?.reads && Date.parse(cloud.made_utc) > Date.parse(mac.made_utc) ? `. Cloud figures ${ago(ageOf(cloud))}` : "");
  else if (mac?.desk_down) t = "The Mac is awake but the desk page is down";
  if (!reachable) t = `${trouble} ${t}`;
  if (left.length) t += `. ${left.length} change${left.length > 1 ? "s wait" : " waits"} for it`;
  if (waiting.size) t = "Waiting for your Mac";
  el.querySelector("span").textContent = t;
  el.classList.toggle("ok", !late); el.classList.toggle("late", !!late);
  const c = connName();
  if (reachable && said !== c) { said = c; streams.forEach((s) => s.fire("hello", JSON.stringify({ conn: c }))); }
  if (!reachable) said = null;
}

// ---- the desk page's own calls, answered here -------------------------------------------------------------------------
export function readName(url) {
  const u = new URL(url, "https://desk.invalid"), fn = u.pathname.replace(/^\/api\//, ""), q = u.searchParams;
  if (fn === "tasks") return "tasks?range=" + (q.get("range") || "today");
  if (fn !== "nav_series") return fn;
  const step = q.get("step"), start = q.get("start") || "";
  return "nav:" + (step === "raw" ? "1d" : step === "hour" ? "1w" : !start ? "all" : start.endsWith("-01-01T00:00:00Z") ? "ytd" : "1m");
}
const json = (obj, code = 200) => new Response(JSON.stringify(obj), { status: code, headers: { "Content-Type": "application/json" } });
function answerRead(url) {
  const name = readName(url);
  if (name === "chat/status") return json({ enabled: true, ready: false, why: "Ask Claude answers on the Mac page only.", how: "" });
  const hit = merged(mac, cloud, silent())[name];
  if (!hit) return json({ error: "Not sent by the Mac yet" }, 503);
  let [code, body] = hit;
  if (body?.now_utc) {                             // the snapshot's clock runs on, unless the store itself has a fixed clock
    const made = Date.parse((merged(mac, cloud, silent()) === mac.reads ? mac : cloud).made_utc), t = Date.parse(body.now_utc);
    if (Math.abs(t - made) < 180e3) body = { ...body, now_utc: new Date().toISOString().slice(0, 19) + "Z" };
  }
  return json(body, code);
}
async function answerPost(url, body) {
  const path = new URL(url, "https://desk.invalid").pathname;
  if (path === "/api/chat") return json({ error: "Ask Claude answers on the Mac page only." }, 503);
  try {
    const approve = path.startsWith("/api/ticket/") && body.approve !== false;
    const r = await command("post", { path, body, approve });
    return r.ok ? json(r) : json({ error: r.error }, 400);
  } catch (e) { return json({ error: e.message || String(e) }, 400); }
}
class CloudEvents {
  static CONNECTING = 0; static OPEN = 1; static CLOSED = 2;
  constructor() { this.readyState = 1; this.h = {}; streams.add(this); setTimeout(() => { this.fire("hello", JSON.stringify({ conn: connName() })); }, 0); }
  addEventListener(n, f) { (this.h[n] ||= []).push(f); }
  fire(n, data) { (this.h[n] || []).forEach((f) => f({ data })); }
  close() { this.readyState = 2; streams.delete(this); }
}
function emit(_, obj) { streams.forEach((s) => s.onmessage?.({ data: JSON.stringify(obj) })); }
function takeOver() {
  const own = (u) => new URL(typeof u === "string" ? u : u.url, location.href).pathname.startsWith("/api/") && new URL(typeof u === "string" ? u : u.url, location.href).origin === location.origin;
  globalThis.fetch = async (u, opt = {}) => !own(u) ? fetch0(u, opt) : (opt.method || "GET") === "GET" ? answerRead(String(u)) : answerPost(String(u), JSON.parse(opt.body || "{}"));
  globalThis.EventSource = CloudEvents;
}

// ---- asking the Mac -------------------------------------------------------------------------------------------------
async function inbox() {
  if (me.inbox) return me.inbox;
  const i = (await gh("/issues?state=open&per_page=50&sort=created&direction=asc")).find((x) => x.title === "inbox" && !x.pull_request);
  if (!i) throw new Error("The Mac has not opened its inbox yet. Start the link on the Mac.");
  await put("inbox", me.inbox = i.number);
  return me.inbox;
}
async function command(kind, { path, body, approve } = {}) {
  const cmd = { id: crypto.randomUUID(), at: new Date().toISOString().slice(0, 19) + "Z", kind, path, body };
  if (approve) {
    if (ageOf(mac) > LATE_MS) throw new Error("Your Mac is silent, so nothing was sent. A ticket needs the Mac awake.");
    if (!mac.may?.taps) throw new Error("Approving from the phone is switched off. Approve it on the Mac.");
    if (!me.cred) throw new Error("Set up Face ID first: tap the line at the top.");
    const row = (mac.reads?.tickets?.[1] || []).find((t) => t.id === decodeURIComponent(path.split("/").pop()));
    if (!row) throw new Error("The ticket is no longer there.");
    cmd.seen = seenOf(row);
    let a;
    try {
      a = await navigator.credentials.get({ publicKey: { challenge: await challengeOf(cmd), rpId: location.hostname, userVerification: "required", timeout: 60000, allowCredentials: [{ type: "public-key", id: unb64(me.cred) }] } });
    } catch { throw new Error("Face ID was not confirmed. Nothing was sent."); }
    cmd.sig = { client: b64(a.response.clientDataJSON), auth: b64(a.response.authenticatorData), sig: b64(a.response.signature) };
  }
  const send = async () => gh(`/issues/${await inbox()}/comments`, { method: "POST", body: { body: await seal(me.cmd, "cmd", cmd) } });
  try { await send(); } catch (e) { if (![404, 410].includes(e.status)) throw e; me.inbox = null; await send(); }       // the Mac made a new inbox
  if (kind === "hello") return { ok: true };
  if (ageOf(mac) > LATE_MS) { left.push(cmd.id); status(); return { ok: true, queued: true }; }          // it waits in the inbox until the Mac wakes; the Mac drops what got too old
  const ans = await new Promise((ok) => {
    waiting.set(cmd.id, ok); status();
    const t0 = Date.now(), tick = setInterval(() => {
      if (!waiting.has(cmd.id)) return clearInterval(tick);
      if (Date.now() - t0 > WAIT_MS) { clearInterval(tick); waiting.delete(cmd.id); ok({ ok: false, error: approve ? "No answer from your Mac yet. Look at the ticket before you try again: it may have been sent." : "No answer from your Mac yet. It does this when it is back." }); }
      else poll();
    }, WAIT_POLL_MS);
  });
  status();
  return ans;
}
let helloAt = 0;
async function hello() {
  if (document.hidden || Date.now() - helloAt < HELLO_MS) return;
  helloAt = Date.now();
  try {
    await command("hello");
    if (silent() && ageOf(cloud) > SILENT_MS) await gh("/actions/workflows/standby.yml/dispatches", { method: "POST", body: { ref: "main" } });
  } catch { /* reading still works without it; the state line tells when GitHub refuses */ }
}

// ---- the desk page itself ----------------------------------------------------------------------------------------------
export function moduleUrls(files, entry, make) {
  const urls = {}, busy = new Set();
  const visit = (p) => {
    if (urls[p]) return urls[p];
    if (!(p in files) || busy.has(p)) throw new Error("the page cannot be put together: " + p);
    busy.add(p);
    const src = files[p].replace(/(\bfrom\s*|\bimport\s*)"((?:\.\/|\/static\/)[^"\n]+)"/g, (_, a, q) => `${a}"${visit(q[0] === "/" ? q : p.replace(/[^/]+$/, "") + q.slice(2))}"`);
    busy.delete(p);
    return urls[p] = make(src);
  };
  return visit(entry);
}
async function getApp(wait) {
  const kept = await get("app").catch(() => null);
  const fresh = (async () => { const b = await file("app", "app.bin", "app"); if (b) await put("app", b); return b; })();
  if (kept && !wait) { fresh.catch(() => {}); return open(me.view, "app", kept); }        // the new version shows at the next start
  const b = (await fresh.catch(() => null)) || kept;
  if (!b) throw new Error("Your Mac has not sent the page yet. Start the link on the Mac and try again.");
  return open(me.view, "app", b);
}
async function openDesk() {
  const { files } = await getApp();
  const blob = (s) => URL.createObjectURL(new Blob([s], { type: "text/javascript" }));
  const page = new DOMParser().parseFromString(files["/static/index.html"], "text/html");
  const css = document.createElement("style");
  css.textContent = [...page.querySelectorAll('link[rel="stylesheet"]')].map((l) => files[l.getAttribute("href")] || "").join("\n");
  document.head.append(css);
  document.body.classList.add(...page.body.classList, "is-open");
  $("sh-start").hidden = true; $("sh-bar").hidden = false;
  document.body.append(...[...page.body.children].filter((e) => !["SCRIPT", "NOSCRIPT"].includes(e.tagName)));
  takeOver();
  for (const s of page.querySelectorAll("script[src]:not([type=module])")) await new Promise((ok, no) => { const n = document.createElement("script"); n.src = blob(files[s.getAttribute("src")]); n.onload = ok; n.onerror = no; document.head.append(n); });
  const main = page.querySelector("script[type=module]").getAttribute("src");
  await import(moduleUrls(files, main, blob));
}

// ---- start, menu --------------------------------------------------------------------------------------------------------
const say = (t, { pair = false, retry = false } = {}) => { $("sh-text").textContent = t; $("sh-pair").hidden = !pair; $("sh-retry").hidden = !retry; };
export function readCode(t) {
  const flat = t.replace(/\s+/g, ""), m = /DESK1\.([A-Za-z0-9_-]+)/.exec(flat);                // also with a word or a quote around it
  if (!m) throw new Error(/(github_pat|ghp)_/.test(flat) ? "This is the GitHub key. It belongs in the Terminal on your Mac. The code for this box starts with DESK1."
    : flat ? "This is not the pairing code: it starts with DESK1. On the Mac run: python3 -m desk.cloud code" : "The box is empty. Paste the code that starts with DESK1.");
  let c = null;
  try { c = JSON.parse(dec.decode(unb64(m[1]))); } catch { /* below */ }
  if (!c || !/^[\w.-]+\/[\w.-]+$/.test(c.r || "") || !c.t || unb64(c.v || "").length !== 32 || unb64(c.c || "").length !== 32) throw new Error(`A part of the code is missing: ${flat.length} characters arrived. On the Mac run: python3 -m desk.cloud code`);
  return c;
}
async function pair(t) {
  const c = readCode(t);
  me = { repo: c.r, token: c.t, view: await importKey(c.v), cmd: await importKey(c.c) };
  const b = await file("mac", "view.bin");
  if (!b) throw new Error("The key works, but your Mac has not sent anything yet. Start the link on the Mac.");
  await open(me.view, "view", b);
  await wipe();
  for (const k of ["repo", "token", "view", "cmd"]) await put(k, me[k]);
  navigator.storage?.persist?.();
}
async function setPasskey() {
  let c;
  try {
    c = await navigator.credentials.create({ publicKey: { challenge: crypto.getRandomValues(new Uint8Array(32)), rp: { id: location.hostname, name: "Desk" }, user: { id: crypto.getRandomValues(new Uint8Array(16)), name: "desk", displayName: "Desk" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }], authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "discouraged" }, timeout: 60000 } });
  } catch { throw new Error("Face ID was not set up."); }
  const r = await command("passkey", { body: { id: b64(c.rawId), pub: b64(c.response.getPublicKey()) } });
  if (r.queued) throw new Error("Your Mac is silent. Try again when it is awake.");
  if (!r.ok) throw new Error(r.error);
  await put("cred", me.cred = b64(c.rawId));
  return mac.may?.taps ? "Face ID is set up. You can approve tickets here." : "Face ID is set up. Approving from the phone is still switched off on the Mac.";
}
function ask(title, p, yes) {
  const d = $("sh-ask");
  $("sh-at").textContent = title; $("sh-ap").textContent = p; d.querySelector("[data-ans=yes]").textContent = yes;
  d.showModal();
  return new Promise((ok) => { d.onclick = (e) => { const b = e.target.closest("[data-ans]"); if (b) { d.close(); ok(b.dataset.ans === "yes"); } }; d.oncancel = () => ok(false); });
}
const about = (t) => { $("sh-about").textContent = t; };
async function menu(what) {
  const d = $("sh-menu");
  if (what === "close") return d.close();
  try {
    if (what === "refresh") { about("Asking your Mac."); helloAt = 0; await hello(); for (let i = 0; i < 8; i++) { if (await poll()) break; await new Promise((r) => setTimeout(r, 2500)); } about($("sh-state").innerText); }
    if (what === "passkey") { about("Follow the phone's question."); about(await setPasskey()); }
    if (what === "halt" && mac?.may?.halt === false) about("Stopping from the phone is switched off on the Mac.");
    else if (what === "halt" && await ask("Stop the desk?", "The desk makes and sends no new tickets, and that includes tickets that close a position. Orders already at the broker and the 09:15 bot go on. You start the desk again on the Mac.", "Stop the desk")) {
      about("Sending."); const r = await command("halt");
      about(r.queued ? "Your Mac is silent. It stops the desk when it wakes." : r.ok ? "The desk is stopped. Start it again on the Mac." : r.error);
    }
    if (what === "forget" && await ask("Forget this phone?", "Keys and figures are deleted from this phone. To shut its access for good, also delete its key on GitHub.", "Forget this phone")) {
      await wipe(); try { localStorage.clear(); } catch { /* none */ } location.reload();
    }
  } catch (e) { about(e.message || String(e)); }
}
async function start() {
  say("Opening.");
  $("sh-pair").onsubmit = async (e) => {
    e.preventDefault();
    const b = e.target.querySelector("button"); b.disabled = true; $("sh-text").textContent = "Checking the code.";
    try { await pair($("sh-code").value); $("sh-code").value = ""; location.reload(); } catch (err) { me = null; say(err.message || String(err), { pair: true }); } finally { b.disabled = false; }
  };
  $("sh-retry").onclick = () => location.reload();
  $("sh-state").onclick = () => { about(mac ? `${$("sh-state").innerText}\n${mac.may?.commands ? "Marks and notices you change here are done by your Mac." : "This phone can only read."}` : ""); $("sh-menu").showModal(); };
  $("sh-menu").onclick = (e) => { const b = e.target.closest("[data-do]"); if (b) menu(b.dataset.do); };
  navigator.serviceWorker?.register("sw.js").catch(() => {});
  const token = await get("token").catch(() => null);
  if (!token) return say("Paste the pairing code from your Mac. It stays on this phone.", { pair: true });
  me = { token, repo: await get("repo"), view: await get("view"), cmd: await get("cmd"), cred: await get("cred"), inbox: await get("inbox") };
  try {
    highest = (await get("seq")) || 0;
    for (const [k, set] of [["mac", (v) => (mac = v)], ["cloud", (v) => (cloud = v)]]) { const b = await get(k); if (b) set(await open(me.view, "view", b)); }
    if (mac?.desk_down) { const g = await get("good"); if (g) mac.reads = (await open(me.view, "view", g)).reads; }
    if (!mac?.reads) await poll();
    if (!mac?.reads) throw new Error(trouble || "Your Mac has not sent any figures yet.");
    if (silent() && !cloud) await poll();
    status();
    await openDesk();
  } catch (e) { console.error(e); return say(e.message || String(e), { retry: true, pair: e instanceof Refused || /key/.test(e.message) }); }
  poll().then(hello);
  setInterval(() => { if (!document.hidden) { poll(); hello(); } }, POLL_MS);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { poll(); hello(); } });
}
if (globalThis.document) start();
