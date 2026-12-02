// Named, colored tab groups (primary UX on Chrome/Dia). Re-tidying reuses the extension's own groups
// (same title first, then any leftover owned group, renamed) instead of piling up duplicates.
// planGroups is pure; applyGroups takes an injected API so it can be tested with a fake.
import { withTimeout } from './timeout.js';
import { isOtherLabel } from './core.js';

// Groups this extension creates carry an invisible zero-width space at the end of their title. Unlike
// group ids (which change when the browser restarts), the title survives restarts and sync, so it is
// how the extension tells its own groups from the ones the user made by hand.
export const OWN_MARK = '\u200B';
export const markTitle = (title) => `${stripMark(title)}${OWN_MARK}`;
export const stripMark = (title) => String(title ?? '').replace(/\u200B+$/, '');
export const isMarked = (title) => String(title ?? '').endsWith(OWN_MARK);
/** Our group: marked title, or (groups from before the marker existed) an id we stored. */
export const isOwnGroup = (g, ownedIds = []) => isMarked(g.title) || ownedIds.includes(g.id);

export const GROUP_COLORS = ['blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange', 'grey'];
export const GROUP_CALL_MS = 1500;
export const MIN_GROUP_SIZE = 2;

/**
 * Which clusters become tab groups. Never: single-tab clusters, "Other" (leftovers), one group holding
 * every tab, or (in domain-fallback mode) anything unless 2+ real domain groups exist.
 */
export function selectGroupable(clusters, { fallback = false, otherGroup = '' } = {}) {
  const nonEmpty = clusters.filter((c) => c.tabIds.length > 0);
  if (nonEmpty.length < 2) return [];
  // "Other" = leftovers / single-tab tasks: a tab group only when the user asked for one
  // (otherGroup = its title), and only next to at least one real group.
  const out = nonEmpty.filter((c) => c.tabIds.length >= MIN_GROUP_SIZE && !isOtherLabel(c.label));
  if (fallback && out.length < 2) return [];
  const total = nonEmpty.reduce((n, c) => n + c.tabIds.length, 0);
  if (out.length === 1 && out[0].tabIds.length === total) return []; // one group of everything
  if (!otherGroup || !out.length) return out;
  // Keep the cluster order, swapping in the named Other group where the Other cluster sits.
  const keep = new Set(out);
  return nonEmpty
    .filter((c) => keep.has(c) || isOtherLabel(c.label))
    .map((c) => (isOtherLabel(c.label) ? { ...c, label: otherGroup, other: true } : c));
}

/**
 * clusters: [{label, tabIds}] in display order. owned: [{id, title}] = groups this extension created
 * earlier that still exist in the window. tabGroupOf: Map(tabId -> groupId) for current membership.
 * Returns { actions: [{label, tabIds, color, groupId|null, action:'reuse'|'rename'|'create'}],
 *           ungroup: [tabId] (tabs left in an owned group but not grouped now) }.
 */
export function planGroups(clusters, owned = [], tabGroupOf = new Map(), { fallback = false, otherGroup = '' } = {}) {
  const free = [...owned];
  const take = (pred) => {
    const i = free.findIndex(pred);
    return i < 0 ? null : free.splice(i, 1)[0];
  };
  const groupable = selectGroupable(clusters, { fallback, otherGroup });
  // Pass 1: exact title matches keep their group (and its color); pass 2: rename leftovers.
  const matched = new Map();
  for (const c of groupable) {
    const g = take((o) => stripMark(o.title).trim().toLowerCase() === c.label.trim().toLowerCase());
    if (g) matched.set(c, g);
  }
  let colorIndex = 0;
  const actions = groupable.map((c) => {
    const color = c.other ? 'grey' : GROUP_COLORS[colorIndex++ % (GROUP_COLORS.length - 1)];
    if (matched.has(c)) return { label: c.label, tabIds: c.tabIds, color, groupId: matched.get(c).id, action: 'reuse' };
    const g = take(() => true);
    return g
      ? { label: c.label, tabIds: c.tabIds, color, groupId: g.id, action: 'rename' }
      : { label: c.label, tabIds: c.tabIds, color, groupId: null, action: 'create' };
  });
  // Tabs that end up in no group leave whatever group they are in now, ours or not: otherwise a
  // leftover tab stays inside an old group (e.g. one from before a browser restart, when window and
  // group ids change) and sits between the new groups.
  const grouped = new Set(actions.flatMap((a) => a.tabIds));
  const inAGroup = (id) => tabGroupOf.has(id) && tabGroupOf.get(id) !== -1 && tabGroupOf.get(id) != null;
  const ungroup = clusters.flatMap((c) => c.tabIds).filter((id) => !grouped.has(id) && inAGroup(id));
  return { actions, ungroup };
}

/**
 * api = { queryGroups(windowId) -> [{id,title}], group({tabIds, groupId?, createProperties?}) -> groupId,
 *         update(groupId, props), ungroup(tabIds) }. ownedIds: group ids created earlier.
 * Returns { ownedIds (to persist), created, reused, renamed, ungrouped, errors, actions }.
 */
export async function applyGroups({
  windowId,
  clusters,
  tabs,
  ownedIds = [],
  collapsed = false,
  fallback = false,
  otherGroup = '',
  api,
}) {
  const errors = [];
  const call = (fn, label) => withTimeout(fn, GROUP_CALL_MS, label);
  let existing;
  try {
    existing = await call(() => api.queryGroups(windowId), 'tabGroups.query');
  } catch (e) {
    return {
      ownedIds,
      created: 0,
      reused: 0,
      renamed: 0,
      ungrouped: 0,
      errors: [String(e?.message || e)],
      actions: [],
    };
  }
  const owned = existing.filter((g) => isOwnGroup(g, ownedIds)).map((g) => ({ id: g.id, title: g.title }));
  const tabGroupOf = new Map(tabs.map((t) => [t.id, t.groupId]));
  const plan = planGroups(clusters, owned, tabGroupOf, { fallback, otherGroup });
  const counts = { created: 0, reused: 0, renamed: 0, ungrouped: 0 };
  const nowOwned = [];
  const groupIdOf = new Map(); // label -> group id, for putting groups in order afterwards
  // Group first, ungroup leftovers after: ungrouping first can empty an old group, which Chrome then
  // deletes, so reusing or renaming it would fail.
  for (const a of plan.actions) {
    try {
      const create = { tabIds: a.tabIds, createProperties: { windowId } };
      let groupId;
      if (a.groupId != null) {
        try {
          groupId = await call(() => api.group({ tabIds: a.tabIds, groupId: a.groupId }), 'tabs.group');
        } catch (e) {
          if (!/no group with id/i.test(String(e?.message))) throw e;
          groupId = await call(() => api.group(create), 'tabs.group'); // the old group is gone: make a new one
          a.action = 'create';
        }
      } else groupId = await call(() => api.group(create), 'tabs.group');
      groupIdOf.set(a.label, groupId);
      await call(
        () => api.update(groupId, { title: markTitle(a.label), color: a.color, collapsed }),
        'tabGroups.update',
      );
      nowOwned.push(groupId);
      counts[a.action === 'create' ? 'created' : a.action === 'reuse' ? 'reused' : 'renamed']++;
    } catch (e) {
      errors.push(`${a.action} "${a.label}": ${e?.message || e}`);
      if (/did not settle/.test(String(e?.message))) break; // API hangs: stop trying
    }
  }
  if (plan.ungroup.length) {
    try {
      await call(() => api.ungroup(plan.ungroup), 'tabs.ungroup');
      counts.ungrouped = plan.ungroup.length;
    } catch (e) {
      errors.push(`ungroup: ${e?.message || e}`);
    }
  }
  return {
    ownedIds: nowOwned,
    groupIdOf,
    ...counts,
    errors,
    actions: plan.actions.map(({ label, action, groupId, tabIds }) => ({
      label,
      action,
      groupId,
      size: tabIds.length,
    })),
  };
}

/**
 * Grouping can shift tabs (adding tabs to an existing group moves them next to it). Put clusters back
 * in plan order: a cluster that became a tab group moves as one block (tabGroups.move), other tabs
 * move as a block. api = { query() -> window tabs, moveGroup(groupId, index), moveTabs(ids, index) }.
 * Returns { changed, ok, errors }.
 */
export async function enforceOrder({ clusters, startIndex, groupIdOf = new Map(), otherGroup = '', api }) {
  const errors = [];
  const expected = clusters.flatMap((c) => c.tabIds);
  const current = async () => {
    const want = new Set(expected);
    return (await api.query())
      .filter((t) => !t.pinned && want.has(t.id))
      .sort((a, b) => a.index - b.index)
      .map((t) => t.id);
  };
  const same = (a) => a.length === expected.length && a.every((id, i) => id === expected[i]);
  if (same(await current())) return { changed: false, ok: true, errors };
  let index = startIndex;
  for (const c of clusters) {
    if (!c.tabIds.length) continue;
    const label = otherGroup && isOtherLabel(c.label) ? otherGroup : c.label;
    try {
      if (groupIdOf.has(label)) await api.moveGroup(groupIdOf.get(label), index);
      else await api.moveTabs(c.tabIds, index);
    } catch (e) {
      errors.push(`reorder "${c.label}": ${e?.message || e}`);
    }
    index += c.tabIds.length;
  }
  return { changed: true, ok: same(await current()), errors };
}
