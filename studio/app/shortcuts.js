// @ts-check
/**
 * Keyboard shortcuts (batch 9 theme 8): one list of Studio's shortcuts, each of which a member
 * can turn off or bind to other keys. The choices are kept on the member's account (so they follow
 * them to another browser) and in this browser, for a service-key session that has no account.
 */

const KEY = 'bauta.shortcuts';
const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

/** @typedef {{ id: string, label: string, where: string, keys: string }} Shortcut */

/** @type {Shortcut[]} */
export const SHORTCUTS = [
  { id: 'palette', label: 'Open the command menu', where: 'Everywhere', keys: 'mod+k' },
  { id: 'shortcuts', label: 'Show the keyboard shortcuts', where: 'Everywhere', keys: 'shift+?' },
  { id: 'theme', label: 'Switch light / dark', where: 'Everywhere', keys: 'mod+shift+l' },
  { id: 'goto', label: 'Go to a workspace: this key, then a letter below', where: 'Everywhere', keys: 'g' },
  { id: 'run', label: 'Run the query', where: 'SQL editor, notebooks, GraphQL', keys: 'mod+enter' },
  { id: 'save', label: 'Save the query', where: 'SQL editor', keys: 'mod+s' },
  { id: 'complete', label: 'Suggest table and column names', where: 'SQL editor', keys: 'ctrl+space' },
];

/** After the go-to key: the letter, the workspace and its address. */
export const GO_TO = /** @type {const} */ ([
  ['o', 'Overview', '#/overview'],
  ['t', 'Table editor', '#/tables'],
  ['s', 'SQL editor', '#/sql'],
  ['d', 'Database', '#/database'],
  ['a', 'Authentication', '#/auth'],
  ['b', 'Storage', '#/storage'],
  ['f', 'Edge Functions', '#/functions'],
  ['i', 'Issues', '#/issues'],
  ['l', 'Logs', '#/logs'],
  ['m', 'Monitoring', '#/observability'],
  ['x', 'Security', '#/security'],
  ['p', 'Project settings', '#/settings'],
]);

/** @type {Record<string, string | false>} */
let choices = read();

function read() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return v && typeof v === 'object' ? clean(v) : {};
  } catch {
    return {};
  }
}

/** Only known ids, each `false` (off) or a key combination. @param {any} v */
export function clean(v) {
  /** @type {Record<string, string | false>} */
  const out = {};
  for (const s of SHORTCUTS) {
    const c = v?.[s.id];
    if (c === false) out[s.id] = false;
    else if (typeof c === 'string' && parseCombo(c) && c !== s.keys) out[s.id] = c;
  }
  return out;
}

/** The member's choices, as kept on their account. */
export function shortcutChoices() {
  return { ...choices };
}

/** Use these choices (from the account, or after a change). @param {any} v */
export function setShortcutChoices(v) {
  choices = clean(v);
  try {
    localStorage.setItem(KEY, JSON.stringify(choices));
  } catch {
    /* private mode */
  }
}

/** The keys a shortcut uses now, or null when it is off. @param {string} id */
export function keysOf(id) {
  const c = choices[id];
  if (c === false) return null;
  return c ?? SHORTCUTS.find((s) => s.id === id)?.keys ?? null;
}

/** @param {string} combo */
export function parseCombo(combo) {
  const parts = combo.toLowerCase().split('+');
  const key = parts.pop();
  if (!key) return null;
  const mods = new Set(parts);
  for (const m of mods) if (!['mod', 'ctrl', 'alt', 'shift', 'meta'].includes(m)) return null;
  return {
    key,
    mod: mods.has('mod'),
    ctrl: mods.has('ctrl'),
    alt: mods.has('alt'),
    shift: mods.has('shift'),
    meta: mods.has('meta'),
  };
}

/** @param {KeyboardEvent} e */
const keyName = (e) => (e.key === ' ' ? 'space' : e.key.toLowerCase());

/** Does this key press trigger the shortcut? @param {string} id @param {KeyboardEvent} e */
export function matches(id, e) {
  const keys = keysOf(id);
  const c = keys && parseCombo(keys);
  if (!c) return false;
  if (keyName(e) !== c.key) return false;
  // "mod" is ⌘ on a Mac and Ctrl elsewhere; either is accepted so a combination works on both.
  const ctrl = c.ctrl || (c.mod && !mac);
  const meta = c.meta || (c.mod && mac);
  if (c.mod) {
    if (!(e.ctrlKey || e.metaKey)) return false;
  } else if (e.ctrlKey !== ctrl || e.metaKey !== meta) return false;
  // `?` needs Shift on most layouts: only check Shift for letters and named keys.
  if (c.key.length > 1 || /[a-z0-9]/.test(c.key)) {
    if (e.shiftKey !== c.shift) return false;
  }
  return e.altKey === c.alt;
}

/** The key combination of a key press, for recording a new binding. @param {KeyboardEvent} e */
export function comboOf(e) {
  if (['Control', 'Meta', 'Shift', 'Alt'].includes(e.key)) return null;
  const parts = [];
  if (e.ctrlKey || e.metaKey) parts.push(e.ctrlKey && e.metaKey ? 'ctrl+meta' : 'mod');
  if (e.altKey) parts.push('alt');
  if (e.shiftKey) parts.push('shift');
  parts.push(keyName(e));
  return parts.join('+');
}

/** How a combination is written on this computer: ⌘K, Ctrl K. @param {string | null} combo */
export function display(combo) {
  if (!combo) return 'Off';
  const names = /** @type {Record<string, string>} */ ({
    mod: mac ? '⌘' : 'Ctrl',
    meta: mac ? '⌘' : 'Win',
    ctrl: mac ? '⌃' : 'Ctrl',
    alt: mac ? '⌥' : 'Alt',
    shift: mac ? '⇧' : 'Shift',
    enter: mac ? '↩' : 'Enter',
    space: 'Space',
  });
  const parts = combo.split('+').map((p) => names[p] ?? (p.length === 1 ? p.toUpperCase() : p));
  return parts.join(mac ? '' : ' ');
}

/** The label of a shortcut's current keys, for buttons and hints. @param {string} id */
export const shortcutLabel = (id) => display(keysOf(id));

/** Shortcuts that would fire on the same keys. @param {Record<string, string | false>} c */
export function conflicts(c) {
  /** @type {Map<string, string[]>} */
  const seen = new Map();
  for (const s of SHORTCUTS) {
    const k = c[s.id] === false ? null : (c[s.id] ?? s.keys);
    if (!k) continue;
    seen.set(String(k), [...(seen.get(String(k)) ?? []), s.id]);
  }
  return [...seen.values()].filter((ids) => ids.length > 1);
}
