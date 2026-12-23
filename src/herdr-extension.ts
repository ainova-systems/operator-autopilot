import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OperatorError } from './errors.ts';
import { RUNTIME_VERSION } from './version.ts';
import { buttonsStatus, COPY_TITLE, placeButtons, retirePlacements, TABS_MOD, unplaceButtons, type ButtonsResult } from './herdr-buttons.ts';

const mods = ['operator-panel', 'task-board'];
// A mod an earlier version installed and this one no longer ships: its recorded files go on update and
// uninstall, and its folder with them once nothing else is in it.
const retiredMods = ['operator-buttons'];
// Every release recorded at least these two; their receipts stay readable.
const recordedMods = ['operator-panel', 'task-board'];
// Files Herdr Desktop writes into a mod folder for editors; they are not part of a mod.
const EDITOR_FILES = ['gpui-kit.d.ts', 'jsconfig.json'];
const receipt = '.operator-herdr.json';
const lock = '.operator-herdr-stage';
const bundle = fileURLToPath(new URL('../herdr/mods/', import.meta.url));
const assets = [
  'operator-panel/context.js', 'operator-panel/main.js', 'operator-panel/navigation.js',
  'operator-panel/reports.js', 'operator-panel/sync.js', 'operator-panel/view.js', 'operator-panel/mod.json',
  'task-board/board.js', 'task-board/main.js', 'task-board/tasks.js', 'task-board/mod.json',
];

type Receipt = { schema: 1; version: string; files: Record<string, string> };

function refuse(reason: string): never {
  throw new OperatorError('HERDR_EXTENSION', reason);
}

function directory(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) refuse(`expected a directory, refusing links or files at ${path}`);
  return !!stat;
}

function digest(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) refuse(`expected a regular file at ${path}`);
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function readReceipt(path: string): Receipt {
  let data: Receipt;
  try { data = JSON.parse(readFileSync(path, 'utf8')); }
  catch { return refuse(`invalid extension receipt at ${path}`); }
  // Old releases may own retired modules. Never take arbitrary paths from the receipt.
  if (data?.schema !== 1 || typeof data.version !== 'string' || !data.files ||
      !recordedMods.every(id => data.files[id + '/mod.json'] && data.files[id + '/main.js']) ||
      !Object.entries(data.files).every(([name, hash]) =>
        /^(operator-buttons|operator-panel|task-board)\/(mod\.json|[a-z][a-z0-9-]*\.js)$/.test(name) &&
        typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))) {
    refuse(`invalid extension receipt at ${path}`);
  }
  return data;
}

function inspect(home: string, wanted: Receipt) {
  const path = join(home, receipt);
  const marker = digest(path);
  const installed = marker ? readReceipt(path) : undefined;
  const root = join(home, 'mods');
  directory(root);
  for (const id of mods) {
    const folder = join(root, id);
    if (!directory(folder) || installed) continue;
    const foreign = readdirSync(folder).find(name => name.endsWith('.js') && !assets.includes(id + '/' + name));
    if (foreign) refuse(`unowned file: ${id}/${foreign}`);
  }
  const owned = installed?.files ?? {};
  const existing = new Set<string>();
  for (const file of new Set([...Object.keys(owned), ...assets])) {
    const actual = digest(join(root, file));
    if (actual) existing.add(file);
    if (owned[file] && actual !== owned[file]) refuse(`modified or missing extension file: ${file}`);
    if (!owned[file] && actual && (installed || actual !== wanted.files[file])) refuse(`unowned file: ${file}`);
  }
  // An existing mod must match in full before install can adopt it. Other settings stay unowned.
  if (!installed) for (const id of mods) {
    const files = assets.filter(file => file.startsWith(id + '/'));
    if (files.some(file => existing.has(file)) && !files.every(file => existing.has(file))) {
      refuse(`incomplete unowned mod: ${id}`);
    }
  }
  const current = installed?.version === wanted.version && Object.keys(owned).length === assets.length &&
    assets.every(file => owned[file] === wanted.files[file]);
  return { installed, existing, current, marker };
}

function stageMods(stage: string, wanted: Receipt): void {
  for (const id of mods) mkdirSync(join(stage, 'mods', id), { recursive: true });
  for (const file of assets) copyFileSync(join(bundle, file), join(stage, 'mods', file));
  for (const id of mods) {
    try {
      execFileSync('herdr-app', ['check', 'mods/' + id], {
        cwd: stage, env: { ...process.env, HERDR_APP_HOME: stage }, timeout: 30_000, stdio: 'pipe',
      });
    } catch (cause) {
      throw new OperatorError('HERDR_CHECK', `herdr-app check failed for ${id}. Check Herdr Desktop on PATH.`, { cause });
    }
  }
  // Desktop also writes editor helpers here. Only publish the original runtime assets.
  for (const file of assets) {
    if (digest(join(stage, 'mods', file)) !== wanted.files[file]) refuse(`staged file changed: ${file}`);
  }
  writeFileSync(join(stage, receipt), JSON.stringify(wanted, null, 2) + '\n');
}

/** Keep backups on the same filesystem and publish without replacing a late collision. */
function apply(home: string, stage: string, state: ReturnType<typeof inspect>, wanted: Receipt, remove: boolean): (cause: unknown) => void {
  const undo: (() => void)[] = [];
  const rollback = (cause: unknown) => {
    const failures: unknown[] = [];
    for (const step of undo.reverse()) {
      try { step(); } catch (error) { failures.push(error); }
    }
    if (failures.length) {
      const why = cause instanceof Error ? cause.message : String(cause);
      throw new OperatorError('HERDR_ROLLBACK', `incomplete rollback after: ${why}; recover backups in ${stage}`, { cause });
    }
  };
  function replace(name: string, previous: string | undefined, next: string | undefined) {
    if (previous === next) return;
    const dest = join(home, name);
    if (previous) {
      const backup = join(stage, 'backup', name);
      mkdirSync(dirname(backup), { recursive: true });
      renameSync(dest, backup);
      undo.push(() => linkSync(backup, dest));
      if (digest(backup) !== previous) refuse(`file changed during installation: ${name}`);
    }
    if (next) {
      linkSync(join(stage, name), dest);
      undo.push(() => {
        if (digest(dest) !== next) refuse(`file changed during rollback: ${name}`);
        unlinkSync(dest);
      });
    }
  }
  try {
    for (const id of mods) {
      const dir = join(home, 'mods', id);
      if (!directory(dir)) {
        mkdirSync(dir, { recursive: true });
        undo.push(() => rmdirSync(dir));
      }
    }
    for (const file of new Set([...state.existing, ...assets])) {
      const previous = state.existing.has(file) ? state.installed?.files[file] ?? wanted.files[file] : undefined;
      replace('mods/' + file, previous, remove ? undefined : wanted.files[file]);
    }
    replace(receipt, state.marker, remove ? undefined : digest(join(stage, receipt)));
  } catch (cause) {
    rollback(cause);
    throw cause;
  }
  // The caller undoes the whole change when the layout step after it fails, naming that failure.
  return cause => rollback(cause);
}

// What uninstall leaves on purpose: none of it is this package's.
const KEPT = 'Kept: your Herdr settings in settings.json (only the entry for the "Herdr + Operator" layout goes with that layout), shared.json (only the shown layout changes when main is shown again), and every layout and mod not installed by this package.';

/**
 * Deletes a folder of this package's mods that holds nothing but the editor files Herdr writes into
 * a mod folder; Herdr can write them again just after a mod went, so uninstall sweeps before and after.
 * The data folder Herdr makes for a loaded mod goes with its mod when it is empty; one that holds
 * anything stays.
 */
function sweepEditorFolders(home: string, ids: string[]): void {
  for (const id of ids) {
    const folder = join(home, 'mods', id);
    try {
      const rest = readdirSync(folder);
      if (!rest.every(name => EDITOR_FILES.includes(name))) continue;
      for (const name of rest) rmSync(join(folder, name), { force: true });
      rmdirSync(folder);
    } catch { /* gone, or not ours to empty */ }
    if (existsSync(folder)) continue;
    try { rmdirSync(join(home, 'data', id)); } catch { /* gone, or not empty */ }
  }
}

function describeLayout(result: ButtonsResult): string {
  const lines = [`Buttons: ${result.message}`, ...result.notes.map(note => `Layout: ${note}`)];
  if (result.manual) lines.push(result.manual);
  return lines.join('\n');
}

function layoutLine(home: string): string {
  let s: ReturnType<typeof buttonsStatus>;
  try { s = buttonsStatus(home); } catch (error) { return `Buttons: ${error instanceof Error ? error.message : String(error)}`; }
  const stale = s.stale ? '\nButtons: the Operator tab row copy is older than the tab row of the installed Herdr; run herdr update' : '';
  if (s.earlier) return 'Buttons: at the start of the tab row, where an earlier version put them; herdr update moves them to its right end';
  if (!s.placed) return 'Buttons: not placed (install or update places them)' + stale;
  const where = s.copy ? `the "${COPY_TITLE}" layout` : 'a layout of yours';
  return `Buttons: Operator and Tasks at the right end of the tab row in ${where}, ${s.shown ? 'shown' : 'not the layout the window shows now'}${stale}`;
}

/**
 * Installs, updates, removes or reports the Operator + Tasks mods and the buttons that open them.
 * Install and update place the buttons in the tab row of the layout the window shows, also on a repeat
 * run, which repairs a palette-only install. A layout step that fails undoes the mod change with it.
 */
export async function herdrExtension(action: 'install' | 'update' | 'uninstall' | 'status'): Promise<string> {
  const override = process.env.HERDR_APP_HOME;
  if (override !== undefined && !override.trim()) refuse('HERDR_APP_HOME must not be empty');
  const home = resolve(override ?? join(homedir(), '.config', 'herdr-app'));
  directory(home);
  const stage = join(home, lock);
  const wanted: Receipt = { schema: 1, version: RUNTIME_VERSION, files: Object.fromEntries(
    assets.map(file => [file, digest(join(bundle, file)) ?? refuse(`missing bundled file: ${file}`)])) };
  const label = `Operator + Tasks at ${home}`;
  if (directory(stage)) refuse(`extension operation in progress or interrupted, inspect ${stage}`);
  const state = inspect(home, wanted);
  if (action === 'status') {
    if (state.installed) return `${label}: installed ${state.installed.version} (${state.current ? 'current' : 'package differs: ' + wanted.version})\n${layoutLine(home)}`;
    return `${label}: ${state.existing.size ? 'unmanaged matching files, run herdr install to adopt' : 'not installed'}`;
  }
  const remove = action === 'uninstall';
  if (remove) sweepEditorFolders(home, [...mods, ...retiredMods, TABS_MOD]);
  if (remove && !state.installed) {
    if (state.existing.size) refuse('cannot remove unmanaged mods');
    // Buttons or a layout an interrupted run left behind still go; nothing else is touched.
    const leftover = unplaceButtons(home);
    if (leftover.state === 'manual') throw new OperatorError('HERDR_LAYOUT', `${leftover.message}. ${leftover.manual ?? ''}`.trim());
    const note = leftover.message !== 'not placed' || leftover.notes.length ? `\n${describeLayout(leftover)}` : '';
    return `${label}: not installed, nothing to uninstall${note}`;
  }
  // Removal takes the buttons away first, so the window never shows a layout naming missing mods.
  // With no managed layout there are no buttons to take away, whatever layout the window shows.
  const before: ButtonsResult | undefined = remove ? unplaceButtons(home) : undefined;
  if (before?.state === 'manual') {
    throw new OperatorError('HERDR_LAYOUT', `the mods were not removed: ${before.message}. ${before.manual ?? ''}`.trim());
  }
  if (!remove && state.current) {
    return `${label}: already installed ${wanted.version}\n${describeLayout(placeButtons(home))}`;
  }
  let earlier: { notes: string[]; stop?: ButtonsResult } = { notes: [] };
  mkdirSync(home, { recursive: true });
  mkdirSync(stage, { mode: 0o700 });
  let keep = false;
  let layout: ButtonsResult;
  try {
    if (!remove) stageMods(stage, wanted);
    const latest = inspect(home, wanted);
    if (latest.marker !== state.marker) refuse('extension ownership changed, retry');
    // An earlier placement goes after every check and before the mods change, so the window never shows
    // one naming a missing mod and a failed check leaves it as it was. A mod change that fails after it
    // leaves that earlier version's buttons out until the next update places the new ones.
    if (!remove) earlier = retirePlacements(home);
    if (earlier.stop) throw new OperatorError('HERDR_LAYOUT', `nothing was changed: ${earlier.stop.message}. ${earlier.stop.manual ?? ''}`.trim());
    const undo = apply(home, stage, latest, wanted, remove);
    try {
      layout = remove ? before! : placeButtons(home);
      layout = { ...layout, notes: [...earlier.notes, ...layout.notes] };
    } catch (error) {
      undo(error);
      throw error;
    }
    if (remove) for (const id of mods) {
      try { rmdirSync(join(home, 'mods', id)); } catch { /* Leave directories containing local settings. */ }
    }
    sweepEditorFolders(home, remove ? [...mods, ...retiredMods, TABS_MOD] : retiredMods);
  } catch (error) {
    keep = error instanceof OperatorError && error.code === 'HERDR_ROLLBACK';
    // A removal that failed restored the mods: bring their buttons back as well.
    if (remove && !keep) { try { placeButtons(home); } catch { /* the buttons come back on the next install */ } }
    throw error;
  } finally {
    if (!keep) rmSync(stage, { recursive: true, force: true });
  }
  return `${label}: ${remove ? 'uninstalled' : 'installed ' + wanted.version}\n${describeLayout(layout)}${remove ? '\n' + KEPT : ''}`;
}
