// The Operator and Tasks buttons in Herdr Desktop, at the right end of the tab row, where Herdr draws
// Files and Changes. Herdr draws that end inside its own tab row mod, so the buttons are lines of this
// package's own, marked, in a copy of that mod made from the person's installed Herdr: on Herdr's
// read-only main layout a personal copy of the layout, named after this package, uses that copy of the
// tab row; on a layout of the person's own the tab row node is pointed at it, or, when that layout
// already uses another copy of the tab row, the lines go into that copy. Operator opens in Herdr's side
// panel, where Files and Changes open, through a panel node of its own; Tasks opens its board over the
// window. The Operator button shows how many questions wait for an answer: a copy of the Operator panel
// in a block that takes no room counts them while the window shows and the panel does not, and sends the count
// to the tab row, whose lines take it. Every change is recorded and undone exactly on uninstall;
// everything else stays byte for byte.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** The personal copy of Herdr's main layout that carries the buttons. */
export const COPY_LAYOUT = 'operator-main';
export const COPY_TITLE = 'Herdr + Operator';
/** This package's copy of Herdr's tab row mod, with the buttons in it. */
export const TABS_MOD = 'operator-sheet-tabs';
/** The side panel node Operator opens in; its id is what the Operator panel looks for. */
const PANEL_ID = 'operator-panel';
const PANEL_MOD = 'operator-panel';
const PANEL_STACK = 'panel-body';
/** The block beside the tab row, taking no room, where a copy of the Operator panel keeps the count current. */
const WAITS_ID = 'operator-waits';
const TAB_ROW_MOD = 'sheet-tabs';
const RECEIPT = '.operator-herdr-layout.json';
const STOCK = 'main';
const SHIPPED = ['main', 'terminals', 'win98'];
/** The line of Herdr's tab row the buttons go right before: its Files button. */
export const ANCHOR = '.when(panelIcons && enabled.includes("files")';
// The tab row opens its hidden-tabs list from its own mod; a copy opens it from itself.
const POPUP = 'mod: "' + TAB_ROW_MOD + '", kind: "popup"';
// What the inserted lines use from the tab row's render method; a row without them is not one this version knows.
const NEEDS = [/\bconst panelButton = /, /\bpanelLabels\b/, /\bconst stop = /, /\bconst t = /, /\bh_flex\b/, /\bsvg\b/, /\brun\b/,
  /\bconst tabRoom = /, /\bconst panelWidths = /, /\bconst iconWidths = /, /\brender\(cx\) \{/, /\bchecking\b/, /\bdiv\b/];
// The room the two buttons take, labelled and as icons, so they show only when the active tab keeps
// the room Herdr keeps for it; on a narrow row they hide before Files and Changes do. The count after
// the label takes BADGE more and goes first; as icons a dot on the icon's corner stands for it.
const OWN_LABELS = 161, OWN_ICONS = 64, BADGE = 26;
/** The first of the lines this package inserts; it marks them for a reader of the file. */
export const MARK = '// Operator and Tasks: added by operator herdr install, removed by operator herdr uninstall.';
// The layout of an earlier version of this package, retired on install, update and removal.
const EARLIER = { receipt: '.herdr-extensions-layout.json', layout: 'herdr-extensions', tabs: 'mods/herdr-extensions-tabs' };
// The buttons block an earlier version of this package docked at the start of the tab row, and its row.
const LEFT = { node: 'operator-buttons', mod: 'operator-buttons', row: 'operator-tab-row' };
const EDITOR_FILES = ['gpui-kit.d.ts', 'jsconfig.json'];
const NAME = /^(?!\.+$)[A-Za-z0-9_.-]+$/;

type Node = { id?: unknown; type?: unknown; size?: unknown; content?: { mod?: unknown; [key: string]: unknown }; children?: Node[]; [key: string]: unknown };
/**
 * What this package changed, so uninstall undoes exactly that.
 * copy: layouts/operator-main.json is this package's; base: its hash before any of the edits below, so it
 *   goes once it is back to that. tabs: mods/operator-sheet-tabs is this package's; stock: the hash of
 *   Herdr's tab row it was copied from; fixed: the hash of the copy without the lines; lines: the lines;
 *   files: the hashes of the other files copied. pointers: tab row nodes pointed from Herdr's tab row to
 *   the copy. panels: layouts the Operator panel node was added to. waits: layouts the count block was added to. lines: lines inserted into a copy of
 *   the tab row that is not this package's. head: the line that goes at the start of that tab row (an
 *   earlier version had none). layout: where the buttons were placed.
 */
type Tabs = { stock: string; fixed: string; lines: string; head?: string; files: Record<string, string> };
type Receipt = {
  schema: 2; copy?: { base: string }; tabs?: Tabs; pointers: { layout: string; node: string }[]; panels: string[];
  lines?: { mod: string; text: string; head?: string }; waits?: string[]; layout?: string; show?: 'pending' | 'done';
};
type EarlierReceipt = { schema: 1; layout: string; copy: boolean; base?: string; keptCopy?: string };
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


/** The line this package puts at the start of the tab row: what takes the count of waiting questions. */
export function ownHead(eol = '\n'): string {
  return [MARK, 'import { nextCommand as operatorNextCommand } from "herdr";'].map(line => line + eol).join('');
}

/** The lines this package inserts, indented as the line they go before and with its line ending. */
export function ownLines(indent: string, eol = '\n'): string {
  const room = 'panelIcons && tabRoom >= 110 + (panelLabels ? panelWidths + ' + OWN_LABELS + ' : iconWidths + ' + OWN_ICONS + ')';
  // The count arrives as the command "waits-<n>" from the Operator panel copies; one wait per row.
  const take = '.map(el => { if (!this.operatorWaits && !checking()) { this.operatorWaits = { count: 0 }; cx.spawn(async task => { for (;;) { ' +
    'const m = /^waits-(\\d{1,4})$/.exec(await operatorNextCommand()); if (m && Number(m[1]) !== this.operatorWaits.count) { ' +
    'this.operatorWaits.count = Number(m[1]); task.notify(); } } }); } return el; })';
  const badge = 'el => el.child(h_flex().h(16).min_w(16).px(5).flex_none().items_center().justify_center().rounded(8)' +
    '.bg(t.accent).text_color(t.accent_foreground).text_size(10.5).font_medium().child(String(waits)))';
  const operator = '.when(' + room + ', el => el.child(((waits, roomy) => panelButton("' + PANEL_ID + '", ' +
    'panelLabels || !waits ? "Operator" : "Operator: " + waits + (waits === 1 ? " question waits" : " questions wait"), "mods/workspace-chrome/server.svg")' +
    '.when(waits > 0 && panelLabels && roomy, ' + badge + ')' +
    '.when(waits > 0 && !panelLabels, el => el.relative().child(div().absolute().top(5).right(5).size(6).rounded(3).bg(t.accent))))' +
    '(this.operatorWaits?.count ?? 0, tabRoom >= 110 + panelWidths + ' + (OWN_LABELS + BADGE) + ')))';
  return [
    MARK,
    take,
    operator,
    '.when(' + room + ', el => el.child(h_flex().id("operator-tasks").h(28).px(9).gap(6).flex_none().items_center().rounded(7)' +
      '.accessibility_label("Tasks").when(!panelLabels, el => el.tooltip("Tasks")).text_size(12.5).text_color(t.muted)' +
      '.hover(s => s.bg(t.hover)).on_mouse_down("left", stop).on_click(() => run("mod.open", { name: "task-board" }))' +
      '.child(svg("mods/workspace-chrome/circle-check.svg").size(14)).when(panelLabels, el => el.child("Tasks"))))',
  ].map(line => indent + line + eol).join('');
}

/** Inserts the lines right before the tab row's Files button line, when that line is there exactly once, and the head at its start. */
export function insertLines(text: string): { ok: true; text: string; lines: string; head: string } | { ok: false; reason: string } {
  const at = text.indexOf(ANCHOR);
  if (at < 0 || text.indexOf(ANCHOR, at + 1) >= 0) return { ok: false, reason: 'the tab row does not have Herdr\'s Files button line exactly once' };
  if (!NEEDS.every(need => need.test(text))) return { ok: false, reason: 'the tab row is not one this version knows how to add buttons to' };
  const start = text.lastIndexOf('\n', at) + 1;
  const indent = /^[ \t]*/.exec(text.slice(start))![0];
  if (start + indent.length !== at) return { ok: false, reason: 'Herdr\'s Files button line does not start its own line in the tab row' };
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = ownLines(indent, eol), head = ownHead(eol);
  return { ok: true, text: head + text.slice(0, start) + lines + text.slice(start), lines, head };
}

/** Whether the text holds the lines and, when there is one, the head. */
const holds = (text: string, lines: string, head?: string) => text.includes(lines) && (head === undefined || text.includes(head));

/** The text without exactly those lines and that head, each there exactly once; undefined otherwise. */
export function takeLines(text: string, lines: string, head?: string): string | undefined {
  const rest = removeLines(text, lines);
  return rest === undefined || head === undefined ? rest : removeLines(rest, head);
}

/**
 * The text without whichever of the lines and the head are still there exactly once, as after a person
 * took one of them out by hand; undefined when a marked line is still there, changed since it went in.
 */
function withoutOwn(text: string, lines: string, head?: string): string | undefined {
  let out = text;
  for (const part of head === undefined ? [lines] : [lines, head]) out = removeLines(out, part) ?? out;
  return out.includes(MARK) ? undefined : out;
}

/**
 * Brings the lines of an earlier version up to this one in place: the same lines' successor goes where
 * they stand, the head at the start, every other line stays. Undefined when they are not there exactly once.
 */
function upgradeLines(text: string, lines: string, head?: string): { text: string; lines: string; head: string } | undefined {
  const eol = lines.endsWith('\r\n') ? '\r\n' : '\n';
  const next = ownLines(/^[ \t]*/.exec(lines)![0], eol), nextHead = ownHead(eol);
  if (next === lines && head === nextHead) return { text, lines, head };
  const at = text.indexOf(lines);
  if (at < 0 || text.indexOf(lines, at + 1) >= 0) return undefined;
  let out = text.slice(0, at) + next + text.slice(at + lines.length);
  if (head !== undefined && head !== nextHead) { const rest = removeLines(out, head); if (rest === undefined) return undefined; out = rest; }
  if (head !== nextHead) out = nextHead + out;
  return { text: out, lines: next, head: nextHead };
}

/** The text without exactly those lines, when they are there exactly once. */
export function removeLines(text: string, lines: string): string | undefined {
  const at = text.indexOf(lines);
  if (at < 0 || text.indexOf(lines, at + 1) >= 0) return undefined;
  return text.slice(0, at) + text.slice(at + lines.length);
}

const isPanel = (node: Node) => node.id === PANEL_ID && node.content?.mod === PANEL_MOD;
const isWaits = (node: Node) => node.id === WAITS_ID && node.content?.mod === PANEL_MOD;
const panelNode = (row: string): Node => ({ id: PANEL_ID, type: 'block', content: { mod: PANEL_MOD, props: { badgeTarget: row } } });
const waitsNode = (row: string): Node => ({ id: WAITS_ID, type: 'block', size: { px: 0 }, content: { mod: PANEL_MOD, props: { background: true, badgeTarget: row } } });

/**
 * Adds the Operator panel node to the layout's side panel and the counting block right after the tab
 * row, both sending the count to that row, and turns its one Herdr tab row to this package's copy. With
 * rowMod, the tab row must already use that mod instead. A panel node already there is given the row
 * only when own says it is this package's; a person's own node stays as it is. panel and waits: whether
 * that node was added; changed: whether anything in the file changed.
 */
export function editLayout(text: string, rowMod?: string, own = false):
  { ok: true; text: string; pointer?: string; panel: boolean; waits: boolean; changed: boolean } | { ok: false; reason: string } {
  const parsed = parse(text);
  if ('reason' in parsed) return { ok: false, reason: parsed.reason };
  const rows: Node[] = [], stacks: Node[] = [];
  let panel: Node | undefined, waits: Node | undefined;
  walk(parsed.root, node => {
    if (node.id === WAITS_ID) waits = node;
    const mod = node.content?.mod;
    if (node.type === 'block' && (rowMod ? mod === rowMod : mod === TAB_ROW_MOD || mod === TABS_MOD)) rows.push(node);
    if (node.id === PANEL_STACK && node.type === 'stack' && Array.isArray(node.children)) stacks.push(node);
    if (node.id === PANEL_ID) panel = node;
  });
  if (rows.length !== 1) return { ok: false, reason: 'the layout does not have exactly one Herdr tab row' };
  if (panel && !isPanel(panel)) return { ok: false, reason: 'the layout already has a node named ' + PANEL_ID };
  if (waits && !isWaits(waits)) return { ok: false, reason: 'the layout already has a node named ' + WAITS_ID };
  if (!panel && stacks.length !== 1) return { ok: false, reason: 'the layout has no side panel for Operator to open in' };
  const row = rows[0]!;
  let pointer: string | undefined;
  if (!rowMod && row.content!.mod === TAB_ROW_MOD) {
    if (typeof row.id !== 'string' || !NAME.test(row.id)) return { ok: false, reason: 'the layout\'s tab row has no id to record' };
    row.content = { ...row.content, mod: TABS_MOD };
    pointer = row.id;
  }
  const target = rowMod ?? TABS_MOD;
  let changed = !!pointer, addedPanel = false, addedWaits = false;
  if (!panel) { stacks[0]!.children!.push(panelNode(target)); changed = addedPanel = true; }
  else if (own && JSON.stringify(panel.content) !== JSON.stringify(panelNode(target).content)) { panel.content = panelNode(target).content!; changed = true; }
  if (!waits) {
    walk(parsed.root, (node, parent, index) => { if (node === row && parent) parent.children!.splice(index + 1, 0, waitsNode(target)); });
    if (!has(format(parsed.root), isWaits)) return { ok: false, reason: 'the layout\'s tab row has no place beside it for the question count' };
    changed = addedWaits = true;
  } else if (JSON.stringify(waits) !== JSON.stringify(waitsNode(target))) { Object.assign(waits, waitsNode(target)); changed = true; }
  return { ok: true, text: format(parsed.root), ...(pointer ? { pointer } : {}), panel: addedPanel, waits: addedWaits, changed };
}

/** Takes the nodes test picks out of a layout; undefined when the file is not in Herdr's form. */
function dropNodes(text: string, test: (node: Node) => boolean): string | undefined {
  const parsed = parse(text);
  if ('reason' in parsed) return undefined;
  walk(parsed.root, node => { if (Array.isArray(node.children)) node.children = node.children.filter(child => !test(child)); });
  return format(parsed.root);
}

/** Points a tab row node back from this package's copy to Herdr's own tab row. */
function unpoint(text: string, id?: string): string | undefined {
  const parsed = parse(text);
  if ('reason' in parsed) return undefined;
  walk(parsed.root, node => { if ((id === undefined || node.id === id) && node.content?.mod === TABS_MOD) node.content = { ...node.content, mod: TAB_ROW_MOD }; });
  return format(parsed.root);
}

const has = (text: string | undefined, test: (node: Node) => boolean): boolean => {
  if (text === undefined) return false;
  try { let found = false; walk(JSON.parse(text), node => { if (test(node)) found = true; }); return found; } catch { return false; }
};

/** Takes the buttons block of an earlier version out of the start of the tab row and gives the row back. */
function removeLeftBlock(text: string): string | undefined {
  const parsed = parse(text);
  if ('reason' in parsed) return undefined;
  const visit = (node: Node): void => {
    if (!Array.isArray(node.children)) return;
    node.children = node.children.flatMap(child => {
      if (child.id === LEFT.node) return [];
      const kids = Array.isArray(child.children) ? child.children : [];
      if (child.id === LEFT.row) {
        const rest = kids.filter(k => k.id !== LEFT.node);
        // Anything else put into that row stays, in the row; the row goes when only the tab row is left.
        if (rest.length !== 1) return rest.length === kids.length ? [child] : [{ ...child, children: rest }];
        const inner: Node = { ...rest[0]! };
        if (child.size === undefined) delete inner.size; else inner.size = child.size;
        return [inner];
      }
      return [child];
    });
    node.children.forEach(visit);
  };
  visit(parsed.root);
  return format(parsed.root);
}
const holdsLeft = (text: string | undefined) => has(text, node => node.id === LEFT.row || (node.id === LEFT.node && node.content?.mod === LEFT.mod));

const layoutPath = (home: string, name: string) => join(home, 'layouts', name + '.json');
const tabsPath = (home: string, name = 'main.js') => join(home, 'mods', TABS_MOD, name);
/** Only this package's own copy is named; any other layout's name is the person's. */
const named = (layout: string) => layout === COPY_LAYOUT ? 'the "' + COPY_TITLE + '" layout' : 'the layout your window showed';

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


function readAny(home: string): Receipt | EarlierReceipt | undefined {
  const text = readText(join(home, RECEIPT));
  if (text === undefined) return undefined;
  let data: Receipt | EarlierReceipt | undefined;
  try { data = JSON.parse(text); } catch { data = undefined; }
  const invalid = () => new Error('invalid buttons receipt at ' + join(home, RECEIPT));
  if (data?.schema === 1) {
    if (typeof data.layout !== 'string' || !NAME.test(data.layout) || typeof data.copy !== 'boolean') throw invalid();
    return data;
  }
  if (data?.schema !== 2 || !Array.isArray(data.pointers) || !Array.isArray(data.panels) ||
      !data.panels.every(name => typeof name === 'string' && NAME.test(name)) ||
      !data.pointers.every(p => typeof p?.layout === 'string' && NAME.test(p.layout) && typeof p.node === 'string' && NAME.test(p.node)) ||
      (data.layout !== undefined && (typeof data.layout !== 'string' || !NAME.test(data.layout))) ||
      (data.waits !== undefined && (!Array.isArray(data.waits) || !data.waits.every(name => typeof name === 'string' && NAME.test(name)))) ||
      (data.lines !== undefined && (typeof data.lines.mod !== 'string' || !NAME.test(data.lines.mod) || typeof data.lines.text !== 'string' ||
        (data.lines.head !== undefined && typeof data.lines.head !== 'string'))) ||
      (data.tabs !== undefined && (typeof data.tabs.lines !== 'string' || typeof data.tabs.fixed !== 'string' || typeof data.tabs.files !== 'object' ||
        (data.tabs.head !== undefined && typeof data.tabs.head !== 'string') ||
        !Object.keys(data.tabs.files).every(name => NAME.test(name))))) {
    throw invalid();
  }
  return data;
}
function readReceipt(home: string): Receipt | undefined {
  const data = readAny(home);
  return data?.schema === 2 ? data : undefined;
}
function writeReceipt(home: string, receipt: Receipt): void {
  const empty = !receipt.copy && !receipt.tabs && !receipt.pointers.length && !receipt.panels.length && !receipt.waits?.length && !receipt.lines && receipt.layout === undefined;
  if (empty) rmSync(join(home, RECEIPT), { force: true });
  else writeAtomic(join(home, RECEIPT), JSON.stringify(receipt, null, 2) + '\n');
}
const fresh = (): Receipt => ({ schema: 2, pointers: [], panels: [] });

function manualStep(why: string): string {
  return 'The Operator and Tasks buttons were not placed: ' + why + '. Nothing in the layout was changed. ' +
    'The command palette entries "Operator status" and "Operator tasks" still work. To get the buttons, switch Herdr to its ' +
    'main layout (Settings > Look) and run this install or update again.';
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
  if (names.includes('layouts/' + EARLIER.layout + '.json')) dropState(home, EARLIER.layout);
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
 * Moves the buttons of an earlier version of this package out of the start of the tab row. Its own
 * copy of main stays this package's, recorded, so the buttons can go into it again or it can go.
 */
function retireLeft(home: string, notes: string[]): ButtonsResult | undefined {
  const earlier = readAny(home);
  if (earlier?.schema !== 1) return undefined;
  const base = earlier.copy ? earlier.base : earlier.keptCopy;
  const paths = [...new Set([...(earlier.copy ? [] : [layoutPath(home, earlier.layout)]), ...(earlier.copy || base !== undefined ? [layoutPath(home, COPY_LAYOUT)] : [])])];
  const writes = new Map<string, string>();
  for (const path of paths) {
    const text = readText(path);
    if (!holdsLeft(text)) continue;
    const next = removeLeftBlock(text!);
    if (next === undefined) {
      return { state: 'manual', message: 'the buttons of an earlier version could not be taken out', notes,
        manual: 'The layout file is not in the form Herdr writes. Take the "' + LEFT.node + '" block out of ' + named(path === layoutPath(home, COPY_LAYOUT) ? COPY_LAYOUT : earlier.layout) +
          ' by hand (and its "' + LEFT.row + '" row, keeping the tab row), then run this again.' };
    }
    writes.set(path, next);
  }
  for (const [path, text] of writes) writeAtomic(path, text);
  writeReceipt(home, { ...fresh(), ...(base !== undefined && existsSync(layoutPath(home, COPY_LAYOUT)) ? { copy: { base } } : {}) });
  if (writes.size) notes.push('took the buttons of an earlier version out of the start of the tab row');
  return undefined;
}

/** Retires every earlier placement of this package; a manual result means nothing more may happen now. */
export function retirePlacements(home: string, herdrApp = 'herdr-app'): { stop?: ButtonsResult; notes: string[] } {
  const notes: string[] = [];
  const stop = retireEarlier(home, herdrApp, notes) ?? retireLeft(home, notes);
  return stop ? { stop, notes } : { notes };
}

/** Herdr keeps the panel state of each layout in layouts/.state; a layout this package deleted takes its own with it. */
function dropState(home: string, layout: string): void {
  rmSync(join(home, 'layouts', '.state', layout + '.json'), { force: true });
}

/** Whether a layout this package did not point at its tab row copy uses that copy, such as a clone of its layout. */
function otherUsers(home: string, receipt: Receipt): boolean {
  let names: string[] = [];
  try { names = readdirSync(join(home, 'layouts')).filter(name => name.endsWith('.json')); } catch { return false; }
  return names.some(file => {
    const layout = file.slice(0, -5);
    if (layout === COPY_LAYOUT && receipt.copy) return false;
    let text: string | undefined;
    try { text = readText(join(home, 'layouts', file)); } catch { return false; }
    return has(text, node => node.content?.mod === TABS_MOD && !receipt.pointers.some(p => p.layout === layout && p.node === node.id));
  });
}

/** Whether Herdr's installed tab row is not the one this package's copy was made from. */
function staleTabs(home: string, tabs: Tabs | undefined): boolean {
  if (!tabs || !existsSync(tabsPath(home))) return false;
  const installed = readText(join(home, 'mods', TAB_ROW_MOD, 'main.js'));
  return installed !== undefined && sha(installed) !== tabs.stock;
}

/** This package's copy of Herdr's tab row, made from the installed one with the popup pointed at the copy. */
function copyTabs(home: string): { ok: true; tabs: Tabs; files: Map<string, string> } | { ok: false; reason: string } {
  const source = join(home, 'mods', TAB_ROW_MOD);
  const stock = readText(join(source, 'main.js'));
  if (stock === undefined) return { ok: false, reason: 'Herdr has not written its tab row yet; open Herdr Desktop once' };
  const fixed = stock.split(POPUP).join('mod: "' + TABS_MOD + '", kind: "popup"');
  const inserted = insertLines(fixed);
  if (!inserted.ok) return inserted;
  const files = new Map<string, string>([['main.js', inserted.text]]);
  for (const name of readdirSync(source)) {
    if (name === 'main.js' || !(name.endsWith('.js') || name === 'mod.json')) continue;
    files.set(name, readText(join(source, name)) ?? '');
  }
  const hashes = Object.fromEntries([...files].filter(([name]) => name !== 'main.js').map(([name, text]) => [name, sha(text)]));
  return { ok: true, tabs: { stock: sha(stock), fixed: sha(fixed), lines: inserted.lines, head: inserted.head, files: hashes }, files };
}

/**
 * Brings this package's tab row copy up to Herdr's installed tab row when it holds nothing but this
 * package's lines; a copy that holds other lines is left as it is and the notes say so.
 */
function refreshTabs(home: string, receipt: Receipt, notes: string[]): void {
  refreshFiles(home, receipt, notes);
  writeReceipt(home, receipt);
}
function refreshFiles(home: string, receipt: Receipt, notes: string[]): void {
  const tabs = receipt.tabs;
  if (!tabs || !staleTabs(home, tabs)) return;
  const current = readText(tabsPath(home))!;
  const without = withoutOwn(current, tabs.lines, tabs.head);
  const others = Object.entries(tabs.files).every(([name, hash]) => { const t = readText(tabsPath(home, name)); return t !== undefined && sha(t) === hash; });
  if (without === undefined || sha(without) !== tabs.fixed || !others) {
    notes.push('the Operator tab row copy holds changes that are not this package\'s, so it was not brought up to the installed Herdr; it stays as it is');
    return;
  }
  const made = copyTabs(home);
  if (!made.ok) { notes.push('the Operator tab row copy was not brought up to the installed Herdr: ' + made.reason); return; }
  const withLines = holds(current, tabs.lines, tabs.head);
  for (const name of Object.keys(tabs.files)) if (!made.files.has(name)) rmSync(tabsPath(home, name), { force: true });
  for (const [name, text] of made.files) writeAtomic(tabsPath(home, name), name === 'main.js' && !withLines ? takeLines(text, made.tabs.lines, made.tabs.head)! : text);
  receipt.tabs = made.tabs;
  notes.push('brought the Operator tab row copy up to the installed Herdr');
}

/** Where the buttons are now: the lines in the tab row the layout uses, and the panel node in the layout. */
function placedIn(home: string, receipt: Receipt): boolean {
  const layout = receipt.layout;
  if (layout === undefined) return false;
  const text = readText(layoutPath(home, layout));
  const mod = receipt.lines ? receipt.lines.mod : TABS_MOD;
  const code = readText(join(home, 'mods', mod, 'main.js'));
  const lines = receipt.lines ? receipt.lines.text : receipt.tabs?.lines;
  const head = receipt.lines ? receipt.lines.head : receipt.tabs?.head;
  return lines !== undefined && code !== undefined && holds(code, lines, head) &&
    has(text, node => node.type === 'block' && node.content?.mod === mod) && has(text, isPanel);
}

/** Records the nodes an edit added to a layout, so uninstall takes out those and no other. */
function record(receipt: Receipt, layout: string, edited: { panel: boolean; waits: boolean }): void {
  if (edited.panel && !receipt.panels.includes(layout)) receipt.panels.push(layout);
  if (edited.waits && !(receipt.waits ??= []).includes(layout)) receipt.waits.push(layout);
}

/**
 * Brings a placement of an earlier version up to this one in place: its lines in the tab row, the
 * panel node's target and the counting block. A step it cannot take safely leaves that part as it was
 * and says so; the buttons then work as before.
 */
function upgradePlacement(home: string, receipt: Receipt, notes: string[]): void {
  if (receipt.layout === undefined || !placedIn(home, receipt)) return;
  const own = !receipt.lines;
  const mod = own ? TABS_MOD : receipt.lines!.mod;
  const codePath = join(home, 'mods', mod, 'main.js');
  const code = readText(codePath)!;
  const lines = own ? receipt.tabs!.lines : receipt.lines!.text, head = own ? receipt.tabs!.head : receipt.lines!.head;
  const next = upgradeLines(code, lines, head);
  const path = layoutPath(home, receipt.layout), text = readText(path);
  const edited = text === undefined ? undefined : editLayout(text, own ? undefined : mod, receipt.layout === COPY_LAYOUT || receipt.panels.includes(receipt.layout));
  if (!next || !edited?.ok || edited.pointer) {
    notes.push('the buttons of an earlier version stay as they were, without the question count: their lines or layout were changed by hand');
    return;
  }
  if (next.text === code && !edited.changed) return;
  if (own) receipt.tabs = { ...receipt.tabs!, lines: next.lines, head: next.head };
  else receipt.lines = { ...receipt.lines!, text: next.lines, head: next.head };
  record(receipt, receipt.layout, edited);
  writeReceipt(home, receipt);
  if (next.text !== code) writeAtomic(codePath, next.text);
  if (edited.changed) writeAtomic(path, edited.text);
  notes.push('added the question count to the Operator button');
}

export function buttonsStatus(home: string): { placed: boolean; copy?: boolean; shown?: boolean; stale?: boolean; earlier?: boolean } {
  const data = readAny(home);
  if (data?.schema === 1) return { placed: false, earlier: true };
  if (!data || !placedIn(home, data)) return { placed: false, ...(staleTabs(home, data?.tabs) ? { stale: true } : {}) };
  return { placed: true, copy: data.layout === COPY_LAYOUT, shown: activeLayout(home) === data.layout, stale: staleTabs(home, data.tabs) };
}

/**
 * Takes back what this package changed in layouts and mods. With all, its tab row copy and layout copy
 * go too when nothing else is in them; without, only the edits for one placement are undone.
 */
function undo(home: string, receipt: Receipt, herdrApp: string, all: boolean, notes: string[]):
  { ok: true; receipt: Receipt; removed: boolean; copyGone: boolean; shown: boolean; kept: boolean } | { ok: false; result: ButtonsResult } {
  const writes = new Map<string, string>();
  const textOf = (path: string) => writes.has(path) ? writes.get(path) : readText(path);
  const manual = (where: string, what: string): { ok: false; result: ButtonsResult } => ({ ok: false, result: { state: 'manual',
    message: 'the layout file is not in the form Herdr writes', notes,
    manual: 'Nothing was removed. Take ' + what + ' out of ' + named(where) + ' by hand, then run this again.' } });
  let removed = false;
  // In this package's own copy of main, its panel node and its tab row are its own whatever the record says.
  const own = (list: string[] | undefined) => new Set([...(list ?? []), ...(receipt.copy && all ? [COPY_LAYOUT] : [])]);
  for (const [layouts, test, id] of [[own(receipt.panels), isPanel, PANEL_ID], [own(receipt.waits), isWaits, WAITS_ID]] as const) {
    for (const layout of layouts) {
      const path = layoutPath(home, layout), text = textOf(path);
      if (!has(text, test)) continue;
      const next = dropNodes(text!, test);
      if (next === undefined) return manual(layout, 'the "' + id + '" node');
      writes.set(path, next);
      removed = true;
    }
  }
  if (receipt.lines) {
    const path = join(home, 'mods', receipt.lines.mod, 'main.js'), text = textOf(path);
    const next = text === undefined ? undefined : withoutOwn(text, receipt.lines.text, receipt.lines.head);
    if (next !== undefined) { if (next !== text) { writes.set(path, next); removed = true; } }
    else if (text !== undefined && text.includes(MARK)) {
      // The lines were changed since they went in: they stay recorded until they are taken out by hand.
      return { ok: false, result: { state: 'manual', message: 'the Operator and Tasks lines in the tab row were changed since they were added', notes,
        manual: 'Nothing was removed. Take the lines from "' + MARK + '" up to Herdr\'s Files button line out of the tab row the layout your window showed uses, by hand, then run this again.' } };
    }
  }
  const tabs = receipt.tabs;
  let tabsGone = !tabs || !all ? !tabs : false, tabsKept = false;
  const tabsFiles: string[] = [];
  if (tabs && all) {
    const current = readText(tabsPath(home));
    if (current === undefined) tabsGone = true;
    else {
      const without = withoutOwn(current, tabs.lines, tabs.head);
      if (without !== undefined && without !== current) removed = true;
      const others = Object.entries(tabs.files).every(([name, hash]) => { const t = readText(tabsPath(home, name)); return t === undefined || sha(t) === hash; });
      const users = otherUsers(home, receipt);
      if (users) notes.push('the Operator tab row copy stays because a layout this package did not change uses it');
      if (without !== undefined && sha(without) === tabs.fixed && others && !users) { tabsGone = true; tabsFiles.push('main.js', ...Object.keys(tabs.files)); }
      else { tabsKept = true; if (without !== undefined && without !== current) writes.set(tabsPath(home), without); }
    }
  }
  const pointers = receipt.pointers.filter(p => !(all ? tabsGone : p.layout !== COPY_LAYOUT));
  for (const p of receipt.pointers) {
    if (pointers.includes(p)) continue;
    const path = layoutPath(home, p.layout), text = textOf(path);
    if (!has(text, node => node.id === p.node && node.content?.mod === TABS_MOD)) continue;
    const next = unpoint(text!, p.node);
    if (next === undefined) return manual(p.layout, 'the tab row\'s mod "' + TABS_MOD + '" (set it back to "' + TAB_ROW_MOD + '")');
    writes.set(path, next);
  }
  if (receipt.copy && all && tabsGone) {
    const path = layoutPath(home, COPY_LAYOUT), text = textOf(path);
    if (has(text, node => node.content?.mod === TABS_MOD)) {
      const next = unpoint(text!);
      if (next === undefined) return manual(COPY_LAYOUT, 'the tab row\'s mod "' + TABS_MOD + '" (set it back to "' + TAB_ROW_MOD + '")');
      writes.set(path, next);
    }
  }
  let copyGone = false, copyKept = false;
  const copyPath = layoutPath(home, COPY_LAYOUT);
  if (receipt.copy && all) {
    const text = textOf(copyPath);
    if (text === undefined) copyGone = true;
    else if (sha(text) === receipt.copy.base) copyGone = true;
    else copyKept = true;
  }
  const shown = copyGone && existsSync(copyPath) && activeLayout(home) === COPY_LAYOUT;
  if (shown && !switchLayout(home, STOCK, herdrApp)) {
    return { ok: false, result: { state: 'manual', message: 'the window could not be switched back to main', notes,
      manual: 'Switch Herdr to its main layout (Settings > Look), then run this again.' } };
  }
  for (const [path, text] of writes) writeAtomic(path, text);
  if (tabsGone && tabs) {
    for (const name of tabsFiles) rmSync(tabsPath(home, name), { force: true });
    const folder = join(home, 'mods', TABS_MOD);
    try {
      const rest = readdirSync(folder);
      if (rest.every(name => EDITOR_FILES.includes(name))) { for (const name of rest) unlinkSync(join(folder, name)); rmdirSync(folder); }
    } catch { /* already gone */ }
  }
  if (copyGone && existsSync(copyPath)) { unlinkSync(copyPath); dropState(home, COPY_LAYOUT); copySettings(home, false); removed = true; }
  const next: Receipt = {
    ...fresh(),
    ...(receipt.copy && (!all || copyKept) ? { copy: receipt.copy } : {}),
    ...(tabs && (!all || tabsKept) ? { tabs } : {}),
    pointers: all && !tabsGone ? receipt.pointers : pointers,
  };
  return { ok: true, receipt: next, removed, copyGone: copyGone && receipt.copy !== undefined, shown, kept: copyKept || tabsKept };
}

/**
 * Places the buttons for the layout the window shows. On Herdr's main layout, or this package's copy
 * of it, they go into that copy; on a layout of the person's own, into its tab row as described above.
 * Anything it cannot do safely changes nothing and returns the manual step.
 */
export function placeButtons(home: string, herdrApp = 'herdr-app'): ButtonsResult {
  const { stop, notes } = retirePlacements(home, herdrApp);
  if (stop) return stop;
  const done = (state: ButtonsState, message: string, extra: { manual?: string } = {}): ButtonsResult => ({ state, message, notes, ...extra });
  let receipt = readReceipt(home) ?? fresh();
  refreshTabs(home, receipt, notes);
  upgradePlacement(home, receipt, notes);
  const active = activeLayout(home);
  if (receipt.layout !== undefined && placedIn(home, receipt)) {
    writeReceipt(home, receipt);
    if (receipt.layout === COPY_LAYOUT && receipt.show === 'pending' && active === STOCK) {
      if (!switchLayout(home, COPY_LAYOUT, herdrApp)) return done('manual', 'placed in "' + COPY_TITLE + '", the window was not switched to it', {
        manual: 'Choose the "' + COPY_TITLE + '" layout in Herdr (Settings > Look) to see the buttons, or run this again with Herdr open.' });
      writeReceipt(home, { ...receipt, show: 'done' });
      return done('placed', 'showed the "' + COPY_TITLE + '" layout with Operator and Tasks');
    }
    if (receipt.layout === active) return done('unchanged', 'Operator and Tasks are in the tab row of ' + named(receipt.layout).replace('showed', 'shows'));
    return done('unchanged', 'Operator and Tasks are in the tab row of the layout they were added to, not the one the window shows now; switch back to the layout they were added to (Settings > Look) to see them');
  }
  if (receipt.layout !== undefined) {
    // Part of a placement is gone, taken out by hand: the rest is taken back before placing again.
    const back = undo(home, receipt, herdrApp, false, notes);
    if (!back.ok) return back.result;
    receipt = back.receipt;
    writeReceipt(home, receipt);
  }
  if (active === undefined) return done('manual', 'Herdr\'s shared state is unreadable', { manual: manualStep('Herdr\'s shared state is unreadable') });
  const writes = new Map<string, string>();
  const ensureTabs = (): string | undefined => {
    const current = readText(tabsPath(home));
    if (receipt.tabs && current !== undefined) {
      if (holds(current, receipt.tabs.lines, receipt.tabs.head)) return undefined;
      // What is left of the lines after a person took part of them out goes before they go in again.
      const rest = withoutOwn(current, receipt.tabs.lines, receipt.tabs.head);
      if (rest === undefined) return 'the Operator and Tasks lines in the Operator tab row copy were changed by hand';
      const inserted = insertLines(rest);
      if (!inserted.ok) return inserted.reason + ' in the Operator tab row copy';
      writes.set(tabsPath(home), inserted.text);
      receipt.tabs = { ...receipt.tabs, lines: inserted.lines, head: inserted.head };
      return undefined;
    }
    if (existsSync(join(home, 'mods', TABS_MOD))) return 'a mod named "' + TABS_MOD + '" already exists and is not this package\'s';
    const made = copyTabs(home);
    if (!made.ok) return made.reason;
    for (const [name, text] of made.files) writes.set(tabsPath(home, name), text);
    receipt.tabs = made.tabs;
    return undefined;
  };
  if (active === STOCK || active === COPY_LAYOUT) {
    const path = layoutPath(home, COPY_LAYOUT);
    if (!receipt.copy && existsSync(path)) {
      return done('manual', 'a layout named ' + COPY_LAYOUT + ' already exists', { manual: manualStep('a layout named "' + COPY_LAYOUT + '" already exists and is not this package\'s') });
    }
    let text = receipt.copy ? readText(path) : undefined;
    let made = false;
    if (text === undefined) {
      const stock = readText(layoutPath(home, STOCK));
      if (stock === undefined) return done('manual', 'Herdr\'s main layout is missing', { manual: manualStep('Herdr has not written its main layout yet; open Herdr Desktop once') });
      let root: Node;
      try { root = JSON.parse(stock); } catch { return done('manual', 'Herdr\'s main layout is not valid JSON', { manual: manualStep('Herdr\'s main layout is not valid JSON') }); }
      const version = appVersion(herdrApp);
      const { id, type, title: _title, cloned_from: _from, ...rest } = root;
      text = format({ id, type, title: COPY_TITLE, cloned_from: { name: STOCK, ...(version ? { version } : {}) }, ...rest });
      receipt.copy = { base: sha(text) };
      made = true;
    }
    const edited = editLayout(text, undefined, true);
    if (!edited.ok) return done('manual', edited.reason, { manual: manualStep(edited.reason + (made ? ' (this Herdr version is not supported for automatic placement)' : ' in the "' + COPY_TITLE + '" layout')) });
    const why = ensureTabs();
    if (why) return done('manual', why, { manual: manualStep(why) });
    if (edited.pointer && !receipt.pointers.some(p => p.layout === COPY_LAYOUT && p.node === edited.pointer)) receipt.pointers.push({ layout: COPY_LAYOUT, node: edited.pointer });
    record(receipt, COPY_LAYOUT, edited);
    receipt.layout = COPY_LAYOUT;
    receipt.show = active === STOCK ? 'pending' : 'done';
    // The record goes first: an interrupted run leaves files the next run knows as this package's.
    writeReceipt(home, receipt);
    for (const [file, body] of writes) writeAtomic(file, body);
    writeAtomic(path, edited.text);
    if (made) copySettings(home, true);
    if (active === COPY_LAYOUT) return done('placed', 'added Operator and Tasks to the tab row of the "' + COPY_TITLE + '" layout');
    if (!switchLayout(home, COPY_LAYOUT, herdrApp)) {
      return done('manual', 'placed in "' + COPY_TITLE + '", the window was not switched to it', {
        manual: 'Choose the "' + COPY_TITLE + '" layout in Herdr (Settings > Look) to see the buttons, or run this again with Herdr open.' });
    }
    writeReceipt(home, { ...receipt, show: 'done' });
    return done('placed', 'added Operator and Tasks to the tab row and showed the "' + COPY_TITLE + '" layout');
  }
  if (SHIPPED.includes(active)) {
    const why = 'the window shows Herdr\'s "' + active + '" layout, which has no tab row for them';
    return done('manual', why, { manual: manualStep(why) });
  }
  const path = layoutPath(home, active);
  const text = readText(path);
  if (text === undefined) return done('manual', 'the layout your window shows has no file', { manual: manualStep('the layout your window shows has no file in layouts/') });
  const ownPanel = receipt.panels.includes(active);
  let edited = editLayout(text, undefined, ownPanel);
  let foreign: { mod: string; text: string; head: string } | undefined;
  if (!edited.ok && edited.reason.includes('exactly one Herdr tab row')) {
    // No Herdr tab row: a copy of it another mod made may stand in its place.
    const mods = new Set<string>();
    if (!('reason' in parse(text))) walk(JSON.parse(text), node => {
      const mod = node.content?.mod;
      if (node.type !== 'block' || typeof mod !== 'string' || !NAME.test(mod) || mod === TABS_MOD || mod === TAB_ROW_MOD) return;
      const code = readText(join(home, 'mods', mod, 'main.js'));
      if (code !== undefined && code.split(ANCHOR).length === 2) mods.add(mod);
    });
    if (mods.size === 1) {
      const mod = [...mods][0]!;
      const code = readText(join(home, 'mods', mod, 'main.js'))!;
      const inserted = insertLines(code);
      if (!inserted.ok) return done('manual', inserted.reason, { manual: manualStep(inserted.reason + ' in the tab row the layout your window shows uses') });
      edited = editLayout(text, mod, ownPanel);
      if (edited.ok) { foreign = { mod, text: inserted.lines, head: inserted.head }; writes.set(join(home, 'mods', mod, 'main.js'), inserted.text); }
    }
  }
  if (!edited.ok) return done('manual', edited.reason, { manual: manualStep(edited.reason + ' in the layout your window shows') });
  if (!foreign) { const why = ensureTabs(); if (why) return done('manual', why, { manual: manualStep(why) }); }
  if (edited.pointer) receipt.pointers.push({ layout: active, node: edited.pointer });
  record(receipt, active, edited);
  if (foreign) receipt.lines = foreign;
  receipt.layout = active;
  receipt.show = 'done';
  writeReceipt(home, receipt);
  for (const [file, body] of writes) writeAtomic(file, body);
  writeAtomic(path, edited.text);
  return done('placed', 'added Operator and Tasks to the tab row of the layout your window shows');
}

/**
 * Takes the buttons away: the lines, the panel node and the tab row pointer this package added, then
 * its tab row copy and layout copy when nothing else is in them. A copy that holds more stays,
 * recorded, still working, and goes on a later uninstall once that is gone.
 */
export function unplaceButtons(home: string, herdrApp = 'herdr-app'): ButtonsResult {
  const { stop, notes } = retirePlacements(home, herdrApp);
  if (stop) return stop;
  const receipt = readReceipt(home);
  const moved = notes.some(note => note.includes('earlier version out'));
  if (!receipt) return { state: moved ? 'removed' : 'unchanged', message: moved ? 'removed Operator and Tasks' : 'not placed', notes };
  const placed = receipt.layout !== undefined && placedIn(home, receipt);
  const back = undo(home, receipt, herdrApp, true, notes);
  if (!back.ok) return back.result;
  writeReceipt(home, back.receipt);
  const said: string[] = [];
  if (back.copyGone) said.push((placed ? 'removed Operator and Tasks and ' : 'removed ') + 'the "' + COPY_TITLE + '" layout' + (back.shown ? ', Herdr\'s main layout is shown again' : ''));
  else if (placed) said.push('removed Operator and Tasks from ' + named(receipt.layout!));
  if (back.kept) said.push('the "' + COPY_TITLE + '" layout or the Operator tab row copy stays because it holds or serves something that is not this package\'s; uninstall again once that is gone to delete it');
  if (!said.length) said.push(back.removed || moved ? 'removed what was left of Operator and Tasks' : 'Operator and Tasks were no longer placed');
  return { state: back.removed || placed || back.copyGone || moved ? 'removed' : 'unchanged', message: said.join('; '), notes };
}
