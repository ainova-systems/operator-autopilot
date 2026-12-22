// The Operator and Tasks buttons in Herdr Desktop: one block of this package's own, docked in the
// layout the window shows. Herdr's tab row and layouts are not changed or copied beyond that: on
// Herdr's read-only main layout the block goes into a personal copy named after this package, on a
// personal layout it is added as one node beside the tab row and taken out again on removal.
// Every other node of a layout is kept as it is, byte for byte.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const BUTTONS_MOD = 'operator-buttons';
/** The personal copy of Herdr's main layout that carries the buttons. */
export const COPY_LAYOUT = 'operator-main';
export const COPY_TITLE = 'Herdr + Operator';
const NODE_ID = 'operator-buttons';
const WRAP_ID = 'operator-tab-row';
// Wide enough for "Operator" and "Tasks" with their icons at the tab row's type size.
const NODE_WIDTH = 190;
const RECEIPT = '.operator-herdr-layout.json';
const STOCK = 'main';
const TAB_ROW_MOD = 'sheet-tabs';
const SHIPPED = ['main', 'terminals', 'win98'];
// The layout of an earlier version of this package, retired on install, update and removal.
const EARLIER = { receipt: '.herdr-extensions-layout.json', layout: 'herdr-extensions', tabs: 'mods/herdr-extensions-tabs' };
const EDITOR_FILES = ['gpui-kit.d.ts', 'jsconfig.json'];

type Node = { id?: unknown; type?: unknown; size?: unknown; content?: { mod?: unknown }; children?: Node[]; [key: string]: unknown };
// copy: the layout is this package's own copy of main; base: its hash without the buttons, so it can go
// once nothing else was added to it. A copy kept because it held more stays recorded, without buttons.
// keptCopy: the base hash of the own copy while it is kept without the buttons and they sit elsewhere.
type Receipt = { schema: 1; layout: string; copy: boolean; base?: string; keptCopy?: string; show?: 'pending' | 'done' };
export type ButtonsState = 'placed' | 'unchanged' | 'removed' | 'manual';
export interface ButtonsResult { state: ButtonsState; message: string; manual?: string; notes: string[] }

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
/** Herdr writes layouts as two-space JSON; only a file in that form is edited, so nothing else in it moves. */
const format = (value: unknown) => JSON.stringify(value, null, 2) + '\n';

function readText(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error('expected a regular file at ' + path);
  return readFileSync(path, 'utf8');
}

function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + '.operator-tmp';
  writeFileSync(temp, text);
  renameSync(temp, path);
}

function walk(node: Node, visit: (node: Node, parent: Node | undefined, index: number) => void, parent?: Node, index = -1): void {
  visit(node, parent, index);
  if (Array.isArray(node.children)) node.children.forEach((child, i) => walk(child, visit, node, i));
}

/** The layout's tree when its file is in Herdr's own form, else why it is left alone. */
function parse(text: string): { root: Node } | { reason: string } {
  let root: Node;
  try { root = JSON.parse(text); } catch { return { reason: 'the layout is not valid JSON' }; }
  if (!root || typeof root !== 'object' || Array.isArray(root)) return { reason: 'the layout is not a layout tree' };
  if (format(root) !== text) return { reason: 'the layout file is not in the form Herdr writes, so an edit could move other parts of it' };
  return { root };
}

const block = (): Node => ({ id: NODE_ID, type: 'block', size: { px: NODE_WIDTH }, window_drag: true, content: { mod: BUTTONS_MOD } });

/**
 * Adds the buttons block at the start of the layout's tab row. The tab row block is wrapped in a
 * row of this package's own, which takes over the tab row's size; nothing else changes.
 */
export function addButtons(text: string): { ok: true; text: string } | { ok: false; reason: string } {
  const parsed = parse(text);
  if ('reason' in parsed) return { ok: false, reason: parsed.reason };
  const rows: { parent: Node; index: number }[] = [];
  const wraps: Node[] = [];
  let taken = false;
  walk(parsed.root, (node, parent, index) => {
    if (node.id === NODE_ID) taken = true;
    if (node.id === WRAP_ID) wraps.push(node);
    if (node.type === 'block' && node.content?.mod === TAB_ROW_MOD && parent) rows.push({ parent, index });
  });
  if (taken) return { ok: false, reason: 'the layout already has a node named ' + NODE_ID };
  // The own row an uninstall kept because another mod's block was put into it: the block goes back in.
  if (wraps.length === 1 && Array.isArray(wraps[0]!.children)) {
    wraps[0]!.children.unshift(block());
    return { ok: true, text: format(parsed.root) };
  }
  if (wraps.length) return { ok: false, reason: 'the layout has more than one node named ' + WRAP_ID };
  if (rows.length !== 1) return { ok: false, reason: 'the layout does not have exactly one Herdr tab row' };
  const { parent, index } = rows[0]!;
  const row = parent.children![index]!;
  const inner: Node = { ...row, size: { weight: 1 } };
  parent.children![index] = {
    id: WRAP_ID, type: 'row', ...(row.size !== undefined ? { size: row.size } : {}), resizable: false,
    children: [block(), inner],
  };
  return { ok: true, text: format(parsed.root) };
}

/** Takes the buttons block out and gives the tab row its place and size back. */
export function removeButtons(text: string): { ok: true; text: string; found: boolean; buttons: boolean } | { ok: false; reason: string } {
  const parsed = parse(text);
  if ('reason' in parsed) return { ok: false, reason: parsed.reason };
  // found: anything of this package's changed; buttons: the buttons block itself was there.
  let found = false, buttons = false;
  const visit = (node: Node): void => {
    if (!Array.isArray(node.children)) return;
    node.children = node.children.flatMap(child => {
      if (child.id === NODE_ID) { found = buttons = true; return []; }
      const kids = Array.isArray(child.children) ? child.children : [];
      if (child.id === WRAP_ID) {
        const rest = kids.filter(k => k.id !== NODE_ID);
        if (rest.length !== kids.length) found = buttons = true;
        // Anything else put into this row stays, in the row, until it is gone; then the row goes too.
        if (rest.length !== 1) return rest.length === kids.length ? [child] : [{ ...child, children: rest }];
        found = true;
        const inner: Node = { ...rest[0]! };
        if (child.size === undefined) delete inner.size; else inner.size = child.size;
        return [inner];
      }
      return [child];
    });
    node.children.forEach(visit);
  };
  visit(parsed.root);
  return { ok: true, text: format(parsed.root), found, buttons };
}

/** Whether a layout holds anything this package placed: the buttons block or its own row. */
function holdsOwn(text: string | undefined): boolean {
  if (text === undefined) return false;
  try {
    let found = false;
    walk(JSON.parse(text), node => { if (node.id === WRAP_ID || (node.id === NODE_ID && node.content?.mod === BUTTONS_MOD)) found = true; });
    return found;
  } catch { return false; }
}

export function hasButtons(text: string | undefined): boolean {
  if (text === undefined) return false;
  try {
    let found = false;
    walk(JSON.parse(text), node => { if (node.id === NODE_ID && node.content?.mod === BUTTONS_MOD) found = true; });
    return found;
  } catch { return false; }
}

const layoutPath = (home: string, name: string) => join(home, 'layouts', name + '.json');
/** Only this package's own copy is named; any other layout's name is the person's. */
const named = (receipt: Pick<Receipt, 'copy'>) => receipt.copy ? 'the "' + COPY_TITLE + '" layout' : 'the layout your window showed';

/** Which layout the window shows, from Herdr's shared state (main when unset); undefined when unreadable. */
function activeLayout(home: string): string | undefined {
  try {
    const value = JSON.parse(readText(join(home, 'shared.json')) ?? '{}').layout ?? STOCK;
    return typeof value === 'string' ? value : undefined;
  } catch { return undefined; }
}

/**
 * Asks herdr-app whether a window runs on this profile. Only its own "no Herdr window" answer
 * counts as closed; anything else it cannot read is unknown, and unknown never writes shared state.
 */
export function windowState(home: string, herdrApp = 'herdr-app'): 'open' | 'closed' | 'unknown' {
  try {
    execFileSync(herdrApp, ['status'], { env: { ...process.env, HERDR_APP_HOME: home }, timeout: 15_000, stdio: 'pipe', encoding: 'utf8' });
    return 'open';
  } catch (error) {
    const e = error as { status?: number; stderr?: unknown; stdout?: unknown };
    return e?.status === 2 && /no Herdr window/.test(String(e.stderr ?? '') + String(e.stdout ?? '')) ? 'closed' : 'unknown';
  }
}

/** Shows a layout through the open window, or in shared state when no window runs; false when it could not. */
function switchLayout(home: string, name: string, herdrApp: string): boolean {
  try {
    const state = windowState(home, herdrApp);
    if (state === 'open') {
      execFileSync(herdrApp, ['do', 'layout.switch', '--name', name], { env: { ...process.env, HERDR_APP_HOME: home }, timeout: 15_000, stdio: 'pipe' });
      return activeLayout(home) === name;
    }
    if (state !== 'closed') return false;
    const path = join(home, 'shared.json');
    const text = readText(path);
    const shared = text === undefined ? {} : JSON.parse(text);
    if (!shared || typeof shared !== 'object' || Array.isArray(shared)) return false;
    writeAtomic(path, JSON.stringify({ ...shared, layout: name }));
    return true;
  } catch { return false; }
}

function appVersion(herdrApp: string): string | undefined {
  try {
    const out = execFileSync(herdrApp, ['--version'], { timeout: 15_000, stdio: 'pipe', encoding: 'utf8' });
    return /(\d+\.\d+\.\d+\S*)/.exec(out)?.[1];
  } catch { return undefined; }
}

/** Copies or drops the person's choices for main (pane gaps, sidebar button, ...) under the copy's name. */
function copySettings(home: string, add: boolean): void {
  try {
    const path = join(home, 'settings.json');
    const text = readText(path);
    if (text === undefined) return;
    const settings = JSON.parse(text);
    const layouts = settings?.layouts;
    if (!layouts || typeof layouts !== 'object') return;
    if (add && (!layouts[STOCK] || layouts[COPY_LAYOUT] !== undefined)) return;
    if (!add && layouts[COPY_LAYOUT] === undefined) return;
    const next = { ...layouts };
    if (add) next[COPY_LAYOUT] = layouts[STOCK]; else delete next[COPY_LAYOUT];
    writeAtomic(path, JSON.stringify({ ...settings, layouts: next }, null, 2) + '\n');
  } catch { /* a courtesy: the copy then starts at Herdr's defaults */ }
}

function readReceipt(home: string): Receipt | undefined {
  const text = readText(join(home, RECEIPT));
  if (text === undefined) return undefined;
  let data: Receipt | undefined;
  try { data = JSON.parse(text); } catch { data = undefined; }
  if (data?.schema !== 1 || typeof data.layout !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(data.layout) || typeof data.copy !== 'boolean') {
    throw new Error('invalid buttons receipt at ' + join(home, RECEIPT));
  }
  return data;
}
const writeReceipt = (home: string, receipt: Receipt) => writeAtomic(join(home, RECEIPT), JSON.stringify(receipt, null, 2) + '\n');

function manualStep(why: string): string {
  return 'The Operator and Tasks buttons were not placed: ' + why + '. Nothing in the layout was changed. ' +
    'The command palette entries "Operator status" and "Operator tasks" still work. To get the buttons, switch Herdr to its ' +
    'main layout (Settings > Look) and run this install or update again, or add a block with mod "' + BUTTONS_MOD +
    '" to your own layout as the documentation describes.';
}

/**
 * Retires the layout an earlier version of this package placed. Its files go only when they are
 * exactly as that version recorded them; edited files stay and are named in the notes.
 */
function retireEarlier(home: string, herdrApp: string, notes: string[]): ButtonsResult | undefined {
  const text = readText(join(home, EARLIER.receipt));
  if (text === undefined) return undefined;
  let files: Record<string, unknown> = {};
  try { files = JSON.parse(text)?.files ?? {}; } catch { /* unreadable: kept below */ }
  const names = Object.keys(files).filter(name =>
    name === 'layouts/' + EARLIER.layout + '.json' || new RegExp('^' + EARLIER.tabs + '/(mod\\.json|[a-z][a-z0-9-]*\\.js)$').test(name));
  const changed = names.length !== Object.keys(files).length || !names.length ? [EARLIER.receipt] :
    names.filter(name => { const t = readText(join(home, name)); return t === undefined || sha(t) !== files[name]; });
  if (changed.length) {
    notes.push('kept the layout of an earlier version, it was changed by hand: ' + changed.join(', '));
    return undefined;
  }
  if (activeLayout(home) === EARLIER.layout && !switchLayout(home, STOCK, herdrApp)) {
    return { state: 'manual', message: 'the window could not leave the layout of an earlier version', notes,
      manual: 'Switch Herdr to its main layout (Settings > Look), then run this again.' };
  }
  for (const name of names) rmSync(join(home, name), { force: true });
  unlinkSync(join(home, EARLIER.receipt));
  const folder = join(home, EARLIER.tabs);
  try {
    const rest = readdirSync(folder);
    if (rest.every(name => EDITOR_FILES.includes(name))) { for (const name of rest) unlinkSync(join(folder, name)); rmdirSync(folder); }
  } catch { /* already gone */ }
  notes.push('retired the layout of an earlier version');
  return undefined;
}

/**
 * Places the buttons in the layout the window shows, or confirms they are placed.
 * Never throws for a layout it cannot edit safely: it returns manual with the step instead.
 */
export function placeButtons(home: string, herdrApp = 'herdr-app'): ButtonsResult {
  const notes: string[] = [];
  const stop = retireEarlier(home, herdrApp, notes);
  if (stop) return stop;
  const done = (state: ButtonsState, message: string, extra: { manual?: string } = {}): ButtonsResult => ({ state, message, notes, ...extra });
  let receipt = readReceipt(home);
  let keptCopy = receipt?.keptCopy;
  const active = activeLayout(home);
  if (receipt && !hasButtons(readText(layoutPath(home, receipt.layout)))) {
    // The buttons are gone from where they were placed: the person took the block out, or the layout
    // went. A kept own copy stays recorded on disk whatever this run does next, so a run that stops at
    // a manual step loses nothing and a later uninstall still deletes the copy.
    const base = receipt.copy ? receipt.base : receipt.keptCopy;
    if (base !== undefined && existsSync(layoutPath(home, COPY_LAYOUT))) {
      const orphan: Receipt = { schema: 1, layout: COPY_LAYOUT, copy: true, base, show: 'done' };
      writeReceipt(home, orphan);
      keptCopy = base;
      if (active === STOCK || active === COPY_LAYOUT) {
        // The buttons go back into the own copy.
        const added = addButtons(readText(layoutPath(home, COPY_LAYOUT))!);
        if (!added.ok) return done('manual', added.reason, { manual: manualStep(added.reason + ' in the "' + COPY_TITLE + '" layout') });
        writeAtomic(layoutPath(home, COPY_LAYOUT), added.text);
        receipt = { ...orphan, show: active === STOCK ? 'pending' : 'done' };
        writeReceipt(home, receipt);
        if (active !== STOCK) return done('placed', 'added Operator and Tasks to the "' + COPY_TITLE + '" layout');
      } else receipt = undefined;
    } else {
      rmSync(join(home, RECEIPT), { force: true });
      keptCopy = undefined;
      receipt = undefined;
    }
  }
  if (receipt) {
    if (receipt.show === 'pending' && active === STOCK) {
      if (!switchLayout(home, receipt.layout, herdrApp)) {
        return done('manual', 'the window was not switched to "' + COPY_TITLE + '"', {
          manual: 'Choose the "' + COPY_TITLE + '" layout in Herdr (Settings > Look) to see the buttons, or run this again with Herdr open.' });
      }
      writeReceipt(home, { ...receipt, show: 'done' });
      return done('placed', 'added Operator and Tasks and showed the "' + COPY_TITLE + '" layout');
    }
    if (receipt.show === 'pending') writeReceipt(home, { ...receipt, show: 'done' });
    if (active === receipt.layout) return done('unchanged', 'Operator and Tasks are in ' + named(receipt).replace('showed', 'shows'));
    const back = receipt.copy ? 'choose "' + COPY_TITLE + '" in Settings > Look to see them' : 'switch back to the layout they were added to, or uninstall and install again on the layout you use now';
    return done('unchanged', 'Operator and Tasks are placed in ' + named(receipt) + ', not in the one shown now; ' + back);
  }
  if (active === undefined) return done('manual', 'Herdr\'s shared state is unreadable', { manual: manualStep('Herdr\'s shared state is unreadable') });

  if (active === STOCK) {
    const path = layoutPath(home, COPY_LAYOUT);
    if (keptCopy !== undefined && existsSync(path)) {
      // The own copy, kept while the buttons sat in another layout: they go back into it.
      const added = addButtons(readText(path)!);
      if (!added.ok) return done('manual', added.reason, { manual: manualStep(added.reason + ' in the "' + COPY_TITLE + '" layout') });
      writeAtomic(path, added.text);
      writeReceipt(home, { schema: 1, layout: COPY_LAYOUT, copy: true, base: keptCopy, show: 'pending' });
      return placeButtons(home, herdrApp);
    }
    // Any other file under that name is not this package's.
    if (existsSync(path)) return done('manual', 'a layout named ' + COPY_LAYOUT + ' already exists', { manual: manualStep('a layout named "' + COPY_LAYOUT + '" already exists and is not this package\'s') });
    const stock = readText(layoutPath(home, STOCK));
    if (stock === undefined) return done('manual', 'Herdr\'s main layout is missing', { manual: manualStep('Herdr has not written its main layout yet; open Herdr Desktop once') });
    let root: Node;
    try { root = JSON.parse(stock); } catch { return done('manual', 'Herdr\'s main layout is not valid JSON', { manual: manualStep('Herdr\'s main layout is not valid JSON') }); }
    const version = appVersion(herdrApp);
    const { id, type, title: _title, cloned_from: _from, ...rest } = root;
    const base = format({ id, type, title: COPY_TITLE, cloned_from: { name: STOCK, ...(version ? { version } : {}) }, ...rest });
    const added = addButtons(base);
    if (!added.ok) return done('manual', added.reason, { manual: manualStep(added.reason + ' (this Herdr version is not supported for automatic placement)') });
    writeAtomic(path, added.text);
    writeReceipt(home, { schema: 1, layout: COPY_LAYOUT, copy: true, base: sha(base), show: 'pending' });
    copySettings(home, true);
    if (!switchLayout(home, COPY_LAYOUT, herdrApp)) {
      return done('manual', 'placed in "' + COPY_TITLE + '", the window was not switched to it', {
        manual: 'Choose the "' + COPY_TITLE + '" layout in Herdr (Settings > Look) to see the buttons, or run this again with Herdr open.' });
    }
    writeReceipt(home, { schema: 1, layout: COPY_LAYOUT, copy: true, base: sha(base), show: 'done' });
    return done('placed', 'added Operator and Tasks and showed the "' + COPY_TITLE + '" layout');
  }
  if (SHIPPED.includes(active)) {
    const why = 'the window shows Herdr\'s "' + active + '" layout, which has no tab row for them';
    return done('manual', why, { manual: manualStep(why) });
  }
  const path = layoutPath(home, active);
  const text = readText(path);
  if (text === undefined) return done('manual', 'the layout your window shows has no file', { manual: manualStep('the layout your window shows has no file in layouts/') });
  const kept = keptCopy !== undefined ? { keptCopy } : {};
  if (hasButtons(text)) {
    writeReceipt(home, { schema: 1, layout: active, copy: false, ...kept, show: 'done' });
    return done('unchanged', 'Operator and Tasks are in the layout your window shows');
  }
  const added = addButtons(text);
  if (!added.ok) return done('manual', added.reason, { manual: manualStep(added.reason + ' in the layout your window shows') });
  writeAtomic(path, added.text);
  writeReceipt(home, { schema: 1, layout: active, copy: false, ...kept, show: 'done' });
  return done('placed', 'added Operator and Tasks to the layout your window shows');
}

/**
 * Takes the buttons away. A copy this package made goes too when nothing else was added to it;
 * otherwise only the block leaves, and the copy stays recorded so a later uninstall deletes it once
 * it holds nothing else. Changes nothing when that is not safe.
 */
export function unplaceButtons(home: string, herdrApp = 'herdr-app'): ButtonsResult {
  const notes: string[] = [];
  const stop = retireEarlier(home, herdrApp, notes);
  if (stop) return stop;
  const done = (state: ButtonsState, message: string, extra: { manual?: string } = {}): ButtonsResult => ({ state, message, notes, ...extra });
  const receipt = readReceipt(home);
  if (!receipt) return done('unchanged', 'not placed');
  const said: string[] = [];
  let removedAny = false;
  if (!receipt.copy) {
    const path = layoutPath(home, receipt.layout);
    const text = readText(path);
    // A block already taken out by hand leaves nothing to do here, whatever form the file has now.
    if (holdsOwn(text)) {
      const removed = removeButtons(text!);
      if (!removed.ok) {
        // The record stays, so the run after the hand edit still ends a kept own copy.
        return done('manual', removed.reason, { manual: 'Nothing was removed. Take the "' + NODE_ID + '" block out of the layout your window showed at install by hand, then run this again.' });
      }
      if (removed.found) writeAtomic(path, removed.text);
      if (removed.buttons) { removedAny = true; said.push('removed Operator and Tasks from the layout your window showed'); }
    }
  }
  const base = receipt.copy ? receipt.base : receipt.keptCopy;
  const copyPath = layoutPath(home, COPY_LAYOUT);
  const copyText = receipt.copy || base !== undefined ? readText(copyPath) : undefined;
  if (copyText !== undefined) {
    const removed: { ok: true; text: string; found: boolean; buttons: boolean } | { ok: false; reason: string } =
      holdsOwn(copyText) ? removeButtons(copyText) : { ok: true, text: copyText, found: false, buttons: false };
    if (!removed.ok) {
      return done('manual', removed.reason, { manual: 'Nothing more was removed. Take the "' + NODE_ID + '" block out of the "' + COPY_TITLE + '" layout by hand, then run this again.' });
    }
    if (removed.buttons) removedAny = true;
    if (base !== undefined && sha(removed.text) === base) {
      const shown = activeLayout(home) === COPY_LAYOUT;
      if (shown && !switchLayout(home, STOCK, herdrApp)) {
        if (said.length) writeReceipt(home, { schema: 1, layout: COPY_LAYOUT, copy: true, base, show: 'done' });
        return done('manual', 'the window could not be switched back to main', { manual: 'Switch Herdr to its main layout (Settings > Look), then run this again.' });
      }
      unlinkSync(copyPath);
      unlinkSync(join(home, RECEIPT));
      copySettings(home, false);
      said.push((removed.buttons ? 'removed Operator and Tasks and ' : 'removed ') + 'the "' + COPY_TITLE + '" layout' + (shown ? ', Herdr\'s main layout is shown again' : ''));
      return done('removed', said.join('; '));
    }
    if (removed.found) writeAtomic(copyPath, removed.text);
    if (base !== undefined) {
      // The own copy holds another mod's block: it stays, still recorded as this package's.
      writeReceipt(home, { schema: 1, layout: COPY_LAYOUT, copy: true, base, show: 'done' });
      said.push((removed.buttons ? 'removed Operator and Tasks; ' : '') + 'the "' + COPY_TITLE + '" layout stays because it holds another mod\'s block; uninstall again once that is gone to delete it');
      return done(removedAny ? 'removed' : 'unchanged', said.join('; '));
    }
    if (removed.buttons) said.push('removed Operator and Tasks from the "' + COPY_TITLE + '" layout');
  }
  unlinkSync(join(home, RECEIPT));
  return done(removedAny ? 'removed' : 'unchanged', said.length ? said.join('; ') : 'Operator and Tasks were no longer placed');
}

/** Read-only: where the buttons are placed and whether the window shows them. */
export function buttonsStatus(home: string): { placed: boolean; copy?: boolean; shown?: boolean } {
  const receipt = readReceipt(home);
  if (!receipt || !hasButtons(readText(layoutPath(home, receipt.layout)))) return { placed: false };
  return { placed: true, copy: receipt.copy, shown: activeLayout(home) === receipt.layout };
}
