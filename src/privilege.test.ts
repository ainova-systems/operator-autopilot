import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { elevatedPrivilege, privilegeWarning, refuseRoot, refuseRootService } from './privilege.ts';

test('root and passwordless sudo are elevated rights, an ordinary user is not', () => {
  let asked = false;
  assert.equal(elevatedPrivilege({ uid: () => 0, sudo: () => { asked = true; return false; } }), 'root');
  assert.equal(asked, false, 'root needs no sudo probe');
  assert.equal(elevatedPrivilege({ uid: () => 1000, sudo: () => true }), 'passwordless-sudo');
  assert.equal(elevatedPrivilege({ uid: () => 1000, sudo: () => false }), undefined);
  assert.equal(elevatedPrivilege({ uid: () => undefined, sudo: () => false }), undefined, 'a platform without user ids');
});

test('the warning names the risk and the fix', () => {
  assert.match(privilegeWarning('root'), /runs as root: .*can change the whole machine\. Run operator as a dedicated user without sudo/);
  assert.match(privilegeWarning('passwordless-sudo'), /sudo without a password: .*dedicated user without sudo/);
});

test('the daemon refuses root unless allowed, and never refuses an ordinary or sudo user', () => {
  assert.throws(() => refuseRoot('root', false), (error: Error & { code?: string }) => error.code === 'RUNS_AS_ROOT' && /--allow-root runs it anyway/.test(error.message));
  refuseRoot('root', true);
  refuseRoot('passwordless-sudo', false);
  refuseRoot(undefined, false);
});

test('the service is never installed as root, where its daemon would refuse to start and restart in a loop', () => {
  assert.throws(() => refuseRootService('root'), (error: Error & { code?: string }) => error.code === 'RUNS_AS_ROOT' && /the service runs operator run, which refuses root/.test(error.message));
  refuseRootService('passwordless-sudo');
  refuseRootService(undefined);
});
