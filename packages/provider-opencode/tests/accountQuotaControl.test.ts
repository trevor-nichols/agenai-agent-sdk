// ------------------------------------------------------------------------------------------------
//                accountQuotaControl.test.ts - OpenCode Go quota transport boundary
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  readOpenCodeAccountQuota,
  type OpenCodeAccountQuotaControlOptions,
  type OpenCodeGoUsageRequest,
  type OpenCodeGoUsageResponse,
  type OpenCodeGoUsageUpstream,
} from '../src/node/accountQuota/control.js';
import {
  OPENCODE_ACCOUNT_QUOTA_NATIVE_MAX_BYTES,
} from '../src/node/accountQuota/native.js';

const ACCESS_TOKEN = 'opencode-go-access-token-fixture';
const USAGE_RESPONSE = {
  usage: {
    rolling: { status: 'ok', percent: 24, resetsAt: '2026-09-07T22:00:00.000Z' },
    weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-09-14T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 41, resetsAt: '2026-09-30T17:30:00.000Z' },
  },
} as const;

interface ResponseFixture {
  readonly response: OpenCodeGoUsageResponse;
  readonly closeCount: () => number;
}

function responseFixture(input: Readonly<{
  readonly status?: number;
  readonly contentType?: string;
  readonly body?: AsyncIterable<Buffer>;
}> = {}): ResponseFixture {
  let closeCount = 0;
  return {
    response: {
      status: input.status ?? 200,
      contentType: input.contentType ?? 'application/json',
      body: input.body ?? jsonBody(USAGE_RESPONSE),
      close: () => { closeCount += 1; },
    },
    closeCount: () => closeCount,
  };
}

async function* jsonBody(value: unknown): AsyncGenerator<Buffer> {
  yield Buffer.from(JSON.stringify(value), 'utf8');
}

async function* chunksBody(chunks: readonly Buffer[]): AsyncGenerator<Buffer> {
  for (const chunk of chunks) yield chunk;
}

function requestAssertingUpstream(
  expectedToken: string,
  response: OpenCodeGoUsageResponse,
  onRequest?: (request: OpenCodeGoUsageRequest) => void,
): OpenCodeGoUsageUpstream {
  return async (request) => {
    assert.equal(request.url, 'https://opencode.ai/zen/go/v1/usage');
    assert.equal(request.headers.accept, 'application/json');
    assert.equal(request.headers['user-agent'], 'agen-ai-provider-opencode/opencode-go-usage');
    assert.equal(request.headers.authorization, `Bearer ${expectedToken}`);
    onRequest?.(request);
    return response;
  };
}

function controlOptions(
  _fixture: CredentialFixture,
  upstream: OpenCodeGoUsageUpstream,
): OpenCodeAccountQuotaControlOptions {
  return { key: ACCESS_TOKEN, upstream };
}

/** The key OpenCode receives is fixed for the instance; nothing on disk to set up or remove. */
interface CredentialFixture {
  readonly dispose: () => void;
}

function makeCredentialFixture(): CredentialFixture {
  return { dispose: () => undefined };
}

test('OpenCode Go quota reads OpenCode\'s usage route directly with the key OpenCode receives', async () => {
  const fixture = makeCredentialFixture();
  const response = responseFixture();
  try {
    const result = await readOpenCodeAccountQuota(
      controlOptions(
        fixture,
        requestAssertingUpstream(ACCESS_TOKEN, response.response),
      ),
      new AbortController().signal,
    );
    assert.deepEqual(result, { kind: 'value', value: USAGE_RESPONSE });
    assert.equal(response.closeCount(), 1);
  } finally {
    fixture.dispose();
  }
});

test('OpenCode Go HTTP status responses preserve authentication, entitlement, and temporary states', async () => {
  const fixture = makeCredentialFixture();
  try {
    for (const [status, expectedState] of [
      [401, 'authentication_required'],
      [403, 'inapplicable'],
      [429, 'temporarily_unavailable'],
      [503, 'temporarily_unavailable'],
    ] as const) {
      const response = responseFixture({ status });
      const result = await readOpenCodeAccountQuota(
        controlOptions(
          fixture,
          requestAssertingUpstream(ACCESS_TOKEN, response.response),
        ),
        new AbortController().signal,
      );
      assert.deepEqual(result, { kind: 'status', state: expectedState });
      assert.equal(response.closeCount(), 1);
    }
  } finally {
    fixture.dispose();
  }
});

test('OpenCode Go quota rejects invalid content type and malformed JSON after closing the response', async () => {
  const fixture = makeCredentialFixture();
  try {
    const contentType = responseFixture({ contentType: 'text/html' });
    await assert.rejects(
      readOpenCodeAccountQuota(
        controlOptions(
          fixture,
          requestAssertingUpstream(ACCESS_TOKEN, contentType.response),
        ),
        new AbortController().signal,
      ),
      /content type is invalid/u,
    );
    assert.equal(contentType.closeCount(), 1);

    const malformed = responseFixture({
      body: chunksBody([Buffer.from('{"usage":', 'utf8'), Buffer.from('not-json', 'utf8')]),
    });
    await assert.rejects(
      readOpenCodeAccountQuota(
        controlOptions(
          fixture,
          requestAssertingUpstream(ACCESS_TOKEN, malformed.response),
        ),
        new AbortController().signal,
      ),
      /invalid JSON/u,
    );
    assert.equal(malformed.closeCount(), 1);
  } finally {
    fixture.dispose();
  }
});

test('OpenCode Go quota rejects oversized bodies and body-stream failures while cleaning up', async () => {
  const fixture = makeCredentialFixture();
  try {
    const oversized = responseFixture({
      body: chunksBody([Buffer.alloc(OPENCODE_ACCOUNT_QUOTA_NATIVE_MAX_BYTES + 1, 0x78)]),
    });
    await assert.rejects(
      readOpenCodeAccountQuota(
        controlOptions(
          fixture,
          requestAssertingUpstream(ACCESS_TOKEN, oversized.response),
        ),
        new AbortController().signal,
      ),
      /exceeds its byte limit/u,
    );
    assert.equal(oversized.closeCount(), 1);

    const bodyError = new Error('synthetic usage body failure');
    const failedBody: AsyncIterable<Buffer> = {
      [Symbol.asyncIterator](): AsyncIterator<Buffer> {
        return {
          next: async () => { throw bodyError; },
        };
      },
    };
    const failed = responseFixture({ body: failedBody });
    await assert.rejects(
      readOpenCodeAccountQuota(
        controlOptions(
          fixture,
          requestAssertingUpstream(ACCESS_TOKEN, failed.response),
        ),
        new AbortController().signal,
      ),
      bodyError,
    );
    assert.equal(failed.closeCount(), 1);
  } finally {
    fixture.dispose();
  }
});

test('OpenCode Go quota cancellation aborts a stalled body and closes its response', async () => {
  const fixture = makeCredentialFixture();
  const caller = new AbortController();
  const bodyStarted = Promise.withResolvers<void>();
  try {
    let responseSignal: AbortSignal | undefined;
    const stalledBody: AsyncIterable<Buffer> = {
      [Symbol.asyncIterator](): AsyncIterator<Buffer> {
        let settled = false;
        return {
          next: () => {
            bodyStarted.resolve();
            return new Promise<IteratorResult<Buffer>>((resolve) => {
              const finish = () => {
                if (settled) return;
                settled = true;
                responseSignal?.removeEventListener('abort', finish);
                resolve({ done: true, value: undefined });
              };
              if (responseSignal?.aborted) finish();
              else responseSignal?.addEventListener('abort', finish, { once: true });
            });
          },
        };
      },
    };
    const response = responseFixture({ body: stalledBody });
    const upstream = requestAssertingUpstream(ACCESS_TOKEN, response.response, (request) => {
      responseSignal = request.signal;
    });
    const operation = readOpenCodeAccountQuota(controlOptions(fixture, upstream), caller.signal);
    await bodyStarted.promise;
    caller.abort('cancel stalled OpenCode Go usage read');
    await assert.rejects(operation, { name: 'AbortError' });
    assert.equal(response.closeCount(), 1);
  } finally {
    fixture.dispose();
  }
});

test('OpenCode Go quota closes a response that resolves after caller cancellation', async () => {
  const fixture = makeCredentialFixture();
  const caller = new AbortController();
  const upstreamStarted = Promise.withResolvers<void>();
  const lateResponse = responseFixture();
  const upstreamResult = Promise.withResolvers<OpenCodeGoUsageResponse>();
  try {
    const upstream: OpenCodeGoUsageUpstream = async (request) => {
      assert.equal(request.headers.authorization, `Bearer ${ACCESS_TOKEN}`);
      upstreamStarted.resolve();
      return upstreamResult.promise;
    };
    const operation = readOpenCodeAccountQuota(controlOptions(fixture, upstream), caller.signal);
    await upstreamStarted.promise;
    caller.abort('cancel pending OpenCode Go usage request');
    await assert.rejects(operation, { name: 'AbortError' });
    upstreamResult.resolve(lateResponse.response);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(lateResponse.closeCount(), 1);
  } finally {
    fixture.dispose();
  }
});

test('OpenCode Go quota has its own ten-second deadline for a stalled upstream', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const fixture = makeCredentialFixture();
  const started = Promise.withResolvers<void>();
  try {
    const operation = readOpenCodeAccountQuota(controlOptions(fixture, async () => {
      started.resolve();
      return new Promise(() => {});
    }), new AbortController().signal);
    await started.promise;
    const rejected = assert.rejects(operation, { name: 'TimeoutError' });
    context.mock.timers.tick(10_000);
    await rejected;
  } finally { fixture.dispose(); }
});
