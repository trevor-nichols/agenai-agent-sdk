// ------------------------------------------------------------------------------------------------
//                openingCancellation.test.ts - Once an opening or probe is torn down, nothing more of it reaches OpenCode (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { probeOpenCodeVersion } from '../src/node/versionProbe.js';

import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION_ID, openCodeSelectedConfiguration, until } from './support/harness.js';
import { startedIn, timersDuring } from './support/timers.js';

type Requests = () => readonly Readonly<Record<string, any>>[];
const asked = (requests: Requests, method: string, path: string) =>
  requests().filter((entry) => entry.kind === 'request' && entry.method === method && entry.path === path).length;

test('a session opening aborted while OpenCode holds its agent list never creates the session: no POST /api/session reaches it',
  { timeout: 30_000 }, async () => {
    const harness = await createOpenCodeHarness({ events: [], catalogReads: { '/api/agent': [{ delayMs: 600_000 }] } } as never,
      { options: { limits: { requestTimeoutMs: 10_000, serverStartTimeoutMs: 10_000 } } });
    try {
      const abort = new AbortController();
      const opening = Promise.resolve(harness.instance.adapter.createSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: harness.workspace,
        configuration: openCodeSelectedConfiguration(), signal: abort.signal, onBindingCreated: () => undefined }));
      void opening.catch(() => undefined);
      await until(() => asked(harness.requests, 'GET', '/api/agent') > 0, 'the agent list asked for');
      await delay(200);
      abort.abort();
      await assert.rejects(opening);
      await delay(300);
      assert.equal(asked(harness.requests, 'POST', '/api/session'), 0);
    } finally {
      await harness.dispose();
    }
  });

test('attached, disposing the instance right after createSession() is called sends nothing more, its readiness read included',
  { timeout: 30_000 }, async () => {
    const harness = await createOpenCodeAttachHarness({ events: [] });
    try {
      const before = harness.requests().length;
      const opening = Promise.resolve(harness.instance.adapter.createSession({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: harness.workspace,
        configuration: openCodeSelectedConfiguration(), onBindingCreated: () => undefined }));
      void opening.catch(() => undefined);
      await harness.instance.dispose();
      await assert.rejects(opening);
      await delay(300);
      assert.deepEqual(harness.requests().slice(before).filter((entry) => entry.kind === 'request').map((entry) => `${entry.method} ${entry.path}`), []);
    } finally {
      await harness.dispose();
    }
  });

test('disposing the instance during a catalog probe whose first configuration read is held ends the probe at once, whatever '
  + 'signal its caller gave: nothing more reaches OpenCode', { timeout: 30_000 }, async () => {
  // Counted where the provider sends each request: what it sent before disposal began is never mistaken for later.
  const sent: string[] = [];
  const late: string[] = [];
  let disposing = false;
  const fetch: typeof globalThis.fetch = (url, init) => {
    const path = new URL(String(url)).pathname;
    sent.push(path);
    if (disposing) late.push(`${init?.method ?? 'GET'} ${path}`);
    return globalThis.fetch(url, init);
  };
  const harness = await createOpenCodeHarness({ events: [], configReads: [{ delayMs: 600_000 }] } as never,
    { options: { fetch, limits: { requestTimeoutMs: 1_500, serverStartTimeoutMs: 10_000 } }, driverConfiguration: { credentials: 'harness-login' }, native: true });
  try {
    void Promise.resolve(harness.instance.configuration!.listConfiguration()).catch(() => undefined);
    await until(() => sent.includes('/api/config') && sent.includes('/api/integration'), 'the probe\'s first reads');
    // Disposal waits for the probe, so what it sends meanwhile counts too.
    disposing = true;
    await harness.instance.dispose();
    // Past the read's bound: an unended probe would go on to read OpenCode's catalogs and its logins.
    await delay(2_500);
    assert.deepEqual(late, []);
  } finally {
    await harness.dispose();
  }
});

test('an `opencode --version` torn down while it runs starts no timer once it is canceled, its exit included', { timeout: 30_000 }, async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-version-')));
  const binary = join(directory, 'opencode');
  writeFileSync(binary, '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
  try {
    const abort = new AbortController();
    const probe = probeOpenCodeVersion({ binaryPath: binary, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: directory }, signal: abort.signal });
    await delay(200);
    // Only what the teardown and the killed process's exit start is seen.
    const { started } = await timersDuring(async () => {
      abort.abort();
      const result = await probe;
      assert.equal('failure' in result && result.failure.reasonCode, 'opencode_version_probe_canceled');
    }, 500);
    assert.equal(startedIn(started, 'versionProbe.ts'), false, started.join('\n'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
