import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OperatorError } from './errors.ts';
import { RUNTIME_VERSION } from './version.ts';

const mods = ['operator-panel', 'task-board'];
const receipt = '.operator-herdr.json';
const lock = '.operator-herdr-stage';
const bundle = fileURLToPath(new URL('../herdr/', import.meta.url));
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
      !mods.every(id => data.files[id + '/mod.json'] && data.files[id + '/main.js']) ||
      !Object.entries(data.files).every(([name, hash]) =>
        /^(operator-panel|task-board)\/(mod\.json|[a-z][a-z0-9-]*\.js)$/.test(name) &&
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
function apply(home: string, stage: string, state: ReturnType<typeof inspect>, wanted: Receipt, remove: boolean): void {
  const undo: (() => void)[] = [];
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
    const failures: unknown[] = [];
    for (const rollback of undo.reverse()) {
      try { rollback(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new OperatorError('HERDR_ROLLBACK', `incomplete rollback, recover backups in ${stage}`, { cause });
    throw cause;
  }
}

export function herdrExtension(action: 'install' | 'update' | 'remove' | 'status'): string {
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
    if (state.installed) return `${label}: installed ${state.installed.version} (${state.current ? 'current' : 'package differs: ' + wanted.version})`;
    return `${label}: ${state.existing.size ? 'unmanaged matching files, run herdr install to adopt' : 'not installed'}`;
  }
  const remove = action === 'remove';
  if (remove && !state.installed) {
    if (state.existing.size) refuse('cannot remove unmanaged mods');
    return `${label}: not installed`;
  }
  if (!remove && state.current) return `${label}: already installed ${wanted.version}`;
  mkdirSync(home, { recursive: true });
  mkdirSync(stage, { mode: 0o700 });
  let keep = false;
  try {
    if (!remove) stageMods(stage, wanted);
    const latest = inspect(home, wanted);
    if (latest.marker !== state.marker) refuse('extension ownership changed, retry');
    apply(home, stage, latest, wanted, remove);
    if (remove) for (const id of mods) {
      try { rmdirSync(join(home, 'mods', id)); } catch { /* Leave directories containing local settings. */ }
    }
  } catch (error) {
    keep = error instanceof OperatorError && error.code === 'HERDR_ROLLBACK';
    throw error;
  } finally {
    if (!keep) rmSync(stage, { recursive: true, force: true });
  }
  return `${label}: ${remove ? 'removed' : 'installed ' + wanted.version}`;
}
