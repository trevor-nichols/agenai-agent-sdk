// ------------------------------------------------------------------------------------------------
//                closeReentry.test.ts - Close asked again with other inputs, its put-back held to every fate: the outcomes the provider returns (item 7, Codex's review 41 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentProviderConversationId, parseAgentSessionId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSelectedConfiguration } from './support/harness.js';
import { settle } from './support/interruptibleTurn.js';
import { RECORDED, SESSION_PATH, selection } from './support/lifecycleScene.js';

const nativeFetch = globalThis.fetch;
const putBack = (url: unknown, init: RequestInit | undefined) => new URL(String(url)).pathname === `${SESSION_PATH}/agent` && init?.method === 'POST'
  && (JSON.parse(String(init.body)) as { agent?: string }).agent === 'build';

/** How OpenCode, alive throughout, settles close's put-back: as it does, by refusing it, by an exchange that fails, or never. */
type Fate = 'answered' | 'refused' | 'rejected' | 'never';
/** Close asked again while the first runs: as it was, for another reason, with a signal, with a signal already aborted, or by disposal. */
type Again = 'same' | 'reason' | 'signal' | 'aborted' | 'disposal';
const FATES: readonly Fate[] = ['answered', 'refused', 'rejected', 'never'];
const AGAIN: readonly Again[] = ['same', 'reason', 'signal', 'aborted', 'disposal'];

/**
 * What close owes once OpenCode settled its put-back, or never did: the outcome every close of the attempt returns. An
 * exchange that failed with OpenCode still up settles nothing (item 7): only its answer or its exit would.
 */
const OWED: Readonly<Record<Fate, string>> = { answered: 'closed', refused: 'closed', rejected: 'opencode_close_deadline_exceeded', never: 'opencode_close_deadline_exceeded' };

test('close asked again with another reason, a signal or one already aborted, or by disposal, joins the first: every call returns the outcome the '
  + 'provider owes for its put-back, answered, refused, failed or never answered, and OpenCode sees one put-back', { timeout: 300_000 }, async () => {
  const results: string[] = [];
  for (const fate of FATES) {
    for (const again of AGAIN) {
      const held = Promise.withResolvers<void>();
      const sent: string[] = [];
      const warnings: string[] = [];
      const harness = await createOpenCodeHarness(RECORDED as never, { native: true, options: {
        limits: { serverStartTimeoutMs: 600, requestTimeoutMs: 2_000, terminationGraceMs: 100 },
        onDiagnostic(entry) { if (/not_restored|unconfirmed|restored_late/u.test(entry.reasonCode)) warnings.push(entry.reasonCode); },
        async fetch(url, init) {
          if (!putBack(url, init) || !sent.push(fate)) return nativeFetch(url, init);
          if (fate === 'refused') return new Response(JSON.stringify({ _tag: 'InvalidRequestError' }), { status: 400 });
          if (fate === 'rejected') {
            // The exchange fails with OpenCode up, which applies the put-back only later: no answer, so nothing settled.
            void held.promise.then(() => nativeFetch(url, init)).then((response) => response.arrayBuffer()).catch(() => undefined);
            throw new TypeError('fetch failed');
          }
          if (fate === 'never') await held.promise;
          return nativeFetch(url, init);
        },
      } });
      try {
        const resume = (harness.instance.adapter.resumption as { resumeSession: (context: never) => Promise<AgentProviderSession> }).resumeSession;
        const session = await resume({ sessionId: parseAgentSessionId(`opencode-reentry-${fate}-${again}`), workingDirectory: harness.workspace,
          configuration: openCodeSelectedConfiguration(), binding: { conversationId: parseAgentProviderConversationId(OPENCODE_TEST_SESSION) } } as never);
        assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
        const first = settle(session.close({ reason: 'idle' }));
        const second = again === 'disposal' ? undefined : settle(session.close({ reason: again === 'reason' ? 'shutdown' : 'idle',
          ...(again === 'signal' ? { signal: new AbortController().signal } : again === 'aborted' ? { signal: AbortSignal.abort() } : {}) } as never));
        const disposed = again === 'disposal' ? settle(harness.instance.dispose()) : undefined;
        const outcomes = await Promise.all([first, ...(second ? [second] : [])]);
        const disposal = disposed ? await disposed : undefined;
        held.resolve();
        results.push(JSON.stringify({ fate, again, outcomes, writes: sent.length, ...(disposal ? { disposal } : {}) }));
        assert.deepEqual({ outcomes, writes: sent.length }, { outcomes: outcomes.map(() => OWED[fate]), writes: 1 }, `${fate}, ${again}`);
        // Disposal waits past close's deadline, within its own: only a put-back OpenCode has not answered outlasts it.
        if (disposal) assert.equal(disposal, fate === 'never' || fate === 'rejected' ? 'opencode_instance_dispose_deadline_exceeded' : 'closed', `${fate}, ${again}: disposal`);
        assert.ok(warnings.filter((code) => code !== 'opencode_setting_unconfirmed').length <= 1, `${fate}, ${again}: one outcome reported (${warnings})`);
      } finally {
        held.resolve();
        await harness.dispose().catch(() => undefined);
      }
    }
  }
  assert.equal(results.length, FATES.length * AGAIN.length);
});
