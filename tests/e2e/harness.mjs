// End-to-end harness: the real extension in Chromium, with the real helper installed by the real
// install.sh into a throwaway HOME whose Chromium profile is the test browser's profile. Only the
// Claude Code CLI is replaced (fake-claude.mjs), unless TIDY_E2E_LIVE=1 uses the real one.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(here, '../..');
export const EXT = join(ROOT, 'extension');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function waitFor(fn, { timeout = 10000, interval = 100, msg = 'condition' } = {}) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    last = await fn();
    if (last) return last;
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${msg} (last=${JSON.stringify(last)})`);
}

/** Tabs for a "messy window": two tasks spread over several sites, plus a stray tab. */
export const SITES = [
  ['https://docs.python.org/3/library/asyncio.html', 'asyncio — Asynchronous I/O — Python docs'],
  ['https://www.lisbon-hotels.example/alfama', 'Hotels in Alfama, Lisbon'],
  ['https://stackoverflow.com/questions/1/asyncio-timeout', 'python - asyncio wait_for timeout - Stack Overflow'],
  ['https://flights.example/lis', 'Cheap flights to Lisbon (LIS)'],
  ['https://pypi.org/project/aiohttp/', 'aiohttp · PyPI (python)'],
  ['https://news.example/today', 'Morning news'],
  ['https://www.booking.example/lisbon', 'Lisbon apartments · booking'],
  ['https://stackoverflow.com/questions/2/python-gather', 'python - asyncio.gather order - Stack Overflow'],
];

/**
 * Launch Chromium with the extension. `helper: 'fake' | 'live' | 'none'`.
 * Returns { ctx, sw, extId, home, claudeLog, close }.
 */
export async function launch({ helper = 'fake', deviceScaleFactor = 1, headless = true, realNetwork = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'tidy-e2e-home-'));
  // Chromium reads NativeMessagingHosts/ from its profile dir; use the dir install.sh registers in.
  const profile =
    process.platform === 'darwin'
      ? join(home, 'Library', 'Application Support', 'Chromium')
      : join(home, '.config', 'chromium');
  mkdirSync(profile, { recursive: true });
  const claudeLog = join(home, 'claude-args.jsonl');

  if (helper !== 'none') {
    let claudeBin;
    if (helper === 'live') {
      claudeBin = execFileSync('bash', ['-lc', 'command -v claude']).toString().trim();
    } else {
      // The helper runs claude with PATH=/usr/bin:/bin and a scrubbed env, so bake in absolute paths.
      claudeBin = join(home, 'fake-claude');
      writeFileSync(
        claudeBin,
        `#!/bin/bash\nexport FAKE_CLAUDE_LOG=${JSON.stringify(claudeLog)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(here, 'fake-claude.mjs'))} "$@"\n`,
      );
      chmodSync(claudeBin, 0o755);
    }
    execFileSync(join(ROOT, 'install.sh'), ['--claude', claudeBin, '--node', process.execPath], {
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: '', XDG_DATA_HOME: '', XDG_STATE_HOME: '' },
      stdio: 'pipe',
    });
    if (!existsSync(join(profile, 'NativeMessagingHosts', 'dev.tidytabs.claude.json'))) {
      throw new Error('install.sh did not register the helper in the test profile');
    }
  }

  const ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless,
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent('serviceworker');
  const extId = new URL(sw.url()).host;

  // Serve every https test site locally so no real network is used.
  if (!realNetwork)
    await ctx.route(/^https:\/\//, (route) => {
      const url = route.request().url();
      const title = (SITES.find(([u]) => u === url) || [url, url])[1];
      return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html><title>${title}</title><h1>${title}</h1>`,
      });
    });

  return {
    ctx,
    sw,
    extId,
    home,
    claudeLog,
    claudeCalls: () =>
      existsSync(claudeLog)
        ? readFileSync(claudeLog, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [],
    close: () => ctx.close(),
  };
}

/** Open all SITES as tabs in one window (plus whatever tab the context started with). */
export async function openSites(ctx) {
  const pages = [];
  for (const [url] of SITES) {
    const p = await ctx.newPage();
    await p.goto(url);
    pages.push(p);
  }
  return pages;
}

/** Window tabs as seen by the extension: [{title, groupId}], in tab-strip order. */
export function tabState(sw) {
  return sw.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    const groups = await chrome.tabGroups.query({});
    const title = new Map(groups.map((g) => [g.id, g.title.replace(/\u200B+$/, '')])); // drop our marker
    return tabs
      .sort((a, b) => a.windowId - b.windowId || a.index - b.index)
      .map((t) => ({ title: t.title, url: t.url, group: t.groupId === -1 ? null : title.get(t.groupId) }));
  });
}

/** Open the popup page as a tab in the same window and click "Tidy now". Resolves with the popup page. */
export async function tidyFromPopup(ctx, extId) {
  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${extId}/popup.html`);
  await popup.click('#tidy');
  await waitFor(() => popup.evaluate(() => !document.getElementById('tidy').disabled), {
    timeout: 60000,
    msg: 'tidy run to finish',
  });
  return popup;
}

/** Make the fake claude group by this table from now on: [[label, regexSource], …] in reply order. */
export function setFakeTopics(b, topics) {
  const f = join(b.home, 'fake-claude');
  const s = readFileSync(f, 'utf8').replace(/^export FAKE_TOPICS=.*\n/m, '');
  writeFileSync(
    f,
    s.replace('#!/bin/bash\n', `#!/bin/bash\nexport FAKE_TOPICS=${JSON.stringify(JSON.stringify(topics))}\n`),
  );
}

/**
 * Check the window against the last run's plan (lastRunFull.groups, in final order): every real
 * cluster sits together in one tab group with its label and nothing else in it; the leftovers ("Other")
 * sit together at the start or end, ungrouped (or in one group titled `otherGroup`); no other tab
 * groups are left over; pinned tabs stay first. Returns a list of problems (empty = good).
 */
export async function layoutProblems(sw, { otherGroup = '', kept = [], otherPosition = 'end' } = {}) {
  const { lastRunFull: run } = await sw.evaluate(() => chrome.storage.session.get('lastRunFull'));
  const st = await sw.evaluate(async () => {
    const [{ windowId }] = await chrome.tabs.query({ url: 'https://*/*' });
    const tabs = (await chrome.tabs.query({ windowId })).sort((a, b) => a.index - b.index);
    const groups = await chrome.tabGroups.query({ windowId });
    return {
      tabs: tabs.map((t) => ({ id: t.id, pinned: t.pinned, groupId: t.groupId, url: t.url })),
      groups: groups.map((g) => ({ id: g.id, title: g.title, color: g.color })),
    };
  });
  const problems = [];
  if (!run?.groups) return ['no run record'];
  const MARK = '\u200B';
  // Hand-made groups kept as they are: same tabs, same title (no marker), together at the start.
  const unpinned = st.tabs.filter((t) => !t.pinned);
  let at = 0;
  const keptIds = new Set();
  for (const k of kept) {
    const block = unpinned.slice(at, at + k.ids.length);
    const g = st.groups.find((x) => x.title === k.title);
    if (!g) problems.push(`kept group "${k.title}" is gone (or its title changed)`);
    else if (block.map((t) => t.id).join() !== k.ids.join() || block.some((t) => t.groupId !== g.id))
      problems.push(`kept group "${k.title}" is not intact at the start: ${block.map((t) => t.id)} vs ${k.ids}`);
    at += k.ids.length;
    k.ids.forEach((id) => keptIds.add(id));
  }
  st.groups = st.groups.filter((g) => !kept.some((k) => k.title === g.title));
  for (const g of st.groups) if (!g.title.endsWith(MARK)) problems.push(`group "${g.title}" has no marker`);
  for (const g of st.groups) g.title = g.title.replace(/\u200B+$/, '');
  const isOther = (l) => /^(others?|misc\.?|miscellaneous|uncategori[sz]ed|unsorted|ungrouped)$/i.test(l.trim());
  let clusters = run.groups.map((g) => ({ label: g.label, ids: g.tabs.map((t) => t.id), other: isOther(g.label) }));
  // Tabs the browser refused to group (Phi-managed) join the leftovers, on the outer side.
  const refused = new Set(run.tabGroups?.ungroupable || []);
  if (refused.size) {
    clusters = clusters.map((c) => ({ ...c, ids: c.ids.filter((id) => !refused.has(id)) })).filter((c) => c.ids.length);
    const loose = { label: '(not groupable)', ids: [...refused], loose: true };
    clusters = otherPosition === 'start' ? [loose, ...clusters] : [...clusters, loose];
  }
  const pinnedSeen = st.tabs.findIndex((t) => !t.pinned);
  if (st.tabs.slice(pinnedSeen).some((t) => t.pinned)) problems.push('a pinned tab is after an unpinned one');
  const planned = new Set(clusters.flatMap((c) => c.ids));
  const order = st.tabs.filter((t) => planned.has(t.id)).map((t) => t.id);
  const expected = clusters.flatMap((c) => c.ids);
  if (order.join() !== expected.join()) problems.push(`order ${order} != plan ${expected}`);
  // Planned tabs form one run (internal pages such as the popup tab may only sit before or after it).
  const pos = st.tabs.map((t, i) => (planned.has(t.id) ? i : -1)).filter((i) => i >= 0);
  if (pos.length && pos.at(-1) - pos[0] + 1 !== pos.length)
    problems.push('a non-planned tab sits inside the tidied tabs');
  const byId = new Map(st.tabs.map((t) => [t.id, t]));
  const title = new Map(st.groups.map((g) => [g.id, g.title]));
  const usedGroups = new Set();
  for (const c of clusters) {
    const gids = new Set(c.ids.map((id) => byId.get(id)?.groupId));
    const want = c.other ? otherGroup : c.label;
    const real = !c.other && !c.loose && c.ids.length >= 2 && clusters.filter((x) => !x.other).length > 0;
    const grouped = c.other ? !!otherGroup : real;
    if (!grouped) {
      if ([...gids].some((g) => g !== -1)) problems.push(`"${c.label}" tabs should be ungrouped, are in ${[...gids]}`);
      continue;
    }
    if (gids.size !== 1 || gids.has(-1)) {
      problems.push(`"${c.label}" tabs are not in exactly one group (${[...gids]})`);
      continue;
    }
    const [gid] = gids;
    usedGroups.add(gid);
    if (title.get(gid) !== want) problems.push(`group for "${c.label}" is titled "${title.get(gid)}", want "${want}"`);
    const members = st.tabs.filter((t) => t.groupId === gid).map((t) => t.id);
    if (members.length !== c.ids.length) problems.push(`group "${want}" also holds other tabs (${members})`);
  }
  for (const g of st.groups) if (!usedGroups.has(g.id)) problems.push(`stale group "${g.title}" left in the window`);
  return problems;
}

/**
 * Make chrome.tabs.group in the extension behave like Phi: any call that includes a tab whose URL
 * matches `re` ("Phi-managed" bookmark/pinned/AI tabs) is rejected as a whole, with Phi's message.
 */
export function simulatePhi(sw, re) {
  return sw.evaluate((re) => {
    const real = chrome.tabs.group.bind(chrome.tabs);
    chrome.tabs.group = async (opts) => {
      const tabs = await Promise.all(opts.tabIds.map((id) => chrome.tabs.get(id)));
      if (tabs.some((t) => new RegExp(re).test(t.url)))
        throw new Error('Phi-managed tabs (bookmark / pinned / AI) cannot be added to tab groups.');
      return real(opts);
    };
  }, re);
}
