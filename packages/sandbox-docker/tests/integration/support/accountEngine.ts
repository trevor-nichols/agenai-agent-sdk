// ------------------------------------------------------------------------------------------------
//                accountEngine.ts - Independent Engine checks for disposable and retained resources
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { inspect } from 'node:util';
import { parseSandboxRecoveryRecord } from '@agen-ai/sandbox';
import type { SandboxRecoveryRecord } from '@agen-ai/sandbox';
import { createDockerAccountStore, DockerAccountError } from '@agen-ai/sandbox-docker/node';
import { z } from 'zod/v4';
import { collectBytes, engineGet, inspectAbsent, openSuite, resourceId } from './common.js';
import { identity } from './accountGuest.js';

const container = z.object({
  Id: z.string(), State: z.object({ Running: z.boolean() }),
  Mounts: z.array(z.object({ Type: z.literal('volume'), Name: z.string(), Destination: z.string(), RW: z.boolean() })),
  HostConfig: z.object({ Mounts: z.array(z.object({ Type: z.literal('volume'), Source: z.string(), Target: z.string(),
    VolumeOptions: z.object({ NoCopy: z.literal(true) }), ReadOnly: z.boolean().default(false) })) }),
});

function sanitized(value: string) {
  for (const sentinel of [identity, 'fixture-marker-', 'unexpected-state', 'callback-private']) {
    assert(!value.includes(sentinel), 'Account state escaped the guest or callback.');
  }
}

export function denied(operation: Promise<unknown>, code: DockerAccountError['code']) {
  return assert.rejects(operation, (error: unknown) => {
    sanitized(inspect(error, { showHidden: true, depth: null }));
    assert(error instanceof DockerAccountError);
    assert.equal(error.code, code);
    return true;
  });
}

export async function accountSuite(t: TestContext, name: string) {
  const suite = await openSuite(name);
  const { endpoint, profile, namespace, imageDigest, user, spillDirectory } = suite;
  const directory = path.join(suite.directory, 'journal');
  await mkdir(directory, { mode: 0o700 });
  const options = { directory, owner: 'fixture-owner', trustBoundary: 'fixture-boundary',
    backend: { endpoint, profile, namespace, imageDigest, user, spillDirectory } };
  const store = createDockerAccountStore(options);
  const volumes = new Map<string, string>();
  const references = new Set<string>();

  async function create() {
    const reference = await store.create({ provider: 'codex', method: 'chatgptDeviceCode' });
    references.add(reference);
    assert.deepEqual(await store.inspect(reference), { state: 'pending' });
    return reference;
  }

  async function checkJournal() {
    const entries = await readdir(directory, { recursive: true, withFileTypes: true });
    assert(entries.some((entry) => entry.isFile()));
    for (const entry of entries) {
      if (entry.isDirectory()) continue;
      assert(entry.isFile());
      sanitized(entry.name);
      sanitized((await collectBytes(createReadStream(path.join(entry.parentPath, entry.name)), 1024 * 1024)).toString('utf8'));
    }
  }

  async function checkAttachments(volume: string, expected: string[]) {
    const filters = encodeURIComponent(JSON.stringify({ volume: [volume] }));
    const { status, body } = await engineGet(endpoint, `/containers/json?all=true&filters=${filters}`);
    assert.equal(status, 200);
    const attached = z.array(z.object({ Id: z.string() })).parse(body);
    assert.deepEqual(attached.map(({ Id }) => Id), expected);
  }

  async function attached(reference: string, record: SandboxRecoveryRecord) {
    const parsed = parseSandboxRecoveryRecord(record);
    assert.equal(parsed.format, 'agenai.sandbox-recovery.v3');
    assert.deepEqual(parsed.resources.map(({ role }) => role), ['compute', 'storage', 'export']);
    sanitized(JSON.stringify(parsed));
    const storage = resourceId(parsed, 'storage');
    for (const role of ['compute', 'export'] as const) {
      const id = resourceId(parsed, role);
      const { status, body } = await engineGet(endpoint, `/containers/${id}/json`);
      assert.equal(status, 200);
      sanitized(JSON.stringify(body));
      const { Id, State, Mounts, HostConfig } = container.parse(body);
      assert.equal(Id, id);
      assert.equal(State.Running, role === 'compute');
      const expected = [{ Name: storage, Destination: '/workspace', RW: role === 'compute' }];
      if (role === 'compute') {
        const account = Mounts.find(({ Destination }) => Destination === '/account');
        assert(account);
        assert.notEqual(account.Name, storage);
        assert(!JSON.stringify(parsed).includes(account.Name));
        await checkAttachments(account.Name, [id]);
        if (volumes.has(reference)) assert.equal(account.Name, volumes.get(reference));
        else {
          assert(!Array.from(volumes.values()).includes(account.Name));
          volumes.set(reference, account.Name);
        }
        expected.push({ Name: account.Name, Destination: '/account', RW: true });
      }
      assert.equal(Mounts.length, expected.length);
      assert.equal(HostConfig.Mounts.length, expected.length);
      for (const { Name, Destination, RW } of expected) {
        assert(Mounts.some((m) => m.Name === Name && m.Destination === Destination && m.RW === RW));
        assert(HostConfig.Mounts.some((m) => m.Source === Name && m.Target === Destination && m.ReadOnly === !RW));
      }
    }
  }

  async function retained(reference: string, record: SandboxRecoveryRecord) {
    await inspectAbsent(endpoint, record, 'after-account-lease', []);
    const volume = volumes.get(reference);
    assert(volume);
    const { status, body } = await engineGet(endpoint, `/volumes/${encodeURIComponent(volume)}`);
    assert.equal(status, 200);
    sanitized(JSON.stringify(body));
    assert.equal(z.object({ Name: z.string() }).parse(body).Name, volume);
    await checkAttachments(volume, []);
  }

  async function remove(reference: string) {
    if ((await store.inspect(reference)).state === 'needs_reconciliation') await store.reconcile(reference);
    assert.deepEqual(await store.remove(reference), { state: 'removed' });
    const volume = volumes.get(reference);
    if (volume) assert.equal((await engineGet(endpoint, `/volumes/${encodeURIComponent(volume)}`)).status, 404);
    references.delete(reference);
  }

  t.after(async () => {
    const cleanup = await Promise.allSettled(Array.from(references, remove));
    const failures = cleanup.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, 'Failed to purge synthetic stores by account identity.');
    await checkJournal();
  });
  return { options, backend: suite.backend, create, store, attached, retained, remove, checkJournal };
}
