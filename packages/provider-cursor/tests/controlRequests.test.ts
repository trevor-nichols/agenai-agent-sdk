// ------------------------------------------------------------------------------------------------
//                controlRequests.test.ts - Local approval, URL retry and cancellation boundaries
// ------------------------------------------------------------------------------------------------

import './support/isolatedHome.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { createCursorControlRequests } from '../src/node/controlRequests.js';
import type {
  CursorControlHandlers, CursorControlRequestContext, CursorMcpElicitationDecision, CursorToolApprovalDecision,
  CursorToolApprovalRequest,
} from '../src/node/index.js';

const model = { id: 'local-fixture' };
const both = { model, toolApproval: 'host', mcpElicitation: 'host' } as const;
const read = { kind: 'read', path: '/outside/sample' } as const;
const challenge = {
  mode: 'url', serverName: 'fixture', toolCallId: 'shared', toolName: 'sample', elicitationId: 'step',
  url: 'https://example.invalid:8443/private', host: 'example.invalid:8443', message: 'Private challenge',
};
const rejected = { kind: 'rejected', reason: 'Tool request declined.' };
const approve: CursorControlHandlers = {
  onToolApproval: (_, { requestId }) => ({ requestId, kind: 'approved' }),
  onMcpElicitation: (_, { requestId }) => ({ requestId, action: 'accept' }),
};
const noop = () => {};

function open(handlers: CursorControlHandlers, check = noop) {
  const broker = createCursorControlRequests(handlers, both, check);
  const run = new AbortController();
  broker.bind(run.signal);
  const { onToolApproval, onMcpElicitation } = broker.local;
  assert.ok(onToolApproval && onMcpElicitation);
  return { run, close: broker.close, tool: onToolApproval, url: onMcpElicitation };
}

test('only selected Local callbacks are installed and neither can grant outside the single send', async () => {
  let calls = 0;
  const check = () => { calls++; };
  for (const [selection, keys] of [
    [{ model }, []], [{ model, toolApproval: 'host' }, ['onToolApproval']], [{ model, mcpElicitation: 'host' }, ['onMcpElicitation']],
  ] as const) assert.deepEqual(Object.keys(createCursorControlRequests(approve, selection, check).local), keys);

  const broker = createCursorControlRequests(approve, both, check);
  const { onToolApproval: tool, onMcpElicitation: url } = broker.local;
  assert.ok(tool && url);
  const { signal } = new AbortController();
  assert.deepEqual(await tool(read, { signal }), rejected);
  assert.deepEqual(await url(challenge), { action: 'decline' });
  broker.bind(signal);
  assert.deepEqual(await tool(read, { signal }), { kind: 'approved' });
  assert.deepEqual(await url(challenge), { action: 'accept' });
  broker.close();
  broker.bind(signal);
  assert.deepEqual(await tool(read, { signal }), rejected);
  assert.deepEqual(await url(challenge), { action: 'decline' });
  assert.equal(calls, 4);
});

test('Local requests preserve private data snapshots, explicitly unknown scope and independent decisions', async () => {
  const requests: CursorToolApprovalRequest[] = [];
  const contexts: CursorControlRequestContext[] = [];
  const { tool, url, close } = open({
    onToolApproval(request, context) {
      requests.push(request);
      contexts.push(context);
      return { requestId: context.requestId, kind: 'rejected', interrupt: request.kind === 'delete' };
    },
    onMcpElicitation(request, context) {
      contexts.push(context);
      return { requestId: context.requestId, action: request.toolName ? 'cancel' : 'accept' };
    },
  });
  const operations = [
    { kind: 'shell', command: 'sample', workingDirectory: '/fixture', reason: 'private' },
    { kind: 'write', path: 'file', isNewFile: true, diff: 'private' }, { kind: 'delete', path: 'file' }, read,
    { kind: 'mcp', serverName: 'fixture', toolName: 'sample', args: { n: [1, null, 'private'] } },
  ];
  for (const operation of operations) {
    const reply = await tool(operation, { signal: new AbortController().signal });
    assert.deepEqual(reply, operation.kind === 'delete' ? { ...rejected, interrupt: true } : rejected);
  }
  assert.deepEqual(requests, operations);
  for (const [i, request] of requests.entries()) {
    assert.notEqual(request, operations[i]);
    assert.ok(Object.isFrozen(request));
    if (request.kind === 'mcp') assert.ok(Object.isFrozen(request.args.n));
  }
  const { toolName: _, ...withoutTool } = challenge;
  assert.deepEqual(await url(challenge), { action: 'cancel' });
  assert.deepEqual(await url(withoutTool), { action: 'accept' });
  assert.equal(new Set(contexts.map(value => value.requestId)).size, operations.length + 2);
  assert.ok(contexts.every(value => Object.isFrozen(value) && value.scope === 'unknown' && value.requestId));
  close();
});

test('concurrent operations and URL retries cannot exchange or reuse decisions even with the same native IDs', async () => {
  const pending: { id: string; resolve: (value: CursorToolApprovalDecision) => void }[] = [];
  let firstUrlId: string | undefined;
  const { tool, url, close } = open({
    onToolApproval(_, { requestId }) {
      return new Promise(resolve => pending.push({ id: requestId, resolve }));
    },
    onMcpElicitation(_, { requestId }) {
      firstUrlId ??= requestId;
      return { requestId: firstUrlId, action: 'accept' };
    },
  });
  const { signal } = new AbortController();
  const requests = [read, read, { ...read, toolCallId: 'shared' }, { ...read, toolCallId: 'shared' }];
  const answers = requests.map(value => tool(value, { signal }));
  assert.equal(new Set(pending.map(item => item.id)).size, requests.length);
  pending[3].resolve({ requestId: pending[2].id, kind: 'approved' });
  pending[2].resolve({ requestId: pending[2].id, kind: 'approved' });
  pending[1].resolve({ requestId: pending[1].id, kind: 'rejected' });
  pending[1].resolve({ requestId: pending[1].id, kind: 'approved' });
  pending[0].resolve({ requestId: pending[0].id, kind: 'approved' });
  assert.deepEqual(await Promise.all(answers), [{ kind: 'approved' }, rejected, { kind: 'approved' }, rejected]);
  assert.deepEqual(await url(challenge), { action: 'accept' });
  assert.deepEqual(await url(challenge), { action: 'decline' });
  close();
});

test('malformed requests, unreadable fields and unrelated URL hosts never reach the private host', async () => {
  let calls = 0;
  const { tool, url, close } = open(approve, () => { calls++; });
  const { signal } = new AbortController();
  for (const request of [
    null, { ...read, kind: 'new' }, { ...read, path: '' }, { ...read, toolCallId: 1 }, { ...read, command: 'unknown' },
    { kind: 'mcp', serverName: 'fixture', toolName: 'sample', args: { secret: () => 0 } },
    { kind: 'read', get path() { calls++; return 'private'; } },
  ]) assert.deepEqual(await tool(request, { signal }), rejected);
  for (const context of [undefined, {}, { signal: {} }, { signal: AbortSignal.abort() }]) {
    assert.deepEqual(await tool(read, context), rejected);
  }
  for (const invalid of [
    { mode: 'form' }, { host: 'different.invalid' }, { url: 'https://user:pass@example.invalid:8443' },
    { url: 'http://example.invalid:8443' }, { url: 'invalid' }, { elicitationId: '' }, { toolName: 42 },
  ]) assert.deepEqual(await url({ ...challenge, ...invalid }), { action: 'decline' });
  assert.equal(calls, 0);
  close();
});

test('invalid decisions and exceptions never escape to Local as private text or accidental approval', async () => {
  const invalid: ((requestId: string) => unknown)[] = [
    () => { throw new Error('private exception'); }, () => Promise.reject('private rejection'),
    () => undefined, () => ({ kind: 'approved' }), () => ({ action: 'accept' }),
    requestId => ({ requestId, kind: 'approved', interrupt: false, action: 'accept' }),
    requestId => ({ requestId, kind: 'rejected', reason: 'private', interrupt: true }),
    requestId => ({ requestId, get action() { throw new Error('private'); } }),
  ];
  for (const decision of invalid) {
    const { tool, url, close } = open({
      onToolApproval: (_, { requestId }) => decision(requestId) as CursorToolApprovalDecision,
      onMcpElicitation: (_, { requestId }) => decision(requestId) as CursorMcpElicitationDecision,
    });
    assert.deepEqual(await tool(read, { signal: new AbortController().signal }), rejected);
    assert.deepEqual(await url(challenge), { action: 'decline' });
    close();
  }
});

test('native cancellation retires only its request, and run abort or close retires pending requests without waiting', async () => {
  for (const stop of ['abort', 'close']) {
    const blocked = Promise.withResolvers<void>();
    const contexts: CursorControlRequestContext[] = [];
    const { tool, url, run, close } = open({
      async onToolApproval(_, context) {
        contexts.push(context);
        await blocked.promise;
        return { kind: 'approved', requestId: context.requestId };
      },
      async onMcpElicitation(_, context) {
        contexts.push(context);
        await blocked.promise;
        return { action: 'accept', requestId: context.requestId };
      },
    });
    const native = new AbortController();
    const answer = tool(read, { signal: native.signal });
    const second = tool(read, { signal: new AbortController().signal });
    const retry = url(challenge);
    native.abort('private reason');
    assert.deepEqual(await answer, rejected);
    assert.deepEqual(contexts.map(ctx => ctx.signal.aborted), [true, false, false]);
    assert.notEqual(contexts[0].signal.reason, native.signal.reason);
    if (stop === 'abort') run.abort(); else close();
    assert.deepEqual(await second, rejected);
    assert.deepEqual(await retry, { action: 'decline' });
    assert.ok(contexts.every(ctx => ctx.signal.aborted));
    blocked.resolve();
    assert.deepEqual(await url(challenge), { action: 'decline' });
    assert.equal(contexts.length, 3);
  }
});

test('withdrawal before admission, while awaiting and inside the last authority read prevents grants', async () => {
  for (const action of ['before', 'after', 'reenter', 'drift']) {
    let checks = 0;
    const bound = open(approve, () => {
      checks++;
      if (action === 'before' || (action === 'after' && checks > 2)) throw new Error('private authority');
      if (action === 'reenter' && checks > 2) bound.close();
    });
    const operation = { ...read };
    const request = { ...challenge };
    const answer = bound.tool(operation, { signal: new AbortController().signal });
    const retry = bound.url(request);
    if (action === 'drift') {
      Object.assign(operation, { path: 'different' });
      request.message = 'changed';
    }
    assert.deepEqual(await answer, rejected);
    assert.deepEqual(await retry, { action: 'decline' });
  }
});
