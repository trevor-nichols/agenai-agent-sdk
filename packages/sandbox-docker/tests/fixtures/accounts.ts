// ------------------------------------------------------------------------------------------------
//                accounts.ts - Inert Engine peers for the account lifecycle and lost responses
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { createDockerAccountStore, DockerAccountError } from '../../src/node/index.js';
import type { DockerAccountFailure } from '../../src/node/index.js';
import { engineFixture, imageDigest, sandboxRequest } from './engine.js';

export const linux = { skip: process.platform !== 'linux' || process.arch !== 'x64' };
export const scope = { provider: 'codex', method: 'chatgptDeviceCode' } as const;
export const identity = 'fixture-owner-identity';
export const denied = (result: Promise<unknown>, code: DockerAccountFailure) =>
  assert.rejects(result, (error) => error instanceof DockerAccountError && error.code === code && !error.cause);

export async function accounts(t: TestContext) {
  const faults = { imageMissing: false, extraEnv: false, loseCreate: false, loseRemove: false, failRemove: false,
    attached: false, accountOffline: false, exportNameMisses: 0, failReservationDelete: false };
  const engine = await engineFixture({
    async beforeContainerReply({ name }) {
      return faults.exportNameMisses > 0 && name.endsWith('-export') ? 'drop' : 'reply';
    },
    async handleRequest({ path, method, response, body }) {
      if (faults.accountOffline && method === 'GET' && path.startsWith('/v1.52/volumes/agenai-account-')) {
        response.writeHead(503).end();
      } else if (path.includes('/images/') && faults.imageMissing) {
        response.writeHead(404).end('{}');
      } else if (path.includes('/images/')) {
        const Env = ['HOME=/home/sandbox', 'TMPDIR=/tmp'];
        if (faults.extraEnv) Env.push('UNEXPECTED=synthetic');
        response.end(JSON.stringify({ Id: imageDigest, Os: 'linux', Architecture: 'amd64', Config: { Env } }));
      } else if (path === '/v1.52/containers/create') {
        assert(body && typeof body === 'object' && 'Env' in body && Array.isArray(body.Env));
        for (const name of ['HOME=/home/sandbox', 'TMPDIR=/tmp']) {
          if (!body.Env.includes(name)) body.Env.push(name);
        }
        return false;
      } else if (path === '/v1.52/containers/json') {
        response.end(faults.attached ? '[{}]' : '[]');
      } else if (faults.exportNameMisses > 0 && path.endsWith('-export/json')) {
        faults.exportNameMisses -= 1;
        response.writeHead(404).end('{}');
      } else if (faults.failReservationDelete && method === 'DELETE'
        && (path.includes('/volumes/agenai-sbx-') || engine.containers.get(path.split('/')[3])?.Name.startsWith('/agenai-sbx-'))) {
        response.writeHead(500).end();
      } else if (path.endsWith('/wait')) {
        const container = engine.containers.get(path.split('/')[3]);
        assert(container);
        Object.assign(container.State, { Running: false, Status: 'exited', ExitCode: 0 });
        response.end('{"StatusCode":0}');
      } else if (faults.loseCreate && path === '/v1.52/volumes/create') {
        assert(body && typeof body === 'object' && 'Name' in body && typeof body.Name === 'string' && 'Labels' in body);
        engine.volumes.set(body.Name, { ...body, Scope: 'local', CreatedAt: 'synthetic', Options: null, Mountpoint: '/fixture/' + body.Name });
        response.destroy();
      } else if (method === 'DELETE' && path.startsWith('/v1.52/volumes/agenai-account-')) {
        if (faults.failRemove) response.writeHead(500).end();
        else if (faults.loseRemove) {
          engine.volumes.delete(path.split('/').at(-1)!);
          response.destroy();
        } else return false;
      } else return false;
      return true;
    },
  });
  t.after(() => engine.close());
  const { endpoint, spillDirectory } = engine;
  const directory = join(spillDirectory, 'accounts');
  await mkdir(directory, { mode: 0o700 });
  const options = {
    directory, owner: 'trusted-client', trustBoundary: 'single-user',
    backend: { endpoint, namespace: 'account-tests', spillDirectory, imageDigest, user: { uid: 1000, gid: 1000 } },
  };
  const store = createDockerAccountStore(options);
  const reference = await store.create(scope);
  const login = () => store.withLease(reference, 'login', sandboxRequest(), async ({ verifyIdentity }) => verifyIdentity(identity));
  return { engine, faults, store, options, reference, login };
}
