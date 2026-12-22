// Composes one managed Herdr Desktop layout that shows extension buttons in the tab row.
//
// Shared, byte-identical, by @ainova-systems/operator (Operator + Tasks) and
// @ainova-systems/herdr-code (Code). Each installer calls syncLayout() after it has
// installed or removed its own mods; the buttons follow the mods present in the
// profile, so install and removal order do not matter.
//
// Herdr's shipped layouts and mods are read-only and its tab row (mod sheet-tabs)
// draws only Files and Changes. This file copies the locally installed main layout and
// sheet-tabs mod into a managed layout and tab row, adds the buttons, and shows that
// layout when the person was on Herdr's main layout. It never ships Herdr's sources,
// never edits a shipped file or a person's own layout, and changes nothing when
// automatic placement is unsafe: the result then carries the manual step instead.
//
// Node.js built-ins only. Plain JavaScript, no build step.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const LAYOUT_HELPER_VERSION = 2;
export const MANAGED_LAYOUT = 'herdr-extensions';
export const MANAGED_TABS = 'herdr-extensions-tabs';
export const MANAGED_TITLE = 'Herdr + extensions';
const RECEIPT = '.herdr-extensions-layout.json';
const STAGE = '.herdr-extensions-stage';
const STOCK_LAYOUT = 'main';
const STOCK_TABS = 'sheet-tabs';
// Files Herdr writes into a mod folder for editors. Never owned, removed with the folder.
const EDITOR_FILES = ['gpui-kit.d.ts', 'jsconfig.json'];

/**
 * Every extension the managed tab row can show, in tab-row order. A button appears when
 * all of its extension's mods are installed. "panel" buttons open a block in the side
 * panel stack (like Files and Changes); "open" buttons toggle the mod's overlay, and their
 * optional "context" opens that mod as a dialog with those props on a right click.
 */
export const EXTENSIONS = [
  { id: 'code', mods: ['herdr-code'], buttons: [
    { id: 'code', label: 'Code', icon: 'mods/workspace-chrome/square-pen.svg', place: 'before-files', open: 'herdr-code',
      // Right click: the SSH host settings of a remote space (a notice in a local one).
      context: { props: { settings: true }, width: 390 } },
  ] },
  { id: 'operator', mods: ['operator-panel', 'task-board'], buttons: [
    // A panel's id is also its stack child's id; the operator-panel mod polls only while that child shows.
    { id: 'operator-panel', label: 'Operator', icon: 'mods/workspace-chrome/server.svg', place: 'after-changes', panel: 'operator-panel' },
    { id: 'tasks', label: 'Tasks', icon: 'mods/workspace-chrome/circle-check.svg', place: 'after-changes', open: 'task-board' },
  ] },
];

const sha = text => createHash('sha256').update(text).digest('hex');

function readText(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error('expected a regular file at ' + path);
  return readFileSync(path, 'utf8');
}

/** Extension ids whose mods are all installed in the profile, in EXTENSIONS order. */
export function detectExtensions(home) {
  return EXTENSIONS.filter(ext => ext.mods.every(mod =>
    existsSync(join(home, 'mods', mod, 'main.js')) && existsSync(join(home, 'mods', mod, 'mod.json')))).map(ext => ext.id);
}

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const child of Array.isArray(node.children) ? node.children : []) walk(child, visit);
}

function once(source, anchor) {
  const parts = source.split(anchor);
  return parts.length === 2 ? parts : undefined;
}

// Text edits on the copied tab row. Each anchor must occur exactly once, or nothing is composed.
const TAB_EDITS = [
  { anchor: 'export default class Tabs extends View {', edit: (a, block) => block + '\n' + a },
  { anchor: 'const enabled = shared("workspace.panels") ?? ["files", "changes"];',
    edit: () => 'const enabled = [...(shared("workspace.panels") ?? ["files", "changes"]), ...EXTENSION_PANELS];' },
  { anchor: 'const panelWidths = (enabled.includes("files") ? 64 : 0) + (enabled.includes("changes") ? 86 : 0);',
    edit: a => a.slice(0, -1) + ' + EXTENSION_LABEL_WIDTH;' },
  { anchor: 'const iconWidths = enabled.filter(panel => panel === "files" || panel === "changes").length * 32;',
    edit: a => a.slice(0, -1) + ' + EXTENSION_BUTTONS.length * 32;' },
  { anchor: '.when(panelIcons && enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))',
    edit: a => '.children(extensionButtons("before-files", panelIcons, panelLabels, panelButton, t, stop))\n        ' + a },
  { anchor: '.when(panelIcons && enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))',
    edit: a => a + '\n        .children(extensionButtons("after-changes", panelIcons, panelLabels, panelButton, t, stop))' },
];

function tabBlock(buttons) {
  const data = buttons.map(({ id, label, icon, place, open, context }) => ({ id, label, icon, place, ...(open ? { open } : {}), ...(context ? { context } : {}) }));
  const width = buttons.reduce((sum, b) => sum + 30 + 8 * b.label.length, 0);
  return [
    '// Extension buttons added by herdr-layout ' + LAYOUT_HELPER_VERSION + '. Installers rewrite this copy; edit a clone instead.',
    'const EXTENSION_BUTTONS = ' + JSON.stringify(data) + ';',
    'const EXTENSION_PANELS = ' + JSON.stringify(buttons.filter(b => b.panel).map(b => b.id)) + ';',
    'const EXTENSION_LABEL_WIDTH = ' + width + ';',
    'function extensionButtons(place, icons, labels, panelButton, t, stop) {',
    '  if (!icons) return [];',
    '  return EXTENSION_BUTTONS.filter(b => b.place === place).map(b => b.open',
    '    ? h_flex().id("panel-" + b.id).h(28).px(9).gap(6).flex_none().items_center().rounded(7)',
    '      .accessibility_label(b.label).when(!labels, el => el.tooltip(b.label))',
    '      .text_size(12.5).text_color(t.muted).hover(s => s.bg(t.hover)).on_mouse_down("left", stop)',
    '      .on_click(() => run("mod.open", { name: b.open })).child(svg(b.icon).size(14)).when(labels, el => el.child(b.label))',
    '      .when(Boolean(b.context), el => el.on_mouse_down("right", (_e, cx) => { cx.stop_propagation();',
    '        openOverlay({ mod: b.open, kind: "dialog", width: b.context.width, props: b.context.props }); }))',
    '    : panelButton(b.id, b.label, b.icon));',
    '}',
    '',
  ].join('\n');
}

/**
 * Pure composition. Inputs are the text of the locally installed main layout and of the
 * sheet-tabs mod files ({ "main.js": text, ... }), and the extension ids to show.
 * Returns { ok: true, layout, tabs } with the managed layout text and tab row files,
 * or { ok: false, reason } when the stock files do not have the expected shape.
 */
export function composeLayout({ stockLayout, stockTabs, extensions, appVersion }) {
  const buttons = EXTENSIONS.filter(ext => extensions.includes(ext.id)).flatMap(ext => ext.buttons);
  if (!buttons.length) return { ok: false, reason: 'no extension to show' };
  let root;
  try { root = JSON.parse(stockLayout); } catch { return { ok: false, reason: 'the main layout is not valid JSON' }; }
  const rows = [], bodies = [], ids = new Set();
  walk(root, node => {
    if (typeof node.id === 'string') ids.add(node.id);
    if (node.content?.mod === STOCK_TABS) rows.push(node);
    if (node.id === 'panel-body') bodies.push(node);
  });
  if (rows.length !== 1) return { ok: false, reason: 'the main layout does not have exactly one sheet-tabs row' };
  const body = bodies[0];
  if (bodies.length !== 1 || body.type !== 'stack' || !Array.isArray(body.children) || !body.children.some(c => c.id === 'files')) {
    return { ok: false, reason: 'the main layout has no side panel stack with Files' };
  }
  for (const b of buttons) if (b.panel && ids.has(b.id)) return { ok: false, reason: 'the main layout already has a node named ' + b.id };
  rows[0].content = { ...rows[0].content, mod: MANAGED_TABS };
  for (const b of buttons) if (b.panel) body.children.push({ id: b.id, type: 'block', content: { mod: b.panel } });
  const { id, type, ...rest } = root;
  const layout = { id, type, title: MANAGED_TITLE, cloned_from: { name: STOCK_LAYOUT, ...(appVersion ? { version: appVersion } : {}) }, ...rest };

  if (typeof stockTabs?.['main.js'] !== 'string' || typeof stockTabs['mod.json'] !== 'string') {
    return { ok: false, reason: 'the sheet-tabs mod lacks main.js or mod.json' };
  }
  let main = stockTabs['main.js'];
  const block = tabBlock(buttons);
  for (const { anchor, edit } of TAB_EDITS) {
    const parts = once(main, anchor);
    if (!parts) return { ok: false, reason: 'the sheet-tabs mod changed shape near: ' + anchor.slice(0, 48) };
    main = parts[0] + edit(anchor, block) + parts[1];
  }
  // Opening this copy as the hidden-tabs popup must reach the copy, not the shipped mod.
  const popup = once(main, 'openOverlay({ mod: "sheet-tabs", kind: "popup"');
  if (!popup) return { ok: false, reason: 'the sheet-tabs mod changed shape near its popup' };
  main = popup[0] + 'openOverlay({ mod: "' + MANAGED_TABS + '", kind: "popup"' + popup[1];
  let mod;
  try { mod = JSON.parse(stockTabs['mod.json']); } catch { return { ok: false, reason: 'the sheet-tabs mod.json is not valid JSON' }; }
  const tabs = { 'mod.json': JSON.stringify({ ...mod, title: MANAGED_TITLE + ' tabs' }, null, 2) + '\n', 'main.js': main };
  for (const [name, text] of Object.entries(stockTabs)) {
    if (!(name in tabs) && name.endsWith('.js')) tabs[name] = text;
  }
  return { ok: true, layout: JSON.stringify(layout, null, 2) + '\n', tabs };
}

function readStock(home) {
  const stockLayout = readText(join(home, 'layouts', STOCK_LAYOUT + '.json'));
  const folder = join(home, 'mods', STOCK_TABS);
  const stockTabs = {};
  if (existsSync(folder)) {
    for (const name of readdirSync(folder)) {
      if (name === 'mod.json' || name.endsWith('.js')) stockTabs[name] = readText(join(folder, name));
    }
  }
  return { stockLayout, stockTabs };
}

function readReceipt(home) {
  const text = readText(join(home, RECEIPT));
  if (text === undefined) return undefined;
  let data;
  try { data = JSON.parse(text); } catch { data = undefined; }
  const owned = data?.files && typeof data.files === 'object' ? Object.entries(data.files) : [];
  const path = new RegExp('^(layouts/' + MANAGED_LAYOUT + '\\.json|mods/' + MANAGED_TABS + '/(mod\\.json|[a-z][a-z0-9-]*\\.js))$');
  if (data?.schema !== 1 || !Number.isInteger(data.helper) || !Array.isArray(data.extensions) || !owned.length || !owned.every(([name, hash]) => path.test(name) && /^[a-f0-9]{64}$/.test(hash))) {
    throw new Error('invalid managed layout receipt at ' + join(home, RECEIPT));
  }
  return data;
}

/** Which layout the window shows, from Herdr's shared state (main when unset). */
function activeLayout(home) {
  try { return JSON.parse(readText(join(home, 'shared.json')) ?? '{}').layout ?? STOCK_LAYOUT; }
  catch { return undefined; }
}

/**
 * Asks herdr-app whether a window runs on this profile: 'open', 'closed', or 'unknown'.
 * herdr-app status talks to the running window and never starts one. Only its own
 * "no Herdr window" answer counts as closed; a missing program, a timeout or any other
 * answer is unknown, and unknown never leads to a write of shared.json.
 */
export function windowState(home, herdrApp = 'herdr-app') {
  try {
    execFileSync(herdrApp, ['status'], { env: { ...process.env, HERDR_APP_HOME: home }, timeout: 15_000, stdio: 'pipe', encoding: 'utf8' });
    return 'open';
  } catch (error) {
    const said = String(error?.stderr ?? '') + String(error?.stdout ?? '');
    return error?.status === 2 && /no Herdr window/.test(said) ? 'closed' : 'unknown';
  }
}

/**
 * Shows a layout and says whether it did. Any exception in the window check or the switch
 * reads as "not switched", so the caller returns manual instead of throwing past files it wrote.
 */
function switchLayout(home, name, herdrApp) {
  try { return switchLayoutOnce(home, name, herdrApp); } catch { return false; }
}

/** Shows a layout: through the open window, or in shared state when no window runs. */
function switchLayoutOnce(home, name, herdrApp) {
  const state = windowState(home, herdrApp);
  if (state === 'open') {
    try {
      execFileSync(herdrApp, ['do', 'layout.switch', '--name', name], {
        env: { ...process.env, HERDR_APP_HOME: home }, timeout: 15_000, stdio: 'pipe' });
      return activeLayout(home) === name;
    } catch { return false; }
  }
  if (state !== 'closed') return false;
  const path = join(home, 'shared.json');
  const text = readText(path);
  let shared = {};
  if (text !== undefined) {
    try { shared = JSON.parse(text); } catch { return false; }
    if (!shared || typeof shared !== 'object' || Array.isArray(shared)) return false;
  }
  writeAtomic(path, JSON.stringify({ ...shared, layout: name }));
  return true;
}

function writeAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + '.herdr-extensions-tmp';
  writeFileSync(temp, text);
  renameSync(temp, path);
}

function appVersionOf(herdrApp) {
  try {
    const out = execFileSync(herdrApp, ['--version'], { timeout: 15_000, stdio: 'pipe', encoding: 'utf8' });
    return /(\d+\.\d+\.\d+\S*)/.exec(out)?.[1];
  } catch { return undefined; }
}

function manualStep(reason) {
  return 'The buttons were not placed: ' + reason + '. Nothing was changed. ' +
    'The command palette entries still work. To get the buttons, switch Herdr to its main layout ' +
    '(Settings > Look, or herdr-app do layout.switch --name main) and run this install or update again, ' +
    'or add the views to your own layout as the extension\'s documentation describes.';
}

/** Copies the person's main layout choices (Pane gaps, Sidebar button, ...) once. */
function carrySettings(home) {
  const path = join(home, 'settings.json');
  const text = readText(path);
  if (text === undefined) return;
  let settings;
  try { settings = JSON.parse(text); } catch { return; }
  const layouts = settings?.layouts;
  if (!layouts || typeof layouts !== 'object' || !layouts[STOCK_LAYOUT] || layouts[MANAGED_LAYOUT] !== undefined) return;
  writeAtomic(path, JSON.stringify({ ...settings, layouts: { ...layouts, [MANAGED_LAYOUT]: layouts[STOCK_LAYOUT] } }, null, 2) + '\n');
}

/**
 * Replaces the managed files and the receipt as one change. next maps each path to its
 * new text, or to undefined to delete it. The old files move aside on the same filesystem
 * and come back on any failure, the receipt included.
 */
function replaceFiles(home, next) {
  const stage = join(home, STAGE);
  if (existsSync(stage)) throw new Error('a managed layout change is in progress or was interrupted, inspect ' + stage);
  mkdirSync(stage, { mode: 0o700 });
  const undo = [];
  let keep = false;
  try {
    // The receipt goes last, so it never names files that are not in place.
    const names = Object.keys(next).sort((a, b) => (a === RECEIPT) - (b === RECEIPT));
    for (const name of names) {
      const dest = join(home, name);
      if (existsSync(dest)) {
        const backup = join(stage, 'backup', name);
        mkdirSync(dirname(backup), { recursive: true });
        renameSync(dest, backup);
        undo.push(() => renameSync(backup, dest));
      }
      if (next[name] !== undefined) {
        const staged = join(stage, 'new', name);
        mkdirSync(dirname(staged), { recursive: true });
        writeFileSync(staged, next[name]);
        mkdirSync(dirname(dest), { recursive: true });
        renameSync(staged, dest);
        undo.push(() => unlinkSync(dest));
      }
    }
    if (replaceFiles.failAfter) replaceFiles.failAfter(names);
  } catch (cause) {
    const failed = [];
    for (const step of undo.reverse()) { try { step(); } catch (error) { failed.push(error); } }
    if (failed.length) { keep = true; throw new Error('incomplete rollback, recover the backup in ' + stage, { cause }); }
    throw cause;
  } finally {
    if (!keep) rmSync(stage, { recursive: true, force: true });
  }
}
/** Tests only: a hook that throws after every file is in place, to prove the rollback. */
export function failLayoutWritesForTest(hook) { replaceFiles.failAfter = hook; }

function removeTabsFolder(home) {
  const folder = join(home, 'mods', MANAGED_TABS);
  if (!existsSync(folder)) return;
  const rest = readdirSync(folder);
  if (rest.every(name => EDITOR_FILES.includes(name))) {
    for (const name of rest) unlinkSync(join(folder, name));
    rmdirSync(folder);
  }
}

const receiptText = data => JSON.stringify(data, null, 2) + '\n';

/**
 * Brings the managed layout in line with the extensions installed in the profile.
 * options: { home, herdrApp = 'herdr-app', exclude = [], dryRun = false }
 *   exclude  extension ids to leave out although their mods are still present. An
 *            installer that removes its extension calls syncLayout with its own id
 *            BEFORE deleting its mods, so the window never shows a layout naming a
 *            missing mod, and once more after.
 * Resolves { state, message, extensions, manual? } where state is one of
 *   placed    the managed layout was written and shown
 *   updated   the managed layout was rewritten, or shown on a retry
 *   unchanged nothing to do
 *   removed   no extension is left: the managed layout was removed and main shown again
 *   manual    nothing more was safe to change; manual holds the step for the person
 * Throws only on an I/O failure, after rolling its own files back.
 */
export async function syncLayout({ home, herdrApp = 'herdr-app', exclude = [], dryRun = false }) {
  const extensions = detectExtensions(home).filter(id => !exclude.includes(id));
  const receipt = readReceipt(home);
  const owned = receipt?.files ?? {};
  const result = (state, message, extra = {}) => ({ state, message, extensions, ...extra });
  // A managed file the receipt does not describe (or describes differently) is someone's edit.
  const managedPaths = ['layouts/' + MANAGED_LAYOUT + '.json'];
  const tabsDir = join(home, 'mods', MANAGED_TABS);
  if (existsSync(tabsDir)) for (const name of readdirSync(tabsDir)) if (!EDITOR_FILES.includes(name)) managedPaths.push('mods/' + MANAGED_TABS + '/' + name);
  for (const name of new Set([...managedPaths, ...Object.keys(owned)])) {
    const text = readText(join(home, name));
    if (text === undefined && owned[name] === undefined) continue;
    if (text === undefined || owned[name] === undefined || sha(text) !== owned[name]) {
      return result('manual', 'managed layout files were changed by hand',
        { manual: 'The managed layout files (' + name + ') differ from what was installed. Nothing was changed. ' +
          'Keep your edits by cloning the layout under a new name, then delete layouts/' + MANAGED_LAYOUT + '.json, ' +
          'mods/' + MANAGED_TABS + '/ and ' + RECEIPT + ' from ' + home + ' and run this again.' });
    }
  }
  const active = activeLayout(home);
  const newer = receipt && receipt.helper > LAYOUT_HELPER_VERSION;

  if (!extensions.length) {
    if (!receipt) return result('unchanged', 'no managed layout');
    if (active === undefined) return result('manual', 'Herdr\'s shared state is unreadable', { manual: 'Switch Herdr to its main layout (Settings > Look), then run the removal again.' });
    if (dryRun) return result('removed', 'would remove the managed layout');
    if (active === MANAGED_LAYOUT && !switchLayout(home, STOCK_LAYOUT, herdrApp)) {
      return result('manual', 'the window could not be switched back to main', {
        manual: 'Switch Herdr to its main layout (Settings > Look), then run the removal again.' });
    }
    replaceFiles(home, Object.fromEntries([...Object.keys(owned), RECEIPT].map(name => [name, undefined])));
    removeTabsFolder(home);
    return result('removed', 'removed the managed layout' + (active === MANAGED_LAYOUT ? ' and showed main again' : ''));
  }

  if (!receipt && active !== STOCK_LAYOUT) {
    const why = active === undefined ? 'Herdr\'s shared state is unreadable' : 'the window shows the layout "' + active + '", not Herdr\'s main layout';
    return result('manual', why, { manual: manualStep(why) });
  }
  // Files a newer helper wrote stay as they are; only showing them is retried below.
  let files = owned, wrote = false;
  if (newer) {
    const same = receipt.extensions.length === extensions.length && extensions.every(id => receipt.extensions.includes(id));
    if (!same) {
      return result('manual', 'the managed layout was written by a newer version of this helper', {
        manual: 'Another Herdr extension installed a newer managed layout. Nothing was changed. ' +
          'Update the other extension (its update command) or this one to its latest version, then run this again.' });
    }
  } else {
    const { stockLayout, stockTabs } = readStock(home);
    if (stockLayout === undefined) return result('manual', 'Herdr\'s main layout is missing', { manual: manualStep('Herdr has not written its main layout yet; open Herdr Desktop once') });
    const composed = composeLayout({ stockLayout, stockTabs, extensions, appVersion: appVersionOf(herdrApp) });
    if (!composed.ok) return result('manual', composed.reason, { manual: manualStep(composed.reason + ' (this Herdr version is not supported for automatic placement)') });
    const next = { ['layouts/' + MANAGED_LAYOUT + '.json']: composed.layout };
    for (const [name, text] of Object.entries(composed.tabs)) next['mods/' + MANAGED_TABS + '/' + name] = text;
    files = Object.fromEntries(Object.entries(next).map(([name, text]) => [name, sha(text)]));
    const same = receipt?.helper === LAYOUT_HELPER_VERSION && Object.keys(files).length === Object.keys(owned).length &&
      Object.entries(files).every(([name, hash]) => owned[name] === hash);
    if (!same) {
      if (dryRun) return result(receipt ? 'updated' : 'placed', 'would write the managed layout');
      for (const name of Object.keys(owned)) if (!(name in next)) next[name] = undefined;
      // Until the window shows the layout once, every run retries showing it.
      next[RECEIPT] = receiptText({ schema: 1, helper: LAYOUT_HELPER_VERSION, extensions, files, show: receipt ? receipt.show ?? 'done' : 'pending' });
      replaceFiles(home, next);
      wrote = true;
      // Carrying the person's choices is a courtesy: a failure there changes no outcome.
      if (!receipt) try { carrySettings(home); } catch { /* the managed layout starts at Herdr's defaults */ }
    }
  }
  const pending = (wrote ? (receipt ? receipt.show ?? 'done' : 'pending') : receipt.show ?? 'done') === 'pending';
  // Marking the layout shown can fail like any write; the next run then retries the switch, which is harmless.
  const done = () => { try { writeAtomic(join(home, RECEIPT), receiptText({ ...readReceipt(home), show: 'done' })); } catch { /* retried next run */ } };
  if (pending && active === STOCK_LAYOUT) {
    if (dryRun) return result(wrote ? 'placed' : 'updated', 'would show the managed layout');
    if (!switchLayout(home, MANAGED_LAYOUT, herdrApp)) {
      return result('manual', 'the window was not switched to the managed layout', {
        manual: 'Choose the "' + MANAGED_TITLE + '" layout in Herdr (Settings > Look) to see the buttons, or run this again with Herdr open.' });
    }
    done();
    return result(receipt ? 'updated' : 'placed', 'showed the managed layout "' + MANAGED_TITLE + '" with ' + extensions.join(' + '));
  }
  // The person chose another layout meanwhile: that choice stands.
  if (pending && !dryRun) done();
  const where = active === MANAGED_LAYOUT ? '' : '; the window shows "' + active + '", choose "' + MANAGED_TITLE + '" to see the buttons';
  if (!wrote) return result('unchanged', 'managed layout is current' + (newer ? ' (written by a newer helper)' : '') + where);
  return result('updated', 'updated the managed layout "' + MANAGED_TITLE + '" with ' + extensions.join(' + ') + where);
}

/** Read-only summary for status commands. */
export function layoutStatus(home) {
  const receipt = readReceipt(home);
  const active = activeLayout(home);
  if (!receipt) return { placed: false, active, extensions: detectExtensions(home) };
  const modified = Object.entries(receipt.files).filter(([name, hash]) => {
    const text = readText(join(home, name));
    return text === undefined || sha(text) !== hash;
  }).map(([name]) => name);
  return { placed: true, shown: active === MANAGED_LAYOUT, active, helper: receipt.helper, extensions: receipt.extensions, modified };
}
