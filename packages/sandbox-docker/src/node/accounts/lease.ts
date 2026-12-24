// ------------------------------------------------------------------------------------------------
//                lease.ts - One disposable reservation under the durable account lock
// ------------------------------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import type { Sandbox, SandboxRequest } from '@agen-ai/sandbox';
import { createConfiguredBackend } from '../../backend.js';
import type { DockerResourceOwner } from '../../resources/owner.js';
import { digest } from '../../recovery/identity.js';
import { DockerAccountError } from './contracts.js';
import type { DockerAccountLease, DockerAccountPurpose } from './contracts.js';
import type { Entry, Journal } from './journal.js';
import type { AccountVolume } from './volume.js';
import { assertNoAttachments, cleanupVolumeCheck, createVolume, runVolumeCheck, verifyVolume } from './volume.js';

type Check = NonNullable<Entry['check']>;

function backend(volume: AccountVolume, fingerprint: string, leaseId: string | undefined, observe?: (owner: DockerResourceOwner) => void) {
  if (!leaseId || volume.config.profile !== 'linux-x64') throw new DockerAccountError('unavailable');
  const { name, binding } = volume;
  const account = Object.freeze({ name, binding: digest({ binding, fingerprint, leaseId }), verify: () => verifyVolume(volume, fingerprint) });
  return createConfiguredBackend({ ...volume.config, account }, volume.api, observe);
}

export async function cleanCheck(journal: Journal, volume: AccountVolume, fingerprint: string): Promise<void> {
  const check = journal.current.check;
  if (!check) return;
  await cleanupVolumeCheck(volume, fingerprint, check.operation, check.mode, check.container,
    (container) => journal.save({ ...journal.current, check: { ...check, container } }));
  await journal.save({ ...journal.current, check: undefined });
}

async function checkLayout(journal: Journal, volume: AccountVolume, fingerprint: string, mode: Check['mode']) {
  const operation = randomUUID();
  try {
    await runVolumeCheck(volume, fingerprint, operation, mode,
      (container) => journal.save({ ...journal.current, check: { operation, mode, container } }),
      () => journal.save({ ...journal.current, check: { operation, mode } }));
  } catch (error) {
    await cleanCheck(journal, volume, fingerprint);
    throw error;
  }
  await journal.save({ ...journal.current, check: undefined });
}

export async function recoverReservation(journal: Journal, volume: AccountVolume, fingerprint: string): Promise<void> {
  const record = journal.cleanupRecord;
  if (!record) return;
  const driver = backend(volume, fingerprint, journal.current.leaseId);
  const result = await driver.reconcile(record);
  if (result.kind === 'conflict') throw new DockerAccountError('needs_reconciliation');
  if (result.kind !== 'absent') {
    // An unresolved create does not revoke cleanup authority over verified resources.
    await journal.saveRecovery(result.owner.recoveryRecord);
    try {
      await result.owner.destroy();
    } catch {
      throw new DockerAccountError('needs_reconciliation');
    }
    if ((await driver.reconcile(result.owner.recoveryRecord)).kind !== 'absent') throw new DockerAccountError('needs_reconciliation');
  }
  await journal.saveRecovery(undefined);
}

function identityCheck(previous: string | undefined, binding: string) {
  let identity: string | undefined;
  let failed = false;
  let open = true;
  return {
    verifyIdentity(value: string) {
      if (!open || failed || identity || typeof value !== 'string' || !value.trim() || value.length > 1024) {
        failed = true;
        throw new DockerAccountError('identity_mismatch');
      }
      identity = digest([binding, value]);
      if (previous !== undefined && identity !== previous) {
        failed = true;
        throw new DockerAccountError('identity_mismatch');
      }
    },
    close() { open = false; },
    result() {
      if (failed || !identity) throw new DockerAccountError('identity_mismatch');
      return identity;
    },
  };
}

async function withReservation<T>(journal: Journal, volume: AccountVolume, fingerprint: string,
  request: SandboxRequest, operation: (sandbox: Sandbox) => Promise<T>) {
  await assertNoAttachments(volume, fingerprint);
  let owner: DockerResourceOwner | undefined;
  const driver = backend(volume, fingerprint, journal.current.leaseId, (created) => { owner = created; });
  const reservation = driver.reserve(request, {
    kind: 'persisted',
    persist: (recovery) => journal.saveRecovery(recovery, owner?.undispatchedCreates(recovery)),
  });
  try {
    return await operation(await reservation.start());
  } finally {
    try {
      await reservation.destroy();
    } catch {
      // A generic observation deadline may expire before the actual driver cleanup has stopped writing.
      await owner?.destroy();
      throw new DockerAccountError('needs_reconciliation');
    }
    // Only this original owner can prove a persisted create intent was never dispatched.
    // A successful destroy joins entered creates and checks actual removal by identity.
    await assertNoAttachments(volume, fingerprint);
    await journal.saveRecovery(undefined);
  }
}

function admit(state: Entry['state'], purpose: DockerAccountPurpose) {
  if (state === 'active' || state === 'creating' || state === 'removing') throw new DockerAccountError('needs_reconciliation');
  if (state === 'pending' && purpose === 'login') return;
  if (state === 'needs_verification') {
    if (purpose === 'verify') return;
    throw new DockerAccountError('needs_verification');
  }
  if (state === 'ready' && purpose !== 'login') return;
  throw new DockerAccountError('sign_in_required');
}

export function interrupted(entry: Readonly<Entry>) {
  const { fingerprint, purpose, identity } = entry;
  return purpose === 'logout' || !identity ? { state: 'signed_out' as const, fingerprint }
    : { state: 'needs_verification' as const, fingerprint, identity };
}

export async function runLease<T>(journal: Journal, volume: AccountVolume, purpose: DockerAccountPurpose,
  request: SandboxRequest, operation: (lease: DockerAccountLease) => Promise<T>) {
  const { identity, state } = journal.current;
  admit(state, purpose);
  let fingerprint = journal.current.fingerprint;
  if (purpose === 'login') {
    fingerprint = await createVolume(volume, () => journal.save({ state: 'creating' }));
  }
  if (!fingerprint) throw new DockerAccountError('unavailable');
  await journal.save({ state: 'active', leaseId: randomUUID(), purpose, identity, fingerprint });
  const check = identityCheck(identity, volume.binding);
  try {
    if (purpose === 'login') await checkLayout(journal, volume, fingerprint, 'initialize');
    await checkLayout(journal, volume, fingerprint, purpose === 'login' ? 'empty' : 'ready');
    const value = await withReservation(journal, volume, fingerprint, request, async (sandbox) => {
      try {
        return await operation(Object.freeze({ sandbox, verifyIdentity: check.verifyIdentity }));
      } finally {
        check.close();
      }
    });
    const verified = check.result();
    if (purpose === 'logout') {
      await journal.save({ state: 'signed_out', fingerprint });
    } else {
      await checkLayout(journal, volume, fingerprint, 'ready');
      await journal.save({ state: 'ready', fingerprint, identity: verified });
    }
    return value;
  } catch (error) {
    if (journal.current.recovery || journal.current.check) throw new DockerAccountError('needs_reconciliation');
    await journal.save(interrupted(journal.current));
    throw error;
  }
}
