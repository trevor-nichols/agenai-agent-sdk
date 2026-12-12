import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentProviderConversationId, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { isCodexAppServerRequest } from '../src/node/protocol.js';
import { CODEX_FILE_CHANGE_TURN as recording } from '../src/testing/fixtures/fileChangeTurn.js';
import { CODEX_RECORDED_RELEASES } from './support/codexReleases.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { providerOutputIterator, readEventsUntil, settleWithin, waitUntil } from './support/providerExecutionReader.js';
import {
  acknowledgeTurn, completeTurn, ENTRY_POINTS, lifecyclePeer, paramsOf, PUBLIC_WAIT_MS, settle, startTurn, threadId,
} from './support/publicLifecycleHarness.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

const closeInput = { reason: 'other' } as const;
const tick = () => new Promise<void>(setImmediate);

function progress(outputs: readonly AgentProviderOutput[]) {
  return outputs.flatMap((output) => output.kind === 'authentication' ? [output.progress.status] : []);
}

for (const release of CODEX_RECORDED_RELEASES) {
  for (const api of ENTRY_POINTS) {
    const label = `${release} ${api}`;
    for (const boundary of ['before acknowledgement', 'after acknowledgement', 'during plan return'] as const) {
      test(`${label} turn reader aborts ${boundary}`, async (t) => {
        const peer = await lifecyclePeer(t, api, release);
        const session = await peer.open();
        const start = Promise.withResolvers<() => void>();
        const restore = Promise.withResolvers<() => void>();
        peer.state.hook = (message, native) => {
          if (!isCodexAppServerRequest(message)) return false;
          if (message.method === 'turn/start') {
            start.resolve(() => {
              acknowledgeTurn(message, native, boundary === 'after acknowledgement');
              completeTurn(native);
            });
            if (boundary !== 'before acknowledgement') {
              acknowledgeTurn(message, native, boundary === 'after acknowledgement');
              if (boundary === 'during plan return') completeTurn(native);
            }
            return true;
          }
          if (boundary === 'during plan return' && message.method === 'thread/settings/update') {
            restore.resolve(() => native.push({ id: message.id, result: {} }));
            return true;
          }
          return false;
        };
        const stop = new AbortController();
        const { outputs } = startTurn(session, stop.signal, boundary === 'during plan return' ? 'plan' : 'default');
        if (boundary === 'after acknowledgement') await readEventsUntil(outputs, (event) => event.type === 'request.opened', 'the native approval');
        const iterator = providerOutputIterator(outputs);
        const seen: AgentProviderOutput[] = [];
        const reading = settle((async () => {
          for (let row = await iterator.next(); !row.done; row = await iterator.next()) seen.push(row.value);
        })());
        const acknowledge = await settleWithin(start.promise, 'turn/start');
        const returnMode = boundary === 'during plan return' ? await settleWithin(restore.promise, 'the plan restore') : undefined;
        const published = seen.length;
        stop.abort();
        try {
          const outcome = await settleWithin(reading, 'reader to leave before releasing the peer', PUBLIC_WAIT_MS);
          assert.equal((outcome.error as Error)?.name, 'AbortError');
          assert.equal(seen.length, published);
        } finally {
          if (boundary === 'before acknowledgement') acknowledge();
          if (boundary === 'after acknowledgement') {
            // Teardown can interrupt the scripted native turn after the reader leaves.
            await tick();
          }
          returnMode?.();
        }
        if (boundary === 'before acknowledgement') {
          await waitUntil(() => peer.reports('turn/start').length === 1, 'the late turn start receipt');
        }
        await session.close(closeInput);
        await peer.dispose();
        assert.deepEqual(peer.reports('turn/start'),
          boundary === 'before acknowledgement' ? ['codex_call_answered_after_wait'] : []);
      });
    }

    for (const evidence of ['exit', 'unknown status'] as const) {
      test(`${label} ${evidence} leaves the waiting turn caller attached`, async (t) => {
        const peer = await lifecyclePeer(t, api, release);
        const session = await peer.open();
        peer.state.hook = (message, native) => {
          if (!isCodexAppServerRequest(message) || message.method !== 'turn/start') return false;
          if (evidence === 'exit') native.exit(1);
          else {
            acknowledgeTurn(message, native);
            completeTurn(native, 'future_status');
            completeTurn(native);
          }
          return true;
        };
        const result = await settle(Array.fromAsync(startTurn(session).outputs));
        if (evidence === 'exit') assert.ok(result.error instanceof Error);
        else assert.equal((result.value ?? []).filter((output) => output.kind === 'event' && output.event.type === 'turn.started').length, 1);
        await session.close(closeInput);
        assert.deepEqual(peer.reports('turn/start'), []);
      });
    }

    for (const behavior of ['reject', 'throw'] as const) {
      test(`${label} reports a binding and turn callback that fails by ${behavior}`, async (t) => {
        const peer = await lifecyclePeer(t, api, release);
        let calls = 0;
        const fail = () => {
          calls++;
          if (behavior === 'throw') throw new Error('application observer');
          return Promise.reject(new Error('application observer'));
        };
        const session = await peer.open({ onBindingCreated: fail });
        peer.state.hook = (message, native) => {
          if (!isCodexAppServerRequest(message) || message.method !== 'turn/start') return false;
          acknowledgeTurn(message, native);
          completeTurn(native);
          return true;
        };
        const outputs = await Array.fromAsync(session.startTurn({
          turnId: parseAgentTurnId('review-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
          onProviderExecutionStarted: fail,
        }).outputs);
        assert.ok(outputs.some((output) => output.kind === 'event' && output.event.type === 'turn.completed'));
        await session.close(closeInput);
        assert.equal(calls, 2);
        assert.deepEqual(peer.diagnostics.filter(({ reasonCode }) => reasonCode === 'codex_application_callback_failed')
          .map(({ operation }) => operation), ['onBindingCreated', 'onProviderExecutionStarted']);
      });
    }

    for (const firstRead of [false, true]) {
      test(`${label} cancel preserves the ${firstRead ? 'idle' : 'unread'} login progress reader`, async (t) => {
        const peer = await lifecyclePeer(t, api, release, { signedOut: true });
        const auth = peer.instance.adapter.authentication;
        assert.equal(auth.kind, 'supported');
        const sent = Promise.withResolvers<() => void>();
        peer.state.hook = (message, native) => {
          if (!isCodexAppServerRequest(message)) return false;
          if (message.method === 'account/login/start') {
            native.push({ id: message.id, result: { type: 'chatgpt', authUrl: 'https://example.invalid', loginId: 'test-login' } });
            return true;
          }
          if (message.method !== 'account/login/cancel') return false;
          sent.resolve(() => {
            native.push({ id: message.id, result: { status: 'canceled' } });
            native.push({ method: 'account/login/completed', params: { loginId: 'test-login', success: false, error: null } });
          });
          return true;
        };
        const attemptId = 'public-login';
        const outputs = auth.start({ attemptId, flow: 'browser' });
        const reader = outputs[Symbol.asyncIterator]();
        if (firstRead) {
          assert.equal((await reader.next()).done, false);
          await waitUntil(() => peer.writes('account/login/start').length === 1, 'the login start');
        }
        const stop = new AbortController();
        const cancel = auth.cancel({ attemptId, signal: stop.signal });
        const answer = firstRead ? await settleWithin(sent.promise, 'the native cancel') : undefined;
        stop.abort();
        try {
          assert.deepEqual(await settleWithin(cancel, 'the caller to leave the cancel', PUBLIC_WAIT_MS),
            { status: firstRead ? 'accepted' : 'canceled' });
        } finally {
          answer?.();
        }
        const remainder = await Array.fromAsync({ [Symbol.asyncIterator]: () => reader });
        assert.deepEqual(progress(remainder).filter((status) => status !== 'awaiting_user'), ['canceled']);
        assert.equal(peer.writes('account/login/start').length, Number(firstRead));
        // The reader receives the login's end; the cancel, a separate write whose caller left, keeps one report.
        assert.deepEqual(peer.reports('account/login/cancel'), firstRead ? ['codex_call_answered_after_wait'] : []);
      });
    }

    test(`${label} reports an applied restore with a lost reply as unconfirmed`, async (t) => {
      const peer = await lifecyclePeer(t, api, release);
      const resumption = peer.instance.adapter.resumption;
      assert.equal(resumption.kind, 'supported');
      const session = await resumption.resumeSession({
        sessionId: parseAgentSessionId('review-session'), workingDirectory: peer.workingDirectory,
        configuration: codexTestConfiguration('restore-settings', { approval_policy: 'codex-default', sandbox_mode: 'codex-default' }),
        binding: { conversationId: parseAgentProviderConversationId(threadId) },
      });
      peer.state.hook = (message, native) => {
        if (!isCodexAppServerRequest(message)) return false;
        if (message.method === 'turn/start') {
          peer.state.approval = String(paramsOf(message).approvalPolicy);
          acknowledgeTurn(message, native);
          completeTurn(native);
          return true;
        }
        if (message.method === 'thread/settings/update') {
          peer.state.approval = String(paramsOf(message).approvalPolicy);
          return true;
        }
        return message.method === 'thread/resume' && peer.writes('thread/settings/update').length > 0;
      };
      await applySelection(session, 'approval_policy', 'never');
      await Array.fromAsync(startTurn(session).outputs);
      assert.equal(peer.state.approval, 'never');
      await session.close(closeInput);
      await peer.dispose();
      assert.equal(peer.state.approval, 'on-request');
      assert.deepEqual(peer.diagnostics.filter(({ reasonCode }) => reasonCode.startsWith('codex_settings_')).map(({ reasonCode }) => reasonCode),
        ['codex_settings_restore_unconfirmed']);
    });

    for (const order of ['close first', 'dispose first', 'after close', 'after dispose', 'pipe error'] as const) {
      test(`${label} approval reply leaves its native write owned (${order})`, async (t) => {
        const peer = await lifecyclePeer(t, api, release);
        const session = await peer.open();
        const written = Promise.withResolvers<void>();
        const releaseWrite = Promise.withResolvers<void>();
        const joinAfter = order.startsWith('after');
        peer.state.hook = (message, native) => {
          if (isCodexAppServerRequest(message) && message.method === 'turn/start') {
            acknowledgeTurn(message, native, true);
            return true;
          }
          if (isCodexAppServerRequest(message) && message.method === 'turn/interrupt' && joinAfter) {
            void releaseWrite.promise.then(() => {
              native.push({ id: message.id, result: {} });
              completeTurn(native);
            });
            return true;
          }
          if (!('method' in message) && message.id === recording.approval.id) {
            written.resolve();
            return releaseWrite.promise;
          }
          return false;
        };
        const execution = startTurn(session);
        const events = await readEventsUntil(execution.outputs, (event) => event.type === 'request.opened', 'the native approval');
        const opened = events.at(-1);
        assert.ok(opened?.type === 'request.opened');
        const request = opened.payload.request;
        assert.equal(request.requestKind, 'approval');
        const option = request.options.find(({ optionId }) => optionId === 'accept');
        assert.ok(option);
        const stop = new AbortController();
        const first = order === 'after close' ? settle(session.close(closeInput)) : order === 'after dispose' ? settle(peer.dispose()) : undefined;
        const work = settle(execution.resolveRequest({
          resolution: { requestId: request.requestId, requestKind: 'approval', disposition: 'selected', optionId: option.optionId }, signal: stop.signal,
        }));
        if (!joinAfter) await settleWithin(written.promise, 'the native reply write');
        if (order === 'pipe error') {
          releaseWrite.reject(Object.assign(new Error('pipe closed'), { code: 'EPIPE' }));
          assert.equal((await work).value?.status, 'delivery_uncertain');
          assert.deepEqual(peer.reports(recording.approval.method), []);
          return;
        }
        const closing = first ?? (order === 'close first' ? settle(session.close(closeInput)) : settle(peer.dispose()));
        stop.abort();
        try {
          const ready = await settleWithin(work, 'reply caller to leave before releasing the pipe', PUBLIC_WAIT_MS);
          if (!joinAfter) assert.equal(ready.value?.status, 'delivery_uncertain');
          else assert.ok(ready.error instanceof Error || ready.value?.status === 'delivery_uncertain');
        } finally {
          releaseWrite.resolve();
        }
        await closing;
        if (order === 'close first') await peer.dispose();
        if (order === 'dispose first') await settle(session.close(closeInput));
      });
    }
  }
}
