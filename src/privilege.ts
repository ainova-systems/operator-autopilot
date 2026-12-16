import { spawnSync } from 'node:child_process';
import { OperatorError } from './errors.ts';

/** Rights that reach the whole machine: root itself, or sudo without a password. */
export type Privilege = 'root' | 'passwordless-sudo';

export interface PrivilegeProbe {
  /** The effective user id; undefined where the platform has none. */
  uid?: () => number | undefined;
  /** Whether sudo runs a command without asking for a password. */
  sudo?: () => boolean;
}

/**
 * Whether this user can change the whole machine. Cached sudo credentials are ignored (`sudo -k`),
 * so only a rule that never asks for a password counts, and nothing is ever prompted for (`-n`).
 */
export function elevatedPrivilege(probe: PrivilegeProbe = {}): Privilege | undefined {
  const uid = probe.uid ?? (() => process.getuid?.());
  if (uid() === 0) return 'root';
  const sudo = probe.sudo ?? passwordlessSudo;
  return sudo() ? 'passwordless-sudo' : undefined;
}

function passwordlessSudo(): boolean {
  const result = spawnSync('sudo', ['-k', '-n', 'true'], { stdio: 'ignore', timeout: 5_000 });
  return result.error === undefined && result.status === 0;
}

/** The risk of running the runtime with these rights, and the fix. */
export function privilegeWarning(privilege: Privilege): string {
  const who = privilege === 'root' ? 'this runs as root' : 'this user can run sudo without a password';
  return `${who}: the agent CLIs operator starts act on their own with this user's rights, so a run can change the whole machine. Run operator as a dedicated user without sudo`;
}

/**
 * `operator service install` as root writes nothing: the service it installs runs `operator run`,
 * which refuses root, so it would only restart in a loop.
 */
export function refuseRootService(privilege: Privilege | undefined): void {
  if (privilege === 'root') throw new OperatorError('RUNS_AS_ROOT', `${privilegeWarning('root')}; the service runs operator run, which refuses root, so install it as that user instead`);
}

/** `operator run` as root starts nothing unless the person allowed it explicitly. */
export function refuseRoot(privilege: Privilege | undefined, allowRoot: boolean): void {
  if (privilege === 'root' && !allowRoot) throw new OperatorError('RUNS_AS_ROOT', `${privilegeWarning('root')}; --allow-root runs it anyway`);
}
