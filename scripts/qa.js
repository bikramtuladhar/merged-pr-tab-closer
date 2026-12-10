#!/usr/bin/env node
// End-to-end QA: loads the extension into a real Chromium and checks that
// merged PR tabs are detected, grouped and closed, including tabs Chrome has
// discarded (asleep, no content script) and tabs restored after a restart.
//
//   node scripts/qa.js [extension-dir]
//
// Needs Node 22+ (global fetch and WebSocket) and a Chromium that still accepts
// --load-extension: Chrome for Testing or Chromium, not branded Google Chrome.
// Set CHROME to its binary, or the newest Chromium in Playwright's browser
// cache is used. Uses public cli/cli PRs, so it needs network access to
// github.com. The browser runs in a throwaway profile and is closed at the end.
//
// The script talks only to the extension's service worker over the DevTools
// protocol, never to the tabs, so Chrome treats the tabs as it would for a
// user. (Playwright attaches to every tab, and discarding an attached tab
// crashes Chromium.)
const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const EXT = path.resolve(process.argv[2] || path.join(__dirname, ".."));
const PORT = Number(process.env.QA_PORT) || 9333;
// Chrome derives an unpacked extension's ID from its path.
const EXT_ID = [...crypto.createHash("sha256").update(EXT).digest("hex").slice(0, 32)]
  .map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
const PRS = {
  merged: "https://github.com/cli/cli/pull/15306",
  merged2: "https://github.com/cli/cli/pull/1",
  open: "https://github.com/cli/cli/pull/15310",
  closed: "https://github.com/cli/cli/pull/15307", // closed without merging
};

function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const cache = process.platform === "darwin"
    ? path.join(os.homedir(), "Library/Caches/ms-playwright")
    : process.platform === "win32"
      ? path.join(process.env.LOCALAPPDATA || "", "ms-playwright")
      : path.join(os.homedir(), ".cache/ms-playwright");
  const builds = fs.existsSync(cache)
    ? fs.readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort((a, b) => b.split("-")[1] - a.split("-")[1])
    : [];
  const candidates = [
    "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
    "chrome-linux64/chrome",
    "chrome-linux/chrome",
    "chrome-win64/chrome.exe",
    "chrome-win/chrome.exe",
  ];
  for (const b of builds) {
    for (const c of candidates) {
      const p = path.join(cache, b, c);
      if (fs.existsSync(p)) return p;
    }
  }
  console.error("No Chromium found. Set CHROME to a Chrome for Testing or Chromium binary (e.g. `npx playwright install chromium`).");
  process.exit(2);
}

const EXE = findChrome();
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), "merged-pr-qa-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  — " + extra : ""}`);
  if (!ok) failures++;
};

let current; // the running browser, so it can be closed on error
async function launch(extra = []) {
  const proc = spawn(EXE, [
    `--user-data-dir=${PROFILE}`, `--remote-debugging-port=${PORT}`, "--no-first-run", "--no-default-browser-check",
    "--disable-search-engine-choice-screen", "--use-mock-keychain", "--password-store=basic",
    `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, ...extra,
  ], { stdio: "ignore" });
  let id = 0;
  let ws;
  const pending = new Map();
  const reqs = new Map(); // hovercard requests the service worker made

  const onMessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    const r = m.params && reqs.get(m.params.requestId);
    if (m.method === "Network.requestWillBeSent" && m.params.request.url.includes("/hovercard")) {
      reqs.set(m.params.requestId, { url: m.params.request.url, xrw: m.params.request.headers["X-Requested-With"], cookie: null, status: null, blocked: [] });
    } else if (m.method === "Network.requestWillBeSentExtraInfo" && r) {
      r.cookie = m.params.headers.cookie || m.params.headers.Cookie || "";
      r.blocked = (m.params.associatedCookies || []).filter((c) => c.blockedReasons?.length).map((c) => `${c.cookie.name}:${c.blockedReasons}`);
    } else if (m.method === "Network.responseReceived" && r) {
      r.status = m.params.response.status;
    }
  };
  const send = (method, params = {}) => new Promise((res) => {
    const i = ++id;
    pending.set(i, res);
    ws.send(JSON.stringify({ id: i, method, params }));
  });

  // Attach to this extension's service worker (Chrome runs its own component
  // extensions too, some also named background.js).
  async function connect() {
    let sw;
    for (let i = 0; i < 60 && !sw; i++) {
      await sleep(500);
      try {
        const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
        sw = list.find((t) => t.type === "service_worker" && t.url === `chrome-extension://${EXT_ID}/background.js`);
      } catch { /* browser still starting */ }
    }
    if (!sw) throw new Error(`service worker of extension ${EXT_ID} not found. Is ${EXT} an unpacked extension, and does this browser accept --load-extension?`);
    try { ws?.close(); } catch {}
    ws = new WebSocket(sw.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    ws.onmessage = onMessage;
    await send("Network.enable");
    await send("Runtime.enable");
  }
  await connect();
  // Let install/startup settle so we're not attached to a worker that's being replaced.
  await sleep(1500);
  await connect();

  // Run a function (given as source) in the service worker; reconnect and retry
  // if the worker was restarted underneath us.
  const evaluate = async (fn) => {
    let last;
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await Promise.race([
        send("Runtime.evaluate", { expression: `(${fn})()`, awaitPromise: true, returnByValue: true }),
        sleep(45000).then(() => ({ timeout: true })),
      ]);
      if (!r.timeout && !r.error && !r.result?.exceptionDetails) return r.result?.result?.value;
      last = r.timeout ? "timeout" : JSON.stringify(r.error || r.result.exceptionDetails.exception?.description);
      console.log(`  (retrying after: ${last})`);
      await connect();
    }
    throw new Error(last);
  };
  const close = async () => {
    try { ws.close(); } catch {}
    proc.kill("SIGTERM");
    await Promise.race([new Promise((r) => proc.on("exit", r)), sleep(8000)]);
    await sleep(1500); // let Chrome release the profile
    current = null;
  };
  current = { proc, close };
  return { evaluate, reqs: () => [...reqs.values()], close };
}

const STATE = `async () => {
  const tabs = await chrome.tabs.query({});
  const groups = await chrome.tabGroups.query({ title: "Merged PRs" });
  const gids = new Set(groups.map((g) => g.id));
  return {
    badge: await chrome.action.getBadgeText({}),
    tabs: tabs.map((t) => ({ url: t.url || t.pendingUrl, status: t.status, discarded: t.discarded, grouped: gids.has(t.groupId) })),
  };
}`;
async function waitBadge(b, want, ms = 20000) {
  const end = Date.now() + ms;
  let s;
  while (Date.now() < end) {
    s = await b.evaluate(STATE);
    if (s.badge === want) return s;
    await sleep(500);
  }
  return s;
}
const prTabs = (s) => s.tabs.filter((t) => t.url && t.url.includes("/pull/"));
const desc = (s) => prTabs(s)
  .map((t) => `${t.url.split("/pull/")[1]}[${t.status}${t.discarded ? ",discarded" : ""}${t.grouped ? ",grouped" : ""}]`)
  .join(" ");
const groupedRight = (s) => {
  const by = Object.fromEntries(s.tabs.map((t) => [t.url, t]));
  return by[PRS.merged]?.grouped && by[PRS.merged2]?.grouped && !by[PRS.open]?.grouped && !by[PRS.closed]?.grouped;
};

// Open the PRs in background tabs and wait for them to load.
async function openPRs(b) {
  await b.evaluate(`async () => {
    const urls = ${JSON.stringify(Object.values(PRS))};
    for (const url of urls) await chrome.tabs.create({ url, active: false });
    const end = Date.now() + 30000;
    while (Date.now() < end) {
      const t = await chrome.tabs.query({ url: "https://github.com/*/*/pull/*" });
      if (t.length === urls.length && t.every((x) => x.status === "complete")) return;
      await new Promise((r) => setTimeout(r, 300));
    }
  }`);
}

async function main() {
  console.log(`Extension: ${EXT}\nBrowser:   ${EXE}\n`);

  console.log("# Scenario 1: tabs discarded by Chrome");
  let b = await launch();
  // Visit github.com once so it sets its own (signed-out) cookies, to check they're sent.
  await b.evaluate(`async () => {
    for (let i = 0; i < 10; i++) {
      try { await fetch("https://github.com/cli/cli", { credentials: "include" }); return; }
      catch { await new Promise((r) => setTimeout(r, 1000)); }
    }
  }`);
  await openPRs(b);
  let s = await waitBadge(b, "2");
  check("loaded tabs: badge counts 2 merged", s.badge === "2", `badge="${s.badge}" ${desc(s)}`);
  check("loaded tabs: no hovercard requests", b.reqs().length === 0, `${b.reqs().length}`);

  await b.evaluate(`async () => {
    for (const t of await chrome.tabs.query({ url: "https://github.com/*/*/pull/*" })) await chrome.tabs.discard(t.id);
  }`);
  await sleep(2000);
  s = await waitBadge(b, "2");
  check("all PR tabs discarded", prTabs(s).length === 4 && prTabs(s).every((t) => t.discarded), desc(s));
  check("discarded: badge still counts 2 merged", s.badge === "2", `badge="${s.badge}"`);
  check("discarded: merged tabs grouped, open/closed not", groupedRight(s), desc(s));
  const r1 = b.reqs();
  check("discarded: one hovercard request per PR", r1.length === 4 && r1.every((r) => r.status === 200),
    r1.map((r) => `${r.url.split("/pull/")[1]}→${r.status}`).join(", "));
  check("hovercard requests send X-Requested-With", r1.length > 0 && r1.every((r) => r.xrw === "XMLHttpRequest"));
  check("hovercard requests carry github.com cookies", r1.length > 0 && r1.every((r) => r.cookie && r.cookie.includes("_gh_sess")),
    r1[0] ? `sent: ${(r1[0].cookie || "(none)").split(";").map((c) => c.split("=")[0].trim()).join(",")}; blocked: ${JSON.stringify(r1[0].blocked)}` : "");

  // What clicking the toolbar icon runs (a click can't be dispatched from script).
  await b.evaluate(`async () => {
    const merged = await findMergedTabs();
    if (merged.length) await chrome.tabs.remove(merged.map((t) => t.id));
    await refresh();
  }`);
  s = await waitBadge(b, "");
  check("icon click: only merged tabs closed, badge cleared",
    s.badge === "" && prTabs(s).length === 2 && prTabs(s).every((t) => t.url === PRS.open || t.url === PRS.closed), desc(s));
  check("icon click: remaining tabs not woken up", prTabs(s).every((t) => t.discarded), desc(s));
  check("icon click: not-merged results reused from cache", b.reqs().length === 4, `${b.reqs().length} requests in total`);
  await b.close();

  console.log("\n# Scenario 2: tabs restored after restarting the browser");
  fs.rmSync(PROFILE, { recursive: true, force: true });
  b = await launch();
  await openPRs(b);
  await waitBadge(b, "2");
  await b.close();
  b = await launch(["--restore-last-session"]);
  await sleep(1500);
  s = await b.evaluate(STATE);
  // Chromium may load restored tabs right away or leave them unloaded; either
  // way they must be counted.
  console.log(`  right after restart: ${desc(s)}`);
  check("PR tabs restored", prTabs(s).length === 4, `${prTabs(s).length}`);
  s = await waitBadge(b, "2");
  check("restored: badge counts 2 merged", s.badge === "2", `badge="${s.badge}" ${desc(s)}`);
  check("restored: merged tabs grouped, open/closed not", groupedRight(s), desc(s));
  console.log(`  hovercard requests after restart: ${b.reqs().length}`);
  await b.close();
}

main()
  .catch((e) => { console.error(e); failures = failures || -1; })
  .finally(async () => {
    if (current) await current.close().catch(() => {});
    fs.rmSync(PROFILE, { recursive: true, force: true });
    if (failures === -1) process.exit(2);
    console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
    process.exit(failures ? 1 : 0);
  });
