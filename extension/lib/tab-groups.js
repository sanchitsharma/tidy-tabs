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
    const base = { label: c.label, tabIds: c.tabIds, color, other: !!c.other };
    if (matched.has(c)) return { ...base, groupId: matched.get(c).id, action: 'reuse' };
    const g = take(() => true);
    return g ? { ...base, groupId: g.id, action: 'rename' } : { ...base, groupId: null, action: 'create' };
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
  const ungroupable = []; // tabs the browser refuses to put in any tab group (e.g. Phi-managed tabs)
  const notes = [];
  for (const a of plan.actions) {
    try {
      const groupId = await groupAction(a);
      if (groupId == null) continue; // every tab was refused or too few were left: handled below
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

  /** Group a.tabIds (reusing a.groupId when it still exists). Returns the group id, or null. */
  async function groupAction(a) {
    const create = { tabIds: a.tabIds, createProperties: { windowId } };
    try {
      if (a.groupId == null) return await call(() => api.group(create), 'tabs.group');
      try {
        return await call(() => api.group({ tabIds: a.tabIds, groupId: a.groupId }), 'tabs.group');
      } catch (e) {
        if (!/no group with id/i.test(String(e?.message))) throw e;
        a.action = 'create'; // the old group is gone: make a new one
        a.groupId = null;
        return await call(() => api.group(create), 'tabs.group');
      }
    } catch (e) {
      if (/did not settle/.test(String(e?.message)) || a.tabIds.length < 2) throw e;
      // Some browsers refuse certain tabs in any group (Phi: "Phi-managed tabs (bookmark / pinned / AI)
      // cannot be added to tab groups") and then reject the whole call. Add the tabs one by one, keep
      // the ones it accepts, and send the refused ones to the leftovers.
      let gid = a.groupId;
      const accepted = [];
      const refused = [];
      for (const id of a.tabIds) {
        const one = (g) =>
          call(
            () =>
              api.group(g != null ? { tabIds: [id], groupId: g } : { tabIds: [id], createProperties: { windowId } }),
            'tabs.group',
          );
        try {
          gid = await one(gid);
          accepted.push(id);
        } catch (e1) {
          if (gid != null && /no group with id/i.test(String(e1?.message))) {
            try {
              gid = await one(null);
              accepted.push(id);
              a.action = 'create';
              continue;
            } catch {
              /* fall through: refused */
            }
          }
          refused.push(id);
        }
      }
      const minimum = a.other ? 1 : MIN_GROUP_SIZE;
      if (accepted.length < minimum) {
        if (accepted.length) await call(() => api.ungroup(accepted), 'tabs.ungroup').catch(() => {});
        refused.push(...accepted);
        accepted.length = 0;
      }
      ungroupable.push(...refused.filter((id) => !accepted.includes(id)));
      notes.push(
        `"${a.label}": the browser won't put ${refused.length} of its ${a.tabIds.length} tabs in a tab group; ` +
          'they were moved to the leftover tabs',
      );
      if (!accepted.length) return null;
      a.tabIds = accepted;
      if (a.groupId == null && a.action !== 'create') a.action = 'create';
      return gid;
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
  // Refused tabs may still sit in an old group: take them out (the browser may refuse that too).
  for (const id of ungroupable) await call(() => api.ungroup([id]), 'tabs.ungroup').catch(() => {});
  return {
    ownedIds: nowOwned,
    groupIdOf,
    ungroupable,
    notes,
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
 * Lay the window out in plan order once group membership is set. Every block is moved, in order, to
 * the very end of the window: a cluster that is a tab group moves as one block (tabGroups.move), a loose
 * cluster moves tab by tab. Moving to the end never drops a tab inside another group (a loose tab moved
 * between two tabs of a group would join it), so membership stays exactly as set. Browser pages and
 * other unplanned loose tabs then go after the plan; pinned tabs and the user's kept groups stay first.
 * clusters: [{label, tabIds, loose?}] in final order. api = { query(), moveGroup(id, index), moveTabs(ids, index) }.
 * Returns { changed, ok, errors }.
 */
export async function arrange({ clusters, groupIdOf = new Map(), otherGroup = '', api }) {
  const errors = [];
  const expected = clusters.flatMap((c) => c.tabIds);
  const want = new Set(expected);
  const gidOf = (c) => {
    if (c.loose) return null;
    const label = otherGroup && isOtherLabel(c.label) ? otherGroup : c.label;
    return groupIdOf.has(label) ? groupIdOf.get(label) : null;
  };
  const sorted = async () => (await api.query()).filter((t) => !t.pinned).sort((a, b) => a.index - b.index);
  const check = (tabs) => {
    const order = tabs.filter((t) => want.has(t.id)).map((t) => t.id);
    if (order.join() !== expected.join()) return false;
    const pos = tabs.map((t, i) => (want.has(t.id) ? i : -1)).filter((i) => i >= 0);
    if (pos.length && pos.at(-1) - pos[0] + 1 !== pos.length) return false; // something sits inside
    const byId = new Map(tabs.map((t) => [t.id, t]));
    return clusters.every((c) => {
      const gid = gidOf(c);
      return c.tabIds.every((id) => (gid == null ? byId.get(id)?.groupId === -1 : byId.get(id)?.groupId === gid));
    });
  };
  if (check(await sorted())) return { changed: false, ok: true, errors };
  const safe = async (fn, what) => {
    try {
      await fn();
    } catch (e) {
      errors.push(`${what}: ${e?.message || e}`);
    }
  };
  for (const c of clusters) {
    const gid = gidOf(c);
    if (gid != null) await safe(() => api.moveGroup(gid, -1), `move group "${c.label}"`);
    else for (const id of c.tabIds) await safe(() => api.moveTabs([id], -1), `move tab of "${c.label}"`);
  }
  // Browser pages and other loose tabs outside the plan go after it.
  for (const t of await sorted()) {
    if (!want.has(t.id) && t.groupId === -1) await safe(() => api.moveTabs([t.id], -1), 'move unplanned tab');
  }
  // Inside each group, tabs keep the order they were added in; put them in plan order (a move within
  // the group's own span keeps the tab in the group).
  for (const c of clusters) {
    if (gidOf(c) == null || c.tabIds.length < 2) continue;
    for (let i = 0; i < c.tabIds.length; i++) {
      const tabs = await sorted();
      const start = tabs.findIndex((t) => t.id === c.tabIds[0] || c.tabIds.includes(t.id));
      if (start < 0 || tabs[start + i]?.id === c.tabIds[i]) continue;
      const base = (await api.query()).filter((t) => t.pinned).length;
      await safe(() => api.moveTabs([c.tabIds[i]], base + start + i), `order inside "${c.label}"`);
    }
  }
  return { changed: true, ok: check(await sorted()), errors };
}
