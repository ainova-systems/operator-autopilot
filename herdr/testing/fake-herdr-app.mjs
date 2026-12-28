// Test support: a stand-in for herdr-app, written in JavaScript, that runs on every platform.
// fakeHerdrApp(dir, script) writes the script to dir/herdr-app.mjs and returns the program to start:
// on POSIX a shell wrapper that runs it with node; on Windows, which starts only .exe files without a
// shell, a link to the node binary named herdr-app.exe that this module, preloaded through
// NODE_OPTIONS, turns into the script. The script reads its arguments from process.argv.slice(2).
// On Windows node answers --version itself, so a stand-in's version line is not used there.
import { copyFileSync, linkSync, rmSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const windows = process.platform === 'win32';

// The preload: inside a herdr-app.exe made by fakeHerdrApp, run the script beside it and exit. Node has
// already resolved the first argument to a path, which is the command word.
if (windows && /^herdr-app\.exe$/i.test(basename(process.execPath))) {
  const script = join(dirname(process.execPath), 'herdr-app.mjs');
  process.argv = [process.execPath, script, ...(process.argv[1] ? [basename(process.argv[1])] : []), ...process.argv.slice(2)];
  await import(pathToFileURL(script).href);
  process.exit(process.exitCode ?? 0);
}

/** NODE_OPTIONS a child needs so a herdr-app.exe it starts runs its script; empty off Windows. */
export const fakeNodeOptions = windows ? '--import=' + pathToFileURL(fileURLToPath(import.meta.url)).href : '';

/** The PATH entry of an environment with dir first, under the name the platform spells it (Path on Windows). */
export function pathFirst(dir) {
  const key = Object.keys(process.env).find(name => name.toUpperCase() === 'PATH') ?? 'PATH';
  return { [key]: dir + delimiter + (process.env[key] ?? '') };
}

/**
 * Removes a directory a stand-in ran from. On Windows the herdr-app.exe in it can stay held for seconds
 * after it exits (a scan of a fresh executable), so a removal that still fails there leaves the directory
 * in the temp folder instead of failing a test whose checks all passed.
 */
export function removeFakeDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (error) {
    if (!windows || !['EPERM', 'EBUSY'].includes(error?.code)) throw error;
  }
}

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

export function fakeHerdrApp(dir, script) {
  const source = join(dir, 'herdr-app.mjs');
  writeFileSync(source, script);
  if (!windows) {
    const program = join(dir, 'herdr-app');
    writeFileSync(program, '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(source) + ' "$@"\n', { mode: 0o755 });
    return program;
  }
  const program = join(dir, 'herdr-app.exe');
  try { linkSync(process.execPath, program); } catch { copyFileSync(process.execPath, program); }
  const options = process.env.NODE_OPTIONS ?? '';
  if (!options.includes(fakeNodeOptions)) process.env.NODE_OPTIONS = (options + ' ' + fakeNodeOptions).trim();
  return program;
}
