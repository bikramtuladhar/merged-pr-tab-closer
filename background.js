importScripts("shared.js");

const PR_TAB_PATTERN = "https://github.com/*/*/pull/*";
const GROUP_TITLE = "Merged PRs";
const GROUP_COLOR = "purple";

// Tabs that haven't loaded (restored after a restart, or discarded by Chrome
// to save memory) run no content script. For those, ask GitHub for the PR's
// small hovercard (~4 KB) instead of the full page, with the user's own
// GitHub session so private repos work too.
const NOT_MERGED_TTL = 5 * 60 * 1000; // a merged PR stays merged; recheck others after this
const fetchCache = new Map(); // "owner/repo/n" -> { merged, at } or { pending }

function prKey(url) {
  try {
    const u = new URL(url);
    const m = u.hostname === "github.com" && u.pathname.match(PR_PATH_RE);
    return m ? `${m[1]}/${m[2]}/${m[3]}` : null;
  } catch {
    return null;
  }
}

async function fetchMerged(key) {
  const hit = fetchCache.get(key);
  if (hit) {
    if (hit.pending) return hit.pending;
    if (hit.merged || Date.now() - hit.at < NOT_MERGED_TTL) return hit.merged;
  }
  const pending = (async () => {
    try {
      const res = await fetch(`https://github.com/${key.replace(/\/(\d+)$/, "/pull/$1")}/hovercard`, {
        credentials: "include",
        headers: { "X-Requested-With": "XMLHttpRequest", Accept: "text/html" },
      });
      if (!res.ok) throw new Error(String(res.status));
      const html = await res.text();
      // Match the title only: completed issues reuse the State--merged class.
      const merged = /title="Status: Merged"/.test(html);
      fetchCache.set(key, { merged, at: Date.now() });
      return merged;
    } catch {
      fetchCache.delete(key); // offline, signed out, rate limited: try again next refresh
      return false;
    }
  })();
  fetchCache.set(key, { pending });
  return pending;
}

async function isTabMerged(tab) {
  if (!tab.discarded && tab.status !== "unloaded") {
    try {
      const reply = await chrome.tabs.sendMessage(tab.id, { type: "check" });
      return !!(reply && reply.merged);
    } catch {
      // A loading tab will report itself once its content script runs.
      if (tab.status === "loading") return false;
      // Otherwise it has no content script; fall through to the fetch.
    }
  }
  const key = prKey(tab.url || tab.pendingUrl);
  return key ? fetchMerged(key) : false;
}

// Ask every open PR tab whether its PR is merged.
async function findMergedTabs() {
  const tabs = await chrome.tabs.query({ url: PR_TAB_PATTERN });
  const checks = await Promise.all(tabs.map(async (tab) => ((await isTabMerged(tab)) ? tab : null)));
  return checks.filter(Boolean);
}

// Put merged PR tabs into a "Merged PRs" group (one per window), and take
// tabs out of that group once they no longer show a merged PR.
async function syncGroups(mergedTabs) {
  const ourGroups = await chrome.tabGroups.query({ title: GROUP_TITLE });
  const ourGroupIds = new Set(ourGroups.map((g) => g.id));
  const groupByWindow = new Map(ourGroups.map((g) => [g.windowId, g.id]));
  const mergedIds = new Set(mergedTabs.map((t) => t.id));

  // Tabs in our group that aren't merged PRs any more (e.g. navigated away).
  const strays = (await chrome.tabs.query({}))
    .filter((t) => ourGroupIds.has(t.groupId) && !mergedIds.has(t.id))
    .map((t) => t.id);
  if (strays.length) await chrome.tabs.ungroup(strays).catch(() => {});

  // Merged PR tabs not in our group yet, per window. Pinned tabs can't be grouped.
  const byWindow = new Map();
  for (const t of mergedTabs) {
    if (t.pinned || ourGroupIds.has(t.groupId)) continue;
    if (!byWindow.has(t.windowId)) byWindow.set(t.windowId, []);
    byWindow.get(t.windowId).push(t.id);
  }
  for (const [windowId, tabIds] of byWindow) {
    try {
      const existing = groupByWindow.get(windowId);
      if (existing != null) {
        await chrome.tabs.group({ groupId: existing, tabIds });
      } else {
        const groupId = await chrome.tabs.group({ tabIds, createProperties: { windowId } });
        await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: GROUP_COLOR });
      }
    } catch { /* window closed or tabs moved meanwhile; next update retries */ }
  }
}

async function refresh() {
  const merged = await findMergedTabs();
  await syncGroups(merged);
  const n = merged.length;
  await chrome.action.setBadgeBackgroundColor({ color: "#8250df" });
  await chrome.action.setBadgeText({ text: n ? String(n) : "" });
  await chrome.action.setTitle({ title: n ? `Close ${n} merged PR tab${n > 1 ? "s" : ""}` : "No merged PR tabs" });
}

// Run refreshes one at a time so two tabs merging together can't create two groups.
let chain = Promise.resolve();
let timer;
function scheduleRefresh() {
  clearTimeout(timer);
  timer = setTimeout(() => { chain = chain.then(refresh).catch(() => {}); }, 300);
}

chrome.action.onClicked.addListener(() => {
  chain = chain.then(async () => {
    const merged = await findMergedTabs();
    if (merged.length) await chrome.tabs.remove(merged.map((t) => t.id));
    await refresh();
  }).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg) => { if (msg.type === "state") scheduleRefresh(); });
chrome.tabs.onRemoved.addListener(scheduleRefresh);
chrome.tabs.onUpdated.addListener((_id, info) => { if (info.url || info.status === "complete" || info.discarded !== undefined) scheduleRefresh(); });

// Tabs that were open before the extension was installed or reloaded have no
// content script yet, so add it to them.
async function injectIntoOpenTabs() {
  const tabs = await chrome.tabs.query({ url: PR_TAB_PATTERN });
  await Promise.all(tabs.map((tab) =>
    chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["shared.js", "content.js"] }).catch(() => {})
  ));
  scheduleRefresh();
}
chrome.runtime.onInstalled.addListener(injectIntoOpenTabs);
chrome.runtime.onStartup.addListener(scheduleRefresh);
