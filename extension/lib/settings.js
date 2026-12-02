// Settings stored in chrome.storage.sync.
import { DEFAULT_ENDPOINT, DEFAULT_MODEL } from './ollama-request.js';
import { DEFAULT_CLAUDE_MODEL } from './claude-native.js';

// Store installs have an update_url; unpacked development copies don't.
const isStoreBuild = typeof chrome !== 'undefined' && !!chrome.runtime?.getManifest?.().update_url;

export const DEFAULTS = {
  endpoint: DEFAULT_ENDPOINT,
  model: DEFAULT_MODEL,
  backend: 'claude-haiku', // 'claude-haiku' | 'ollama' | 'gemini-nano'
  claudeModel: DEFAULT_CLAUDE_MODEL, // claude CLI --model (alias or full name)
  strategy: 'auto', // 'auto' (single-pass for Claude, two-pass otherwise) | 'two-pass' | 'single-pass'
  timeoutMs: 120000, // whole run (both passes), not per request
  idEnum: true, // pass 2: constrain ids with an enum in the schema
  createTabGroups: true, // named + colored groups per cluster (Chrome/Dia)
  collapseGroups: false, // collapse the groups after creating them
  notify: true,
  // Write each run's record to a log file on disk. Needs the Claude helper, so it is off for store
  // installs (most store users use no helper) and on for unpacked development copies.
  saveLogFile: !isStoreBuild,
  debugLogging: false, // include tab titles/hosts in stored run history and the disk log
  groupingInstructions: '', // custom "how to group" prompt text; '' = the built-in prompt
  tabsPerGroup: 4, // {groups} = about 1 group per this many tabs
  maxGroups: 8, // {maxGroups}: the most tab groups a tidy creates (Other included)
  otherPosition: 'end', // leftover tabs (fit no group): 'end' | 'start' of the window
  otherAsGroup: false, // put leftovers in their own tab group
  otherGroupName: 'Other', // title of that group
  keepUserGroups: false, // leave tab groups the user made by hand as they are (moved to the start, not tidied)
};

export async function loadSettings() {
  const stored = await chrome.storage.sync.get(DEFAULTS);
  return { ...DEFAULTS, ...stored };
}

export async function saveSettings(patch) {
  await chrome.storage.sync.set(patch);
}
