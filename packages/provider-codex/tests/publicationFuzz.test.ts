// ------------------------------------------------------------------------------------------------
//                publicationFuzz.test.ts - Credential-shaped Codex text never reaches a member under a display policy - Dependencies: fixesPublicationFuzz, provider-kit testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createPublicationFuzzInjector, PUBLICATION_FUZZ_SECRETS } from '@agen-ai/provider-kit/testing';

import type { CodexJsonValue } from '../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION, CODEX_RECORDED_TURNS, type CodexRecordedTurnName } from '../src/testing/index.js';
import { displayData } from './support/credentialDifferential.js';
import {
  assertUnpublished,
  CHOSEN,
  DISPLAY,
  FILE_CHANGE_PATHS,
  inject,
  injectIdentities,
  injectTurn,
  offered,
  publishTurn,
  WITH_COLLABORATION_TOOLS,
  WITH_FILE_CHANGE_PATHS,
  type Injection,
} from './support/fixesPublicationFuzz.js';

const TURNS = ['native-subagent-turn', 'file-change-turn'] as const satisfies readonly CodexRecordedTurnName[];
const MODEL_LIST = CODEX_EFFECTIVE_CONFIGURATION.modelList as unknown as CodexJsonValue;
/** Items whose `text` their stream publishes, beyond what its pieces gave. */
const STREAMED_TEXT_ITEMS: ReadonlySet<unknown> = new Set(['agentMessage', 'plan']);
const injected = ({ key, holder }: Injection) => (key === 'text' && STREAMED_TEXT_ITEMS.has(holder) ? `${String(holder)}.text` : key);

test('the display policy guards text and native identities still route requests verbatim', { timeout: 120_000 }, async () => {
  for (const secret of PUBLICATION_FUZZ_SECRETS) {
    for (const name of TURNS) {
      // The first pass keeps Codex's collaboration tool names, so the spawn mapper reads its prompt; the second shows them.
      for (const roles of name === 'native-subagent-turn' ? [DISPLAY, WITH_COLLABORATION_TOOLS] : [DISPLAY]) {
        const where = `${name}${roles === WITH_COLLABORATION_TOOLS ? ' with injected collaboration tool names' : ''}`;
        const next = createPublicationFuzzInjector(secret);
        const turn = injectTurn(CODEX_RECORDED_TURNS[name], roles, next.text);
        const modelList = inject(MODEL_LIST, roles, next.text);
        const declared = roles === WITH_COLLABORATION_TOOLS ? [secret.marker] : [];
        const published = await publishTurn(turn, CHOSEN[name], modelList, true, declared);
        assert.equal(published.failure, undefined, where);
        assert.equal(published.events.at(-1)?.type, 'turn.completed', where);
        assertUnpublished(published.surfaces, secret, where);
        assert.deepEqual(published.answers, [{ id: turn.approval!.id, result: { decision: offered(turn, CHOSEN[name]) } }], where);
      }
      const native = injectIdentities(CODEX_RECORDED_TURNS[name], createPublicationFuzzInjector(secret).identity);
      const guarded = await publishTurn(native, CHOSEN[name], MODEL_LIST, false, [secret.marker]);
      assert.equal(guarded.failure, undefined, name);
      assert.equal(guarded.events.at(-1)?.type, 'turn.completed', name);
      const opened = guarded.events.find((event) => event.type === 'request.opened');
      assert.equal(opened?.providerRefs?.itemId, native.approval?.params?.itemId);
      assertUnpublished(Object.fromEntries(Object.entries(guarded.surfaces).map(([key, value]) => [key, displayData(value)])),
        secret, `${name} with declared secret values in its identities`);
      assert.deepEqual(guarded.answers, [{ id: native.approval!.id, result: { decision: offered(native, CHOSEN[name]) } }], name);
    }
  }
});

test('a credential-shaped file-change path never reaches a member', { timeout: 60_000 }, async (t) => {
  for (const secret of PUBLICATION_FUZZ_SECRETS) {
    const turn = injectTurn(CODEX_RECORDED_TURNS['file-change-turn'], FILE_CHANGE_PATHS, createPublicationFuzzInjector(secret).text);
    const published = await publishTurn(turn, CHOSEN['file-change-turn'], MODEL_LIST, true);
    const commentary = published.events.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'assistant_message');
    assert.ok(commentary, `${secret.kind}: the turn reached the file change`);
    assertUnpublished(published.surfaces, secret, 'file-change-turn');
    t.diagnostic(`${secret.kind}: ${published.failure instanceof Error ? `turn failed (${published.failure.message})` : 'turn completed'}`);
  }
});

test('without a display policy, Codex text is published as Codex wrote it', async () => {
  const secret = PUBLICATION_FUZZ_SECRETS.find(({ kind }) => kind === 'API key')!;
  const keys = new Set<string>();
  const shown = new Set<string>();
  const surfaces = new Map<string, string>();
  for (const name of TURNS) {
    const injections: Injection[] = [];
    const next = createPublicationFuzzInjector(secret).text;
    const turn = injectTurn(CODEX_RECORDED_TURNS[name], WITH_FILE_CHANGE_PATHS, next, injections);
    const modelList = inject(MODEL_LIST, DISPLAY, next, injections);
    const published = await publishTurn(turn, CHOSEN[name], modelList, false);
    assert.equal(published.events.at(-1)?.type, 'turn.completed', name);
    const text = JSON.stringify(published.surfaces);
    for (const injection of injections) {
      keys.add(injected(injection));
      // Injected values are numbered: `…n2` must not count where `…n25` was shown.
      if (new RegExp(`${injection.value}(?!\\d)`, 'u').test(text)) shown.add(injected(injection));
    }
    for (const [surface, value] of Object.entries(published.surfaces)) {
      surfaces.set(surface, `${surfaces.get(surface) ?? ''}${JSON.stringify(value)}`);
    }
  }
  // No member sees a subagent's role, path, spawn source or parent thread, MCP arguments, function output, a hook's
  // source path or any other `text` field (user messages, hook fragments, MCP results, goals), even unredacted.
  assert.deepEqual([...keys].filter((key) => !shown.has(key)).sort(), [
    'agentPath', 'agentRole', 'agent_nickname', 'agent_role', 'output', 'parentThreadId', 'parent_thread_id', 'query', 'sourcePath', 'text',
  ]);
  assert.ok(shown.has('agentMessage.text'));
  for (const [surface, text] of surfaces) assert.ok(text.includes(secret.marker), `Codex's text reached the ${surface}`);
});
