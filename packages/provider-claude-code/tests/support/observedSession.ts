// ------------------------------------------------------------------------------------------------
//                observedSession.ts - A session over the real SDK and a scripted `claude`, every read it makes observed in order
// ------------------------------------------------------------------------------------------------
// The direct driver (tests/support/realPeer.ts) with its home, Claude's directory, its managed directory and the session's folder
// under the observed root (observedReads.ts), so each read Claude's configuration takes is traced. Claude answers each report read's
// two control requests (settings, then status) only when the test opens its gate, once the reads before it are quiet, so every
// pass starts at the same point in every run: the opening's and a reload's, whose gates the test opens (or never does); before the
// prompt nothing has changed since the opening, so no read runs. After the prompt Claude waits for `arm`, writes its init and goes
// on with the test's `tail`.

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { ClaudeCodeProviderOptions } from '@agen-ai/provider-claude-code/node';

import { PLACEHOLDER } from './ambientTurns.js';
import { temporaryDirectory } from './harness.js';
import { TEXT } from './learning.js';
import type { observeReads } from './observedReads.js';
import { controlsIn, INITIALIZE, openRealPeer, PEER_SESSION, peerUuid, until, userFramesIn, type ScriptedClaudeCodePeerStep } from './realPeer.js';

type Observed = Awaited<ReturnType<typeof observeReads>>;

export const OBSERVED_VALUE = 'test-value-0320-reload-env';
export const SAID = `said ${OBSERVED_VALUE} and westward`;
export const MASKED = `said ${PLACEHOLDER} and westward`;
export const INIT = { type: 'system', subtype: 'init', model: 'claude-opus-5', permissionMode: 'default', session_id: PEER_SESSION, uuid: peerUuid(31_000) };

/** An output as a trace shows it: its kind and event type, and whether it carries the test's sentence masked or shown. */
export function shownOutput(output: AgentProviderOutput): string {
  const text = JSON.stringify(output);
  const event = output.kind === 'event' ? ` ${(output as { event: { type: string } }).event.type}` : '';
  return `${output.kind}${event}${text.includes(MASKED) ? ' masked' : ''}${text.includes(OBSERVED_VALUE) ? ' SHOWN' : ''}`;
}

type Replies = (read: string) => ScriptedClaudeCodePeerStep[];

/** Both reload requests are unanswered at close. Watch their original promises without adding an await to either method. */
export function observeReportClose() {
  const rejected: string[] = [];
  // getSettings is present at runtime but absent from the SDK's Query declarations.
  const watch = (query: { getSettings?: () => Promise<unknown>; mcpServerStatus: () => Promise<unknown> }) => {
    for (const method of ['getSettings', 'mcpServerStatus'] as const) {
      const call = query[method];
      assert.ok(call, method);
      query[method] = () => {
        const pending = call.call(query);
        void pending.catch(() => { rejected.push(method); });
        return pending;
      };
    }
  };
  const sdk: NonNullable<ClaudeCodeProviderOptions['sdk']> = async () => {
    const real = await import('@anthropic-ai/claude-agent-sdk');
    return { ...real, async startup(params) {
      const warm = await real.startup(params);
      const start = warm.query.bind(warm);
      warm.query = (prompt) => {
        const query = start(prompt);
        watch(query);
        return query;
      };
      return warm;
    } };
  };
  return { sdk, settingsFirst() {
    assert.deepEqual([...rejected].sort(), ['getSettings', 'mcpServerStatus'], 'both outstanding reload requests rejected');
    return rejected[0] === 'getSettings';
  } };
}

export async function observedSession(t: TestContext, observe: Observed, root: string, settings: Readonly<{
  /**
   * What Claude does after its init: `gate` is a path the test creates to let it go on, and `replies` a report read's two answers,
   * each behind its gate (a reload's, which the test opens with `replied`, or never).
   */
  tail: (gate: (name: string) => string, replies: Replies) => readonly ScriptedClaudeCodePeerStep[];
  termGrace?: number;
  options?: Partial<ClaudeCodeProviderOptions>;
}>) {
  const gates = await temporaryDirectory(t);
  const gate = (name: string) => join(gates, name);
  const replies: Replies = (read) =>
    [{ awaitPath: gate(`${read}-settings`) }, { respond: 'get_settings' }, { awaitPath: gate(`${read}-status`) }, { respond: 'mcp_status' }];
  const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, ...settings.termGrace ? { termGrace: settings.termGrace } : {}, steps: [
    ...replies('opening'), { awaitUser: 'observed-prompt' }, { awaitPath: gate('arm') }, { write: INIT }, ...settings.tail(gate, replies),
  ] }, { ...settings.options, env: { HOME: root, CLAUDE_CONFIG_DIR: join(root, '.claude'), CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(root, 'managed'),
    ...settings.options?.env } }, true);
  let asked = 0;
  /** The next report read: once its requests reach Claude and its first pass is quiet, its settings reply, then its status reply. */
  const replied = async (read: string) => {
    asked += 1;
    await until(async () => controlsIn(await peer.traffic(), 'get_settings').length >= asked);
    await observe.quiet();
    // Each wait for the pass a reply starts is armed before the gate exists: Claude may reply, and the pass run, before the write returns.
    for (const reply of ['settings', 'status']) {
      observe.step(`${read}: Claude's ${reply} reply`);
      const called = observe.called();
      await writeFile(gate(`${read}-${reply}`), '');
      await called;
      await observe.quiet();
    }
  };
  const opening = peer.session('observed-session', join(root, 'work'));
  await replied('opening');
  const session = await opening;
  observe.step('the turn starts');
  const execution = session.startTurn({ turnId: parseAgentTurnId('turn-observed'), interactionMode: 'default', parts: TEXT } as never);
  return {
    peer, session, execution,
    /** Once a reader has taken the turn's first output (the turn enters there): its prompt has reached Claude. */
    prompted: async () => {
      await until(async () => userFramesIn(await peer.traffic()).length === 1);
      await observe.quiet();
    },
    open: async (name: string) => { await writeFile(gate(name), ''); },
    /** A later read's replies (one `reads` names), once its requests reach Claude. */
    replied,
  };
}
