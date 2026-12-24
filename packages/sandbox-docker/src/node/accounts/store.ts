// ------------------------------------------------------------------------------------------------
//                store.ts - Local account authorization, reconciliation and permanent disconnection
// ------------------------------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { parseSandboxRequest } from '@agen-ai/sandbox';
import { DockerEngine } from '../../engine/client.js';
import { parseDockerConfig } from '../../policy/config.js';
import { verifyDaemon } from '../../policy/preflight.js';
import { configurationDigest, digest } from '../../recovery/identity.js';
import { DockerApi } from '../../resources/api.js';
import { accountFailures, DockerAccountError } from './contracts.js';
import type { DockerAccountState, DockerAccountStore, DockerAccountStoreOptions } from './contracts.js';
import { withJournal } from './journal.js';
import type { Journal } from './journal.js';
import { cleanCheck, interrupted, recoverReservation, runLease } from './lease.js';
import { assertNoAttachments, inspectVolume, removeVolume, verifyAccountImage } from './volume.js';
import type { AccountVolume } from './volume.js';

const scope = z.strictObject({ provider: z.literal('codex'), method: z.literal('chatgptDeviceCode') });
const purposeSchema = z.enum(['login', 'verify', 'work', 'logout']);
const principal = z.string().min(1).max(512).refine((value) => value.trim() === value);
const status = (state: DockerAccountState) => Object.freeze({ state });

function snapshot(journal: Journal) {
  const { state } = journal.current;
  return status(state === 'active' || state === 'creating' || state === 'removing' ? 'needs_reconciliation' : state);
}

async function reconcile(journal: Journal, volume: AccountVolume) {
  const entry = journal.current;
  if (entry.state === 'creating') {
    // An absent name cannot disprove a delayed create. A matched volume is purge-only.
    const fingerprint = await inspectVolume(volume);
    if (!fingerprint) throw new DockerAccountError('needs_reconciliation');
    await journal.save({ state: 'signed_out', fingerprint });
  } else if (entry.state === 'active' && entry.fingerprint) {
    await cleanCheck(journal, volume, entry.fingerprint);
    await recoverReservation(journal, volume, entry.fingerprint);
    await assertNoAttachments(volume, entry.fingerprint);
    await journal.save(interrupted(entry));
  } else if (entry.state === 'removing') {
    // A lost acknowledgement may be settled by observation. Retry deletion only on explicit remove.
    if (await inspectVolume(volume) === undefined) await journal.save({ state: 'removed' });
  }
  return snapshot(journal);
}

async function remove(journal: Journal, volume: AccountVolume) {
  const { state, fingerprint } = journal.current;
  if (state === 'removed') return status('removed');
  if (state === 'creating' || state === 'active') throw new DockerAccountError('needs_reconciliation');
  if (fingerprint) {
    await journal.save({ state: 'removing', fingerprint });
    await removeVolume(volume, fingerprint);
  }
  await journal.save({ state: 'removed' });
  return status('removed');
}

const publicFailure = z.enum(accountFailures);

async function guarded<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) {
    // Engine, filesystem and application errors may include sensitive diagnostics.
    throw new DockerAccountError(error instanceof DockerAccountError ? publicFailure.safeParse(error.code).data ?? 'unavailable' : 'unavailable');
  }
}

export function createDockerAccountStore(options: DockerAccountStoreOptions): DockerAccountStore {
  const { directory, owner, trustBoundary } = options;
  const config = parseDockerConfig(options.backend);
  if (config.datasets.length || config.profile !== 'linux-x64' || process.platform !== 'linux' || !principal.safeParse(owner).success
    || !principal.safeParse(trustBoundary).success || typeof directory !== 'string') throw new DockerAccountError('unavailable');
  const api = new DockerApi(new DockerEngine(config.endpoint.slice(7)), 30_000);
  const authority = digest(['codex', 'chatgptDeviceCode', owner, trustBoundary, config.namespace, configurationDigest(config)]);
  const access = <T>(reference: string, create: boolean, operation: (journal: Journal, volume: AccountVolume) => Promise<T>) =>
    guarded(async () => {
      const engine = await verifyDaemon(api, config);
      return withJournal(directory, digest([engine, authority]), reference, create, (journal) => {
        const { binding } = journal.current;
        return operation(journal, { api, config, engine, binding, name: `agenai-account-${binding.slice(7)}` });
      });
    });
  const store: DockerAccountStore = {
    async create(input) {
      if (!scope.safeParse(input).success) throw new DockerAccountError('unavailable');
      const reference = randomUUID();
      return access(reference, true, async () => reference);
    },
    async inspect(reference) {
      try { return await access(reference, false, async (journal) => snapshot(journal)); }
      catch (error) {
        if (error instanceof DockerAccountError && error.code === 'busy') return status('busy');
        throw error;
      }
    },
    withLease(reference, purpose, request, operation) {
      return guarded(async () => {
        const parsed = parseSandboxRequest(request);
        if (!purposeSchema.safeParse(purpose).success || typeof operation !== 'function'
          || purpose !== 'work' && parsed.policy.files.kind !== 'disabled') {
          throw new DockerAccountError('unavailable');
        }
        return access(reference, false, async (journal, volume) => {
          if (purpose === 'login') await verifyAccountImage(volume);
          return runLease(journal, volume, purpose, parsed, operation);
        });
      });
    },
    reconcile: (reference) => access(reference, false, reconcile),
    remove: (reference) => access(reference, false, remove),
  };
  return Object.freeze(store);
}
