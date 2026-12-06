// One tidy run against the real browser: query -> cluster -> plan -> move+verify -> (tab groups).
// Produces a diagnostics record (see lib/diagnostics.js). Uses chrome.* directly.
import { computeMovePlan, isInternalTab, realGroups, placeOther } from './core.js';
import { runCluster } from './backends.js';
import { probeSettles } from './timeout.js';
import { applyGroups, arrange, isOwnGroup } from './tab-groups.js';
import { applyWithVerification } from './move-strategies.js';
import { effectiveTab, skippedKind } from './suspended.js';
import { guessBrowser, describeGroups, classify, summarize, tabSummary, errorEntry, hintsFor } from './diagnostics.js';

let tabGroupsProbe = null; // cached per service-worker lifetime

/** Feature detection is not enough (some Chromium forks stub the API and never settle). Probe once. */
export function probeTabGroups() {
  if (!tabGroupsProbe) {
    const exists = !!(chrome.tabGroups?.query && chrome.tabGroups?.update && typeof chrome.tabs.group === 'function');
    tabGroupsProbe = probeSettles(() => chrome.tabGroups.query({}), { exists, ms: 500, label: 'tabGroups.query' });
  }
  return tabGroupsProbe;
}

/** Create/reuse named groups; group ids we own are persisted per window so re-tidy reuses them. */
/**
 * Move the user's own groups (in their current order) to the start of the unpinned tabs, as whole
 * blocks (tabGroups.move keeps them intact). Returns { groups: [{title, size}], tabIds: Set, errors }.
 */
async function keepUserGroups(windowId, windowTabs) {
  const out = { groups: [], tabIds: new Set(), errors: [] };
  if (!(await probeTabGroups()).usable) return out;
  const { ownedGroups = {} } = await chrome.storage.local.get('ownedGroups');
  const ownedIds = ownedGroups[windowId] || [];
  const groups = (await chrome.tabGroups.query({ windowId })).filter((g) => !isOwnGroup(g, ownedIds));
  if (!groups.length) return out;
  const sorted = [...windowTabs].sort((a, b) => a.index - b.index);
  const firstIndex = (gid) => sorted.findIndex((t) => t.groupId === gid);
  let index = sorted.filter((t) => t.pinned).length;
  for (const g of groups.sort((a, b) => firstIndex(a.id) - firstIndex(b.id))) {
    const ids = sorted.filter((t) => t.groupId === g.id).map((t) => t.id);
    try {
      await chrome.tabGroups.move(g.id, { index });
    } catch (e) {
      out.errors.push(`move group "${g.title}": ${e?.message || e}`);
    }
    index += ids.length;
    ids.forEach((id) => out.tabIds.add(id));
    out.groups.push({ title: g.title, size: ids.length });
  }
  return out;
}

/** Title for the leftovers tab group, or '' when leftovers stay ungrouped. */
export function otherGroupTitle(settings) {
  return settings.otherAsGroup
    ? String(settings.otherGroupName || '')
        .trim()
        .slice(0, 40) || 'Other'
    : '';
}

async function tabGroupsStep(windowId, clusters, settings, fallback) {
  const probe = await probeTabGroups();
  if (!probe.usable) return { skipped: probe.reason, errors: [probe.reason] };
  const { ownedGroups = {} } = await chrome.storage.local.get('ownedGroups');
  const tabs = await chrome.tabs.query({ windowId });
  const res = await applyGroups({
    windowId,
    clusters,
    tabs,
    ownedIds: ownedGroups[windowId] || [],
    collapsed: !!settings.collapseGroups,
    fallback,
    otherGroup: otherGroupTitle(settings),
    api: {
      queryGroups: (w) => chrome.tabGroups.query({ windowId: w }),
      group: (opts) => chrome.tabs.group(opts),
      update: (id, props) => chrome.tabGroups.update(id, props),
      ungroup: (ids) => chrome.tabs.ungroup(ids),
    },
  });
  // Keep only windows that still exist, so the map doesn't grow forever.
  const live = new Set((await chrome.windows.getAll()).map((w) => String(w.id)));
  const next = Object.fromEntries(Object.entries(ownedGroups).filter(([w]) => live.has(w)));
  next[windowId] = res.ownedIds;
  await chrome.storage.local.set({ ownedGroups: next });
  return res;
}

export async function environment() {
  const probe = await probeTabGroups();
  const brands = navigator.userAgentData?.brands || [];
  return {
    extensionVersion: chrome.runtime.getManifest().version,
    extensionId: chrome.runtime.id,
    userAgent: navigator.userAgent,
    brands: brands.map((b) => `${b.brand} ${b.version}`),
    tabGroupsProbe: probe.reason,
    tabGroupsUsable: probe.usable,
    browserGuess: guessBrowser({ brands, tabGroupsUsable: probe.usable, tabGroupsReason: probe.reason }),
  };
}

async function resolveWindowId(windowId) {
  if (Number.isInteger(windowId) && windowId >= 0) return windowId;
  const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
  return win.id;
}

/** Run once. Never throws: errors land in record.error / record.errors. */
export async function runTidy({ windowId: hint, settings, onProgress = () => {}, trigger = 'unknown' }) {
  const t0 = Date.now();
  const rec = {
    id: `${t0}-${Math.random().toString(36).slice(2, 7)}`,
    at: new Date(t0).toISOString(),
    trigger,
    progress: [],
    errors: [],
  };
  const step = (s) => {
    rec.progress.push({ ms: Date.now() - t0, step: s });
    onProgress(s, rec);
  };
  try {
    step('starting');
    rec.env = await environment();
    const windowId = await resolveWindowId(hint);
    rec.windowId = windowId;
    let windowTabs = await chrome.tabs.query({ windowId });
    // "Leave my own tab groups as they are": groups the user made by hand (no marker in the title) are
    // moved, whole, to the start of the window and their tabs are left out of the tidy.
    rec.keptGroups = [];
    if (settings.keepUserGroups) {
      const kept = await keepUserGroups(windowId, windowTabs);
      rec.keptGroups = kept.groups;
      for (const m of kept.errors) rec.errors.push({ where: 'keepUserGroups', message: m });
      if (kept.groups.length)
        windowTabs = (await chrome.tabs.query({ windowId })).filter((t) => !kept.tabIds.has(t.id));
    }
    // Suspended tabs (Tab Suspender & co.) get their real URL back so they are clustered like any page.
    const tabs = windowTabs
      .filter((t) => !t.pinned)
      .sort((a, b) => a.index - b.index)
      .map(effectiveTab);
    rec.counts = { total: windowTabs.length, pinned: windowTabs.length - tabs.length, unpinned: tabs.length };
    rec.before = tabs.map(tabSummary);
    // Internal pages (new tab, extensions, settings) are left out; the move plan puts them at the end.
    const clusterable = tabs.filter((t) => !isInternalTab(t));
    rec.counts.internal = tabs.length - clusterable.length;
    rec.counts.suspended = tabs.filter((t) => t.suspended).length;
    // What was skipped, as scheme://host counts only (no paths/titles), so a bad skip is visible.
    rec.skipped = {};
    for (const t of tabs) if (isInternalTab(t)) rec.skipped[skippedKind(t)] = (rec.skipped[skippedKind(t)] || 0) + 1;
    if (clusterable.length < 2) {
      rec.status = 'noop';
      step('nothing to tidy (fewer than 2 regular unpinned tabs)');
      return finish(rec, t0);
    }

    step(`calling backend (${settings.backend})`);
    const result = await runCluster(clusterable, settings);
    rec.backend = {
      name: result.backend,
      attempted: result.attemptedBackend,
      strategy: result.strategy,
      customInstructions: !!result.customInstructions,
      fallback: result.fallback,
      fallbackReason: result.fallbackReason,
      labels: result.labels,
      timings: result.timings,
      repair: result.stats,
      strictErrors: result.strictErrors?.slice(0, 10),
    };
    // Exact prompt + raw model answer per call. Contains tab titles: kept out of disk/storage.local
    // unless Debug logging is on (see redactRecord); always available to "Copy diagnostics".
    rec.llm = result.exchanges || [];
    if (result.fallback) rec.errors.push({ where: 'backend', message: result.fallbackReason });
    // Leftovers ("Other") go to the start or the end of the window, as set in Options.
    result.groups = placeOther(result.groups, settings.otherPosition);
    rec.groups = describeGroups(result.groups, tabs);
    step(`backend done: ${result.groups.length} groups via ${result.backend}`);
    if (result.fallback && realGroups(result.groups).length < 2) {
      rec.noChanges = true;
      step('domain fallback found nothing to group; no changes made');
      return finish(rec, t0);
    }

    const plan = computeMovePlan(windowTabs, result.groups);
    rec.plan = { startIndex: plan.startIndex, plannedMoves: plan.moves.length, order: plan.order };
    const groupsOn = settings.createTabGroups && (await probeTabGroups()).usable;
    if (groupsOn) {
      // With tab groups: set membership first, then lay the window out block by block. Moving single
      // tabs while groups exist changes membership (a tab dropped between two tabs of a group joins it,
      // one moved out of its group leaves it), which left tabs in the wrong place.
      step('setting tab groups');
      rec.tabGroups = await tabGroupsStep(windowId, result.groups, settings, result.fallback);
      for (const m of rec.tabGroups.errors || []) rec.errors.push({ where: 'tabGroups', message: m });
      step(
        `tab groups: ${rec.tabGroups.created} created, ${rec.tabGroups.reused} reused, ${rec.tabGroups.renamed} renamed`,
      );
      // Tabs the browser refused to put in a group (Phi-managed tabs) join the leftovers, on the
      // outer side of the "Other" block, so they never sit between groups.
      const refused = new Set(rec.tabGroups.ungroupable || []);
      let finalClusters = result.groups;
      if (refused.size) {
        const loose = { label: '(not groupable)', tabIds: [...refused], loose: true };
        const rest = result.groups.map((g) => ({ ...g, tabIds: g.tabIds.filter((id) => !refused.has(id)) }));
        finalClusters = settings.otherPosition === 'start' ? [loose, ...rest] : [...rest, loose];
        rec.ungroupable = refused.size;
        for (const n of rec.tabGroups.notes || []) step(n);
      }
      step('arranging tabs');
      const r = await arrange({
        clusters: finalClusters,
        groupIdOf: rec.tabGroups.groupIdOf,
        otherGroup: otherGroupTitle(settings),
        api: {
          query: () => chrome.tabs.query({ windowId }),
          moveGroup: (id, index) => chrome.tabGroups.move(id, { index }),
          moveTabs: (ids, index) => chrome.tabs.move(ids, { index }),
        },
      });
      delete rec.tabGroups.groupIdOf; // a Map: not serializable into the run record
      for (const m of r.errors) rec.errors.push({ where: 'arrange', message: m });
      rec.moves = {
        verified: r.ok,
        winner: 'arrange',
        alreadyOrdered: !r.changed,
        results: [],
        message: r.ok ? (r.changed ? 'Tabs arranged' : 'Tabs already in order') : 'Some tabs are still out of place',
      };
      step(`verification: ${rec.moves.message}`);
    } else {
      const api = {
        query: () => chrome.tabs.query({ windowId }),
        move: (ids, props) => chrome.tabs.move(ids, props),
        get: (id) => chrome.tabs.get(id),
        onMoved: chrome.tabs.onMoved,
      };
      step('moving tabs');
      rec.moves = await applyWithVerification(plan, api, { onProgress: step });
      for (const r of rec.moves.results)
        for (const t of r.threw) rec.errors.push({ where: `move:${r.name}`, message: t.error });
      step(`verification: ${rec.moves.message}`);
      if (settings.createTabGroups) {
        const probe = await probeTabGroups();
        rec.tabGroups = { skipped: probe.reason, errors: [probe.reason] };
        rec.errors.push({ where: 'tabGroups', message: probe.reason });
        step(`tab groups skipped: ${probe.reason}`);
      }
    }
    try {
      rec.after = (await chrome.tabs.query({ windowId }))
        .filter((t) => !t.pinned)
        .sort((a, b) => a.index - b.index)
        .map((t) => t.id);
    } catch {
      /* ignore */
    }
  } catch (e) {
    rec.error = String(e?.message || e);
    rec.errors.push(errorEntry('runTidy', e));
  }
  return finish(rec, t0);
}

function finish(rec, t0) {
  rec.elapsedMs = Date.now() - t0;
  const c = classify(rec);
  rec.status = c.status;
  rec.badge = c.badge;
  rec.summary = summarize(rec);
  rec.hints = hintsFor(rec);
  rec.ok = c.status === 'verified' || c.status === 'noop';
  return rec;
}
