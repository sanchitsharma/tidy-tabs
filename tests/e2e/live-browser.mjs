// Real browser, real Claude (your subscription, via the helper install.sh sets up), real websites.
// Three tidies with new tabs opened inside groups in between; prints the tab strip and the layout check.
// Run: DISPLAY=:1 node tests/e2e/live-browser.mjs   (PHI=1 also simulates Phi's ungroupable tabs)
import { launch, layoutProblems, sleep, simulatePhi } from './harness.mjs';
const PROMPT = `Group the tabs by the task or activity the user is in the middle of:
one group per thing they are working on, not one group per website, product, or brand.
Prefer fewer, broader groups.
Labels are at most 3 words and name the task (e.g. "Extension setup", "Vietnam trip", "Code review"),
not a product or site (not "Password Management", not "GitHub Tools").
Always make one final group of Others for uncategorized tabs.`;
const URLS = [
  'https://docs.python.org/3/library/asyncio-task.html',
  'https://en.wikipedia.org/wiki/Lisbon',
  'https://developer.chrome.com/docs/extensions/reference/api/tabGroups',
  'https://www.bbc.com/news',
  'https://stackoverflow.com/questions/tagged/python-asyncio',
  'https://en.wikipedia.org/wiki/Alfama',
  'https://github.com/python/cpython',
  'https://developer.chrome.com/docs/extensions/reference/api/tabs',
  'https://www.allrecipes.com/recipe/11973/spaghetti-carbonara-ii/',
  'https://en.wikipedia.org/wiki/Bel%C3%A9m_Tower',
  'https://docs.python.org/3/library/asyncio-eventloop.html',
  'https://en.wikipedia.org/wiki/Premier_League',
  'https://developer.chrome.com/docs/webstore/publish',
  'https://en.wikipedia.org/wiki/Carbonara',
  'https://www.timeanddate.com/weather/',
  'https://en.wikipedia.org/wiki/Tram_28_(Lisbon)',
  'https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions',
  'https://en.wikipedia.org/wiki/Chess',
  'https://pypi.org/project/aiohttp/',
  'https://en.wikipedia.org/wiki/Past%C3%A9is_de_nata',
];
const b = await launch({ helper: 'live', headless: !process.env.DISPLAY, realNetwork: true });
let bad = 0;
const strip = async (label) => {
  const s = await b.sw.evaluate(async () => {
    const [{ windowId }] = await chrome.tabs.query({ url: 'https://*/*' });
    const tabs = (await chrome.tabs.query({ windowId })).sort((a, c) => a.index - c.index);
    const g = new Map((await chrome.tabGroups.query({ windowId })).map((x) => [x.id, x.title.replace(/\u200B+$/, '')]));
    return tabs.map((t) => ({ g: t.groupId === -1 ? '·' : g.get(t.groupId), u: t.url, p: t.pinned }));
  });
  console.log(`\n== ${label}`);
  for (const t of s)
    console.log(
      `  ${(t.p ? '[pinned] ' : '') + t.g}`.padEnd(26) + t.u.replace(/^https?:\/\/(www\.)?/, '').slice(0, 60),
    );
  const blocks = [];
  for (const t of s) if (blocks.at(-1) !== t.g) blocks.push(t.g);
  console.log('  blocks:', blocks.join(' | '));
};
const tidy = async (n) => {
  const popup = await b.ctx.newPage();
  await popup.goto(`chrome-extension://${b.extId}/popup.html`);
  await popup.click('#tidy');
  for (let i = 0; i < 240 && (await popup.evaluate(() => document.getElementById('tidy').disabled)); i++)
    await sleep(500);
  console.log(`\n-- tidy ${n}: ${await popup.textContent('#status')}`);
  await popup.close();
  await strip(`after tidy ${n}`);
  const problems = await layoutProblems(b.sw, { otherGroup: 'Others' });
  bad += problems.length;
  console.log('  checker:', JSON.stringify(problems));
};
try {
  await b.sw.evaluate(
    (p) =>
      chrome.storage.sync.set({
        groupingInstructions: p,
        claudeModel: 'haiku',
        maxGroups: 10,
        otherAsGroup: true,
        otherGroupName: 'Others',
        otherPosition: 'end',
        debugLogging: true,
      }),
    PROMPT,
  );
  if (process.env.PHI) await simulatePhi(b.sw, 'aiohttp|Tram_28|webstore/publish');
  const pages = [];
  for (const u of URLS) {
    const p = await b.ctx.newPage();
    pages.push(p);
    await p.goto(u, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  }
  await strip('before');
  await tidy(1);
  // Real use between tidies: open links from pages inside groups (Chrome adds them to that group), plus a plain new tab.
  await b.sw.evaluate(
    async (list) => {
      const tabs = await chrome.tabs.query({ url: 'https://*/*' });
      for (const [re, u] of list) {
        const opener = tabs.find((t) => new RegExp(re).test(t.url));
        const t = await chrome.tabs.create({ url: u, index: opener.index + 1, openerTabId: opener.id, active: false });
        if (opener.groupId !== -1) await chrome.tabs.group({ tabIds: [t.id], groupId: opener.groupId });
      }
    },
    [
      ['wiki/Lisbon$', 'https://en.wikipedia.org/wiki/Sintra'],
      ['api/tabGroups', 'https://en.wikipedia.org/wiki/Tennis'],
      ['cpython', 'https://docs.python.org/3/library/asyncio-queue.html'],
    ],
  );
  await sleep(4000);
  const extra = await b.ctx.newPage();
  await extra.goto('https://en.wikipedia.org/wiki/Football', { waitUntil: 'domcontentloaded' }).catch(() => {});
  await strip('after opening 4 new tabs');
  await tidy(2);
  await tidy(3);
} finally {
  await sleep(1500);
  await b.close();
}
process.exitCode = bad ? 1 : 0;
