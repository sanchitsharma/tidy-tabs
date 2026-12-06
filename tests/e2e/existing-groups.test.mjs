// Tidying a window that already has tab groups: our own (reused, renamed, dissolved), ours from before a
// browser restart (ids changed, so no longer recognised), the user's own, collapsed ones, groups mixed
// with loose tabs, pinned tabs and browser pages. After every run the layout must be clean: each task
// in one group, leftovers together at the start or end, no stale groups (see layoutProblems).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launch, openSites, setFakeTopics, layoutProblems, tidyFromPopup, simulatePhi } from './harness.mjs';

const PY = ['Python debugging', 'python|stackoverflow|pypi'];
const LIS = ['Trip to Lisbon', 'lisbon|flight|hotel|booking'];
const READ = ['Morning reading', 'news|weather'];
const COOK = ['Cooking', 'recipes|mail'];
const EXTRA = ['https://weather.example/', 'https://mail.example/inbox', 'https://recipes.example/pasta'];

async function setup() {
  const b = await launch();
  await openSites(b.ctx);
  for (const u of EXTRA) await (await b.ctx.newPage()).goto(u);
  return b;
}

/** The user's own groups (no marker), in tab-strip order: [{title, ids, collapsed}]. */
function handMade(b) {
  return b.sw.evaluate(async () => {
    const tabs = (await chrome.tabs.query({ url: 'https://*/*' })).sort((x, y) => x.index - y.index);
    const groups = (await chrome.tabGroups.query({})).filter((g) => !g.title.endsWith('\u200B'));
    const first = (g) => tabs.findIndex((t) => t.groupId === g.id);
    return groups
      .sort((x, y) => first(x) - first(y))
      .map((g) => ({
        title: g.title,
        collapsed: g.collapsed,
        ids: tabs.filter((t) => t.groupId === g.id).map((t) => t.id),
      }));
  });
}

async function tidy(b, topics, { otherGroup = '', keep = false, otherPosition = 'end' } = {}) {
  setFakeTopics(b, topics);
  const kept = keep ? await handMade(b) : [];
  const popup = await tidyFromPopup(b.ctx, b.extId);
  await popup.close();
  const problems = await layoutProblems(b.sw, { otherGroup, kept, otherPosition });
  assert.deepEqual(problems, [], `layout after tidy with ${topics.map((t) => t[0]).join(', ')}`);
}

/** Group the https tabs whose URL matches `re` (as the user would by hand). Returns the group id. */
function userGroup(b, re, title, { collapsed = false } = {}) {
  return b.sw.evaluate(
    async ({ re, title, collapsed }) => {
      const tabs = (await chrome.tabs.query({ url: 'https://*/*' })).filter((t) => new RegExp(re).test(t.url));
      const id = await chrome.tabs.group({ tabIds: tabs.map((t) => t.id) });
      await chrome.tabGroups.update(id, { title, collapsed });
      return id;
    },
    { re, title, collapsed },
  );
}

const groupTitles = (b) =>
  b.sw.evaluate(async () => (await chrome.tabGroups.query({})).map((g) => g.title.replace(/\u200B+$/, '')).sort());
const settings = (b, s) => b.sw.evaluate((s) => chrome.storage.sync.set(s), s);

test('no groups yet', async () => {
  const b = await setup();
  try {
    await tidy(b, [PY, LIS]);
    assert.deepEqual(await groupTitles(b), ['Python debugging', 'Trip to Lisbon']);
  } finally {
    await b.close();
  }
});

test('our groups, same tasks again: groups are reused, not duplicated', async () => {
  const b = await setup();
  try {
    await tidy(b, [PY, LIS]);
    const before = await b.sw.evaluate(async () => (await chrome.tabGroups.query({})).map((g) => g.id).sort());
    await tidy(b, [PY, LIS]);
    const after = await b.sw.evaluate(async () => (await chrome.tabGroups.query({})).map((g) => g.id).sort());
    assert.deepEqual(after, before, 'same group ids');
  } finally {
    await b.close();
  }
});

test('our groups, tasks change: one kept, one renamed, one dissolved, one new', async () => {
  const b = await setup();
  try {
    await tidy(b, [READ, PY, LIS]);
    await tidy(b, [LIS, COOK]);
    assert.deepEqual(await groupTitles(b), ['Cooking', 'Trip to Lisbon']);
  } finally {
    await b.close();
  }
});

test('our groups after a browser restart (ids changed, ownership lost)', async () => {
  const b = await setup();
  try {
    await tidy(b, [READ, PY, LIS]);
    const ids = () =>
      b.sw.evaluate(async () => Object.fromEntries((await chrome.tabGroups.query({})).map((g) => [g.title, g.id])));
    const before = await ids();
    await b.sw.evaluate(() => chrome.storage.local.remove('ownedGroups'));
    await tidy(b, [PY, LIS]);
    assert.deepEqual(await groupTitles(b), ['Python debugging', 'Trip to Lisbon'], '"Morning reading" is gone');
    const after = await ids();
    for (const t of Object.keys(after)) {
      assert.ok(Object.values(before).includes(after[t]), `"${t}" reused one of our groups (found by its marker)`);
    }
  } finally {
    await b.close();
  }
});

test("user's own groups: only leftovers, spanning two tasks, matching a task, collapsed", async () => {
  const b = await setup();
  try {
    await userGroup(b, 'news|weather', 'Read later');
    await userGroup(b, 'stackoverflow|flights', 'Mixed bag', { collapsed: true });
    await userGroup(b, 'booking|lisbon-hotels', 'Holiday');
    await tidy(b, [PY, LIS]);
    assert.deepEqual(await groupTitles(b), ['Python debugging', 'Trip to Lisbon']);
  } finally {
    await b.close();
  }
});

test('groups interleaved with loose tabs, plus a pinned tab and a browser page', async () => {
  const b = await setup();
  try {
    await b.sw.evaluate(async () => {
      const tabs = await chrome.tabs.query({ url: 'https://*/*' });
      await chrome.tabs.update(tabs.find((t) => /weather/.test(t.url)).id, { pinned: true });
      await chrome.tabs.create({ url: 'chrome://version', index: 3 });
      // Scatter: reverse the order of the https tabs.
      for (const t of tabs.reverse()) await chrome.tabs.move(t.id, { index: -1 });
    });
    await userGroup(b, 'docs.python|booking', 'Odd pair');
    await tidy(b, [READ, PY, LIS]);
    await userGroup(b, 'mail|pypi', 'Another');
    await tidy(b, [PY, LIS, COOK]);
    const pinned = await b.sw.evaluate(async () => (await chrome.tabs.query({ pinned: true })).map((t) => t.url));
    assert.deepEqual(pinned, ['https://weather.example/'], 'pinned tab untouched');
  } finally {
    await b.close();
  }
});

test('leftovers as an "Others" tab group at the start, next to an existing user group called Others', async () => {
  const b = await setup();
  try {
    await settings(b, { otherAsGroup: true, otherGroupName: 'Others', otherPosition: 'start' });
    await tidy(b, [PY, LIS], { otherGroup: 'Others' });
    await userGroup(b, 'stackoverflow', 'Others');
    await tidy(b, [['Others', 'news|weather|mail|recipes'], PY, LIS], { otherGroup: 'Others' });
    const first = await b.sw.evaluate(async () => {
      const tabs = (await chrome.tabs.query({ url: 'https://*/*' })).sort((x, y) => x.index - y.index);
      return (await chrome.tabGroups.get(tabs[0].groupId)).title.replace(/\u200B+$/, '');
    });
    assert.equal(first, 'Others', 'Others group comes first');
    assert.deepEqual(await groupTitles(b), ['Others', 'Python debugging', 'Trip to Lisbon']);
  } finally {
    await b.close();
  }
});

test('model lists "Miscellaneous" first; leftovers still land last, in their own group', async () => {
  const b = await setup();
  try {
    await settings(b, { otherAsGroup: true, otherGroupName: 'Miscellaneous', otherPosition: 'end' });
    await tidy(b, [READ, PY, LIS], { otherGroup: 'Miscellaneous' });
    await tidy(b, [['Miscellaneous', 'news|weather|mail'], PY, LIS], { otherGroup: 'Miscellaneous' });
    const last = await b.sw.evaluate(async () => {
      const tabs = (await chrome.tabs.query({ url: 'https://*/*' })).sort((x, y) => x.index - y.index);
      return (await chrome.tabGroups.get(tabs.at(-1).groupId)).title.replace(/\u200B+$/, '');
    });
    assert.equal(last, 'Miscellaneous');
  } finally {
    await b.close();
  }
});

test('nothing groupable this time: old groups (ours and the user’s) are cleared, tabs stay together', async () => {
  const b = await setup();
  try {
    await tidy(b, [PY, LIS]);
    await userGroup(b, 'mail|recipes', 'Mine');
    await tidy(b, [['Nothing', 'zzz-no-match']]);
    assert.deepEqual(await groupTitles(b), []);
  } finally {
    await b.close();
  }
});

test('more tasks than Maximum groups, with groups already present', async () => {
  const b = await setup();
  try {
    await tidy(b, [READ, PY, LIS]);
    await settings(b, { maxGroups: 3 });
    const five = [
      ['Python docs', 'docs.python|pypi'],
      ['Stack Overflow', 'stackoverflow'],
      ['Lisbon stay', 'hotel|booking'],
      ['Flights', 'flight|lisbon'],
      ['Reading', 'news|weather'],
    ];
    await tidy(b, five);
    const n = (await groupTitles(b)).length;
    assert.ok(n <= 2, `at most 2 task groups + Other (got ${n} groups)`);
  } finally {
    await b.close();
  }
});

// ---- "Leave tab groups I made myself as they are" ----

test('keep my groups: scattered hand-made groups stay intact at the start; the rest is tidied', async () => {
  const b = await setup();
  try {
    await settings(b, { keepUserGroups: true });
    await b.sw.evaluate(async () => {
      const tabs = await chrome.tabs.query({ url: 'https://*/*' });
      await chrome.tabs.update(tabs.find((t) => /weather/.test(t.url)).id, { pinned: true });
      await chrome.tabs.create({ url: 'chrome://version', index: 4 });
      for (const t of tabs.reverse()) await chrome.tabs.move(t.id, { index: -1 });
    });
    await userGroup(b, 'news|recipes', 'Read later');
    await userGroup(b, 'docs.python|flights', 'Mixed bag', { collapsed: true });
    await tidy(b, [PY, LIS, COOK], { keep: true });
    assert.deepEqual(await groupTitles(b), ['Mixed bag', 'Python debugging', 'Read later', 'Trip to Lisbon']);
    const mixed = (await handMade(b)).find((g) => g.title === 'Mixed bag');
    assert.equal(mixed.collapsed, true, 'still collapsed');
    // Tidy again: nothing about the kept groups changes.
    await tidy(b, [LIS, PY], { keep: true });
  } finally {
    await b.close();
  }
});

test('keep my groups: after a restart our groups are still ours (marker), a same-named hand-made one is kept', async () => {
  const b = await setup();
  try {
    await tidy(b, [PY, LIS]);
    await settings(b, { keepUserGroups: true });
    await b.sw.evaluate(() => chrome.storage.local.remove('ownedGroups'));
    // A hand-made group with the same name as one of ours.
    await userGroup(b, 'mail|recipes', 'Trip to Lisbon');
    await tidy(b, [PY, LIS], { keep: true });
    const titles = await b.sw.evaluate(async () => (await chrome.tabGroups.query({})).map((g) => g.title).sort());
    assert.deepEqual(titles, ['Python debugging\u200B', 'Trip to Lisbon', 'Trip to Lisbon\u200B']);
  } finally {
    await b.close();
  }
});

test('keep my groups: a group of ours the user renamed (marker gone) becomes theirs and is kept', async () => {
  const b = await setup();
  try {
    await tidy(b, [READ, PY, LIS]);
    await settings(b, { keepUserGroups: true });
    await b.sw.evaluate(async () => {
      const g = (await chrome.tabGroups.query({})).find((x) => x.title.startsWith('Morning reading'));
      await chrome.tabGroups.update(g.id, { title: 'My news' });
    });
    await b.sw.evaluate(() => chrome.storage.local.remove('ownedGroups'));
    await tidy(b, [PY, LIS], { keep: true });
    assert.deepEqual(await groupTitles(b), ['My news', 'Python debugging', 'Trip to Lisbon']);
  } finally {
    await b.close();
  }
});

test('keep my groups + leftovers in an "Others" group at the start', async () => {
  const b = await setup();
  try {
    await settings(b, { keepUserGroups: true, otherAsGroup: true, otherGroupName: 'Others', otherPosition: 'start' });
    await userGroup(b, 'stackoverflow', 'SO answers');
    await tidy(b, [PY, LIS], { keep: true, otherGroup: 'Others' });
    const order = await b.sw.evaluate(async () => {
      const tabs = (await chrome.tabs.query({ url: 'https://*/*' })).sort((x, y) => x.index - y.index);
      const out = [];
      for (const t of tabs) {
        const title = (await chrome.tabGroups.get(t.groupId)).title.replace(/\u200B+$/, '');
        if (out.at(-1) !== title) out.push(title);
      }
      return out;
    });
    assert.deepEqual(order, ['SO answers', 'Others', 'Python debugging', 'Trip to Lisbon']);
  } finally {
    await b.close();
  }
});

test('keep my groups off (default): hand-made groups are tidied like any tabs', async () => {
  const b = await setup();
  try {
    await userGroup(b, 'stackoverflow|flights', 'Mixed bag');
    await tidy(b, [PY, LIS]);
    assert.deepEqual(await groupTitles(b), ['Python debugging', 'Trip to Lisbon']);
  } finally {
    await b.close();
  }
});

// ---- Phi: some tabs can never be in a tab group, and Phi rejects the whole call ----

test('Phi-managed tabs: the rest of their task is still grouped; they join the leftovers at the end', async () => {
  const b = await setup();
  try {
    await simulatePhi(b.sw, 'stackoverflow.com/questions/1|flights');
    await tidy(b, [READ, PY, LIS]);
    assert.deepEqual(await groupTitles(b), ['Morning reading', 'Python debugging', 'Trip to Lisbon']);
    await tidy(b, [PY, LIS, COOK]); // re-tidy into existing groups
  } finally {
    await b.close();
  }
});

test('Phi-managed tabs with an "Others" group at the start and groups already present', async () => {
  const b = await setup();
  try {
    await settings(b, { otherAsGroup: true, otherGroupName: 'Others', otherPosition: 'start' });
    await userGroup(b, 'news|weather', 'Mine');
    await simulatePhi(b.sw, 'pypi|booking|mail');
    await tidy(b, [PY, LIS], { otherGroup: 'Others', otherPosition: 'start' });
    await tidy(b, [['Others', 'news|weather|mail|recipes'], PY, LIS], { otherGroup: 'Others', otherPosition: 'start' });
  } finally {
    await b.close();
  }
});

test('Phi-managed tabs: a task left with one groupable tab is not made a group', async () => {
  const b = await setup();
  try {
    await simulatePhi(b.sw, 'lisbon-hotels|flights');
    await tidy(b, [PY, LIS]);
    assert.deepEqual(await groupTitles(b), ['Python debugging']);
  } finally {
    await b.close();
  }
});

// Real use between tidies: new tabs opened from a grouped tab land inside that group.
function openInsideGroup(b, openerRe, url) {
  return b.sw.evaluate(
    async ({ openerRe, url }) => {
      const tabs = await chrome.tabs.query({ url: 'https://*/*' });
      const opener = tabs.find((t) => new RegExp(openerRe).test(t.url));
      const t = await chrome.tabs.create({ url, index: opener.index + 1, active: false });
      if (opener.groupId !== -1) await chrome.tabs.group({ tabIds: [t.id], groupId: opener.groupId });
    },
    { openerRe, url },
  );
}

test('new tabs opened inside groups, tasks change, Phi-managed tabs: re-tidy stays clean (live-run repro)', async () => {
  const b = await setup();
  try {
    await settings(b, { otherAsGroup: true, otherGroupName: 'Others' });
    await simulatePhi(b.sw, 'pypi|flights|recipes');
    await tidy(b, [READ, PY, LIS], { otherGroup: 'Others' });
    await openInsideGroup(b, 'asyncio.html', 'https://tennis.example/scores');
    await openInsideGroup(b, 'alfama', 'https://www.lisbon-hotels.example/sintra');
    await openInsideGroup(b, 'news', 'https://chess.example/');
    await tidy(b, [PY, LIS, ['Sports and games', 'tennis|chess']], { otherGroup: 'Others' });
    await openInsideGroup(b, 'stackoverflow', 'https://docs.python.org/3/library/asyncio-queue.html');
    await tidy(
      b,
      [
        ['Python reference', 'python|pypi|stackoverflow'],
        ['Lisbon', 'lisbon|flight|hotel|booking'],
      ],
      {
        otherGroup: 'Others',
      },
    );
  } finally {
    await b.close();
  }
});
