// ------------------------------------------------------------------------------------------------
//                accountQuota.test.ts - OpenCode Go quota through the driver, with the key OpenCode receives (MS009-D8)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import type { AgentAccountQuotaSnapshot } from '@agen-ai/agent-protocol';
import type { AgentAccountQuotaPort } from '@agen-ai/agent-runtime';

import { createAttachedOpenCodeInstance } from './support/attachHarness.js';
import { createOpenCodeHarness } from './support/harness.js';

const USAGE = (JSON.parse(readFileSync(new URL('../fixtures/account-quota/opencode.json', import.meta.url), 'utf8')) as {
  examples: { usage: unknown } }).examples.usage;
const USAGE_URL = 'https://opencode.ai/zen/go/v1/usage';
const PATH = process.env.PATH ?? '/usr/bin:/bin';

const usageResponse = (body: BodyInit = JSON.stringify(USAGE)) => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });

/** The application's fetch: records each Go usage URL and bearer and answers it; OpenCode's own server is reached as usual. */
function recordingFetch(respond: () => Promise<Response> = async () => usageResponse()) {
  const calls: (readonly [string, string | null])[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    if (!String(input).startsWith(USAGE_URL)) return fetch(input, init);
    calls.push([String(input), new Headers(init?.headers).get('authorization')]);
    return respond();
  };
  return { fetch: fetchFn, calls };
}

async function query(quota: AgentAccountQuotaPort, signal = new AbortController().signal): Promise<AgentAccountQuotaSnapshot> {
  assert.ok(quota.kind === 'query' || quota.kind === 'query_and_observe', quota.kind);
  return quota.query({ signal });
}

async function withApplicationKey<T>(value: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.OPENCODE_API_KEY;
  process.env.OPENCODE_API_KEY = value;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_API_KEY;
    else process.env.OPENCODE_API_KEY = previous;
  }
}

for (const [label, driverConfiguration, key] of [
  ['providerEnv', { env: { PATH }, credentials: { providerEnv: { OPENCODE_API_KEY: 'go-provider-key-0001' } } }, 'go-provider-key-0001'],
  ['the environment OpenCode inherits', { env: { PATH, OPENCODE_API_KEY: 'go-env-key-0002' }, credentials: 'harness-login' }, 'go-env-key-0002'],
  ['providerEnv over the inherited environment', {
    env: { PATH, OPENCODE_API_KEY: 'go-env-key-0002' }, credentials: { providerEnv: { OPENCODE_API_KEY: 'go-provider-key-0001' } } }, 'go-provider-key-0001'],
] as const) {
  test(`a spawned instance reads OpenCode Go quota with the key from ${label}`, async () => {
    const upstream = recordingFetch();
    const harness = await createOpenCodeHarness({ events: [] }, { options: { fetch: upstream.fetch, now: () => new Date('2026-09-07T12:00:00.000Z') },
      driverConfiguration });
    try {
      const snapshot = await query(harness.instance.accountQuota);
      assert.ok(snapshot.state === 'available');
      assert.deepEqual([snapshot.windows.map((window) => window.measurement), snapshot.allowance.included], [[
        { kind: 'percentage', usedPercent: 24 }, { kind: 'percentage', usedPercent: 100 }, { kind: 'percentage', usedPercent: 41 },
      ], 'exhausted']);
      assert.deepEqual(upstream.calls, [[USAGE_URL, `Bearer ${key}`]]);
    } finally {
      await harness.dispose();
    }
  });
}

test('without a Go key in what OpenCode receives, quota is inapplicable even when the application process has one', async () => {
  const upstream = recordingFetch();
  await withApplicationKey('go-application-key-0003', async () => {
    const harness = await createOpenCodeHarness({ events: [] }, { options: { fetch: upstream.fetch } });
    try {
      assert.equal((await query(harness.instance.accountQuota)).state, 'inapplicable');
    } finally {
      await harness.dispose();
    }
  });
  assert.deepEqual(upstream.calls, []);
});

test('an attached server\'s credentials are its own: its quota is read through it, never with the application process\'s Go key', async () => {
  const upstream = recordingFetch();
  await withApplicationKey('go-application-key-0003', async () => {
    const attached = await createAttachedOpenCodeInstance({ url: 'http://127.0.0.1:9', options: { fetch: upstream.fetch } });
    try {
      assert.equal((await query(attached.instance.accountQuota)).state, 'temporarily_unavailable');
    } finally {
      await attached.dispose();
    }
  });
  assert.deepEqual(upstream.calls, []);
});

test('a usage read that settles after the instance is disposed is dropped and its response body cancelled', { timeout: 30_000 }, async () => {
  const requested = Promise.withResolvers<void>();
  const late = Promise.withResolvers<Response>();
  const upstream = recordingFetch(() => { requested.resolve(); return late.promise; });
  const harness = await createOpenCodeHarness({ events: [] }, { options: { fetch: upstream.fetch },
    driverConfiguration: { env: { PATH }, credentials: { providerEnv: { OPENCODE_API_KEY: 'go-provider-key-0001' } } } });
  let disposed = false;
  try {
    const read = assert.rejects(query(harness.instance.accountQuota), { name: 'AbortError' });
    await requested.promise;
    await harness.dispose();
    disposed = true;
    await read;
    let cancelled = 0;
    late.resolve(usageResponse(new ReadableStream({ cancel: () => { cancelled += 1; } })));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(cancelled, 1);
    assert.equal(upstream.calls.length, 1);
  } finally {
    if (!disposed) await harness.dispose();
  }
});
