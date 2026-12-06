import '../test-support/no-network.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  planGroups,
  applyGroups,
  arrange,
  selectGroupable,
  GROUP_COLORS,
  OWN_MARK,
  isOwnGroup,
  markTitle,
  stripMark,
} from '../lib/tab-groups.js';
import { isOtherLabel, placeOther } from '../lib/core.js';

const C = (label, ...tabIds) => ({ label, tabIds });

test('planGroups: create when nothing owned; singletons not grouped; colors cycle', () => {
  const { actions, ungroup } = planGroups([C('Code', 1, 2), C('Solo', 3), C('Mail', 4, 5)]);
  assert.deepEqual(
    actions.map((a) => [a.label, a.action, a.groupId, a.color]),
    [
      ['Code', 'create', null, GROUP_COLORS[0]],
      ['Mail', 'create', null, GROUP_COLORS[1]],
    ],
  );
  assert.deepEqual(ungroup, []);
});

test('planGroups: same title reused (case-insensitive), leftovers renamed, extra created', () => {
  const owned = [
    { id: 100, title: 'mail' },
    { id: 101, title: 'Old Topic' },
  ];
  const { actions } = planGroups([C('Code', 1, 2), C('Mail', 3, 4), C('Trip', 5, 6)], owned);
  assert.deepEqual(
    actions.map((a) => [a.label, a.action, a.groupId]),
    [
      ['Code', 'rename', 101],
      ['Mail', 'reuse', 100],
      ['Trip', 'create', null],
    ],
  );
});

test('planGroups: leftover tabs leave any group, ours or not (else they sit between the new groups)', () => {
  // 555 is not in the owned list: e.g. our group from before a browser restart (new window/group ids).
  const tabGroupOf = new Map([
    [1, 555],
    [3, 100],
    [7, 555],
    [8, -1],
  ]);
  const { ungroup } = planGroups(
    [C('Code', 1, 2), C('Solo', 3), C('Other', 7, 8)],
    [{ id: 100, title: 'X' }],
    tabGroupOf,
  );
  assert.deepEqual(ungroup, [3, 7]);
});

test('isOtherLabel / placeOther: catch-all names count as Other and go first or last', () => {
  for (const l of ['Other', 'others', ' Miscellaneous ', 'Misc', 'Uncategorized', 'uncategorised', 'Unsorted'])
    assert.ok(isOtherLabel(l), l);
  for (const l of ['Other projects', 'Mother', 'Code']) assert.ok(!isOtherLabel(l), l);
  const g = [C('Others', 9), C('Code', 1, 2), C('Mail', 3, 4)];
  assert.deepEqual(
    placeOther(g).map((c) => c.label),
    ['Code', 'Mail', 'Others'],
  );
  assert.deepEqual(
    placeOther(g, 'start').map((c) => c.label),
    ['Others', 'Code', 'Mail'],
  );
});

test('selectGroupable: Other becomes a named grey group only when asked, and only beside a real group', () => {
  const cl = [C('Code', 1, 2), C('Other', 3)];
  assert.deepEqual(
    selectGroupable(cl).map((c) => c.label),
    ['Code'],
  );
  assert.deepEqual(
    selectGroupable(cl, { otherGroup: 'Others' }).map((c) => c.label),
    ['Code', 'Others'],
  );
  assert.deepEqual(selectGroupable([C('Solo', 1), C('Other', 2, 3)], { otherGroup: 'Others' }), []);
  const { actions } = planGroups([C('Other', 5, 6), C('Code', 1, 2)], [], new Map(), { otherGroup: 'Misc' });
  assert.deepEqual(
    actions.map((a) => [a.label, a.color]),
    [
      ['Misc', 'grey'],
      ['Code', GROUP_COLORS[0]],
    ],
  );
});

// Fake chrome.tabs.group / tabGroups with Chrome semantics.
function fakeGroupsApi({ hang = false } = {}) {
  const groups = new Map(); // id -> {id,title,color,collapsed}
  const member = new Map(); // tabId -> groupId
  let next = 1;
  const prune = () => {
    for (const id of groups.keys()) if (![...member.values()].includes(id)) groups.delete(id);
  };
  return {
    groups,
    member,
    queryGroups: async () => [...groups.values()].map((g) => ({ ...g })),
    group: async ({ tabIds, groupId }) => {
      if (hang) return new Promise(() => {});
      const id = groupId ?? next++;
      if (!groups.has(id)) groups.set(id, { id, title: '', color: 'grey', collapsed: false });
      for (const t of tabIds) member.set(t, id);
      prune();
      return id;
    },
    update: async (id, props) => {
      Object.assign(groups.get(id), props);
    },
    ungroup: async (ids) => {
      for (const t of ids) member.delete(t);
      prune();
    },
    tabs: (ids) => ids.map((id) => ({ id, groupId: member.get(id) ?? -1 })),
  };
}

test('applyGroups: first run creates named groups; re-tidy reuses/renames, no duplicates', async () => {
  const api = fakeGroupsApi();
  const ids = [1, 2, 3, 4, 5, 6];
  const r1 = await applyGroups({
    windowId: 9,
    clusters: [C('Code', 1, 2), C('Mail', 3, 4), C('Trip', 5, 6)],
    tabs: api.tabs(ids),
    api,
  });
  assert.deepEqual([r1.created, r1.reused, r1.renamed, r1.errors], [3, 0, 0, []]);
  assert.deepEqual(
    [...api.groups.values()].map((g) => g.title),
    ['Code', 'Mail', 'Trip'].map((t) => t + OWN_MARK),
    'our groups carry the invisible marker',
  );
  assert.ok([...api.groups.values()].every((g) => g.collapsed === false));

  // Re-tidy with different clusters: Mail kept, Code group renamed to Docs, Trip's tabs merged away.
  const r2 = await applyGroups({
    windowId: 9,
    clusters: [C('Docs', 1, 2, 5), C('Mail', 3, 4, 6)],
    tabs: api.tabs(ids),
    ownedIds: r1.ownedIds,
    api,
  });
  assert.deepEqual([r2.created, r2.reused, r2.renamed], [0, 1, 1]);
  assert.equal(api.groups.size, 2, 'no duplicate groups left behind');
  assert.deepEqual([...api.groups.values()].map((g) => stripMark(g.title)).sort(), ['Docs', 'Mail']);
  assert.equal(new Set(r2.ownedIds).size, 2);
});

test('applyGroups: collapse option, user groups not treated as owned', async () => {
  const api = fakeGroupsApi();
  await api.group({ tabIds: [9, 10] }); // user's own group (id 1)
  await api.update(1, { title: 'Code' });
  const r = await applyGroups({
    windowId: 1,
    clusters: [C('Code', 1, 2), C('Mail', 3, 4)],
    tabs: api.tabs([1, 2, 3, 4]),
    ownedIds: [],
    collapsed: true,
    api,
  });
  assert.equal(r.created, 2, 'same-titled user group is not hijacked');
  assert.equal(api.groups.size, 3);
  assert.ok([...api.groups.values()].filter((g) => g.id !== 1).every((g) => g.collapsed === true));
});

test('applyGroups: hanging API times out, stops, reports', async () => {
  const api = fakeGroupsApi({ hang: true });
  const t0 = Date.now();
  const r = await applyGroups({
    windowId: 1,
    clusters: [C('A', 1, 2), C('B', 3, 4)],
    tabs: api.tabs([1, 2, 3, 4]),
    api,
  });
  assert.equal(r.created, 0);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /did not settle/);
  assert.ok(Date.now() - t0 < 3000);
});

test('applyGroups: an owned group emptied by the re-tidy is recreated instead of failing', async () => {
  const api = fakeGroupsApi();
  const strict = {
    ...api,
    group: async (opts) => {
      if (opts.groupId != null && !api.groups.has(opts.groupId)) throw new Error(`No group with id: ${opts.groupId}.`);
      return api.group(opts);
    },
  };
  const r1 = await applyGroups({
    windowId: 9,
    clusters: [C('A', 1, 2), C('B', 3, 4)],
    tabs: api.tabs([1, 2, 3, 4]),
    api,
  });
  // Pretend group "B" vanished before the re-tidy reached it.
  await api.ungroup([3, 4]);
  const r2 = await applyGroups({
    windowId: 9,
    clusters: [C('A', 1, 2), C('C', 3, 4)],
    tabs: api.tabs([1, 2, 3, 4]),
    ownedIds: r1.ownedIds,
    api: strict,
  });
  assert.deepEqual(r2.errors, []);
  assert.deepEqual([...api.groups.values()].map((g) => stripMark(g.title)).sort(), ['A', 'C']);
});

test('arrange: blocks go to the end in order; loose tabs never land inside a group; browser pages last', async () => {
  // Chrome rules: a tab moved between two tabs of one group joins it; moved to the very end it keeps
  // its own group state.
  let strip = [
    { id: 90, groupId: -1, pinned: true },
    { id: 5, groupId: -1 },
    { id: 2, groupId: 10 },
    { id: 1, groupId: 10 },
    { id: 99, groupId: -1 }, // browser page (unplanned)
    { id: 6, groupId: -1 },
    { id: 3, groupId: 11 },
    { id: 4, groupId: 11 },
  ];
  const moveIds = (ids, index) => {
    const moving = strip.filter((t) => ids.includes(t.id));
    strip = strip.filter((t) => !ids.includes(t.id));
    const at = index === -1 ? strip.length : index;
    strip.splice(at, 0, ...moving);
    if (moving.length === 1 && moving[0].groupId === -1) {
      const l = strip[at - 1];
      const r = strip[at + 1];
      if (l && r && l.groupId !== -1 && l.groupId === r.groupId) moving[0].groupId = l.groupId; // joins
    }
  };
  const api = {
    query: async () => strip.map((t, index) => ({ pinned: false, ...t, index })),
    moveGroup: async (gid, index) =>
      moveIds(
        strip.filter((t) => t.groupId === gid).map((t) => t.id),
        index,
      ),
    moveTabs: async (ids, index) => moveIds(ids, index),
  };
  const clusters = [C('A', 1, 2), C('B', 3, 4), C('Other', 5, 6)];
  const groupIdOf = new Map([
    ['A', 10],
    ['B', 11],
  ]);
  const r = await arrange({ clusters, groupIdOf, api });
  assert.deepEqual(r, { changed: true, ok: true, errors: [] });
  assert.deepEqual(
    strip.map((t) => t.id),
    [90, 1, 2, 3, 4, 5, 6, 99],
  );
  assert.ok(
    strip.filter((t) => [5, 6, 99].includes(t.id)).every((t) => t.groupId === -1),
    'no tab joined a group',
  );
  assert.deepEqual(await arrange({ clusters, groupIdOf, api }), { changed: false, ok: true, errors: [] });

  // Leftovers at the start.
  const start = [C('Other', 5, 6), C('A', 1, 2), C('B', 3, 4)];
  const r2 = await arrange({ clusters: start, groupIdOf, api });
  assert.equal(r2.ok, true);
  assert.deepEqual(
    strip.map((t) => t.id),
    [90, 5, 6, 1, 2, 3, 4, 99],
  );
});

test('marker: our groups are recognised by title after a restart (new ids, no stored ids)', async () => {
  assert.equal(markTitle('Code'), 'Code\u200B');
  assert.equal(markTitle(markTitle('Code')), 'Code\u200B', 'never doubled');
  assert.equal(stripMark('Code\u200B'), 'Code');
  assert.ok(isOwnGroup({ id: 7, title: 'Code\u200B' }));
  assert.ok(isOwnGroup({ id: 7, title: 'Code' }, [7]), 'stored id still counts (groups from before the marker)');
  assert.ok(!isOwnGroup({ id: 7, title: 'Code' }));

  const api = fakeGroupsApi();
  await api.group({ tabIds: [1, 2] }); // group 1: ours from before the restart (marked title)
  await api.update(1, { title: markTitle('Code') });
  await api.group({ tabIds: [3, 4] }); // group 2: the user's own, same name
  await api.update(2, { title: 'Code' });
  const r = await applyGroups({
    windowId: 9,
    clusters: [C('Code', 1, 2, 5), C('Mail', 6, 7)],
    tabs: api.tabs([1, 2, 3, 4, 5, 6, 7]),
    ownedIds: [], // ids were lost with the restart
    api,
  });
  assert.deepEqual([r.reused, r.created], [1, 1], 'reused our marked group, created Mail');
  assert.equal(api.member.get(5), 1);
  assert.equal(api.groups.get(2).title, 'Code', "user's group not renamed or marked");
});

// Phi refuses its own "managed" tabs in any group and rejects the whole tabs.group call.
const PHI_ERROR = 'Phi-managed tabs (bookmark / pinned / AI) cannot be added to tab groups.';
function phiApi(managed) {
  const api = fakeGroupsApi();
  const group = api.group;
  api.group = async (opts) => {
    if (opts.tabIds.some((id) => managed.includes(id))) throw new Error(PHI_ERROR);
    return group(opts);
  };
  return api;
}

test('Phi: a group with managed tabs keeps the others; refused tabs are reported, not left in the middle', async () => {
  const api = phiApi([3, 8]);
  const r = await applyGroups({
    windowId: 1,
    clusters: [C('Code', 1, 2, 3), C('Mail', 4, 8), C('Trip', 5, 6), C('Other', 7)],
    tabs: api.tabs([1, 2, 3, 4, 5, 6, 7, 8]),
    api,
  });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.ungroupable.sort(), [3, 4, 8], 'Mail had 1 groupable tab left: it joins the leftovers too');
  assert.deepEqual([...api.groups.values()].map((g) => stripMark(g.title)).sort(), ['Code', 'Trip']);
  assert.equal(api.member.get(3), undefined);
  assert.equal(api.member.get(4), undefined, 'the lone Mail tab was ungrouped again');
  assert.equal(r.notes.length, 2);
});

test('Phi: re-tidy into an existing group of ours also skips the managed tabs', async () => {
  const api = phiApi([9]);
  const r1 = await applyGroups({
    windowId: 1,
    clusters: [C('A', 1, 2), C('B', 3, 4)],
    tabs: api.tabs([1, 2, 3, 4]),
    api,
  });
  const r2 = await applyGroups({
    windowId: 1,
    clusters: [C('A', 1, 2, 9), C('B', 3, 4)],
    tabs: api.tabs([1, 2, 3, 4, 9]),
    ownedIds: r1.ownedIds,
    api,
  });
  assert.deepEqual([r2.ungroupable, r2.errors, r2.reused], [[9], [], 2]);
});

test('Phi: the leftovers group accepts one tab', async () => {
  const api = phiApi([5]);
  const r = await applyGroups({
    windowId: 1,
    clusters: [C('Code', 1, 2), C('Other', 3, 5)],
    tabs: api.tabs([1, 2, 3, 5]),
    otherGroup: 'Others',
    api,
  });
  assert.deepEqual(r.ungroupable, [5]);
  assert.deepEqual([...api.groups.values()].map((g) => stripMark(g.title)).sort(), ['Code', 'Others']);
});
