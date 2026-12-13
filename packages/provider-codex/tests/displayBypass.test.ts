// ------------------------------------------------------------------------------------------------
//                displayBypass.test.ts - Every Codex text field passes the display policy exactly once, never with the key - Dependencies: displayTurn
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import {
  DISPLAY_API_KEY,
  DISPLAY_FIELDS,
  DISPLAY_TURN,
  NATIVE_TEXT_TOKEN,
  REQUEST_TURNS,
  publishDisplayTurn,
  publishedStrings,
  shownText,
} from './support/displayTurn.js';

const TOKENS = /⟦([a-z_]+):(\d)⟧/gu;
const STRUCTURAL_LABELS = new Set(['mcp_server', 'mcp_tool', 'dynamic_tool', 'hook_event', 'elicitation_server']);
const policyPasses = (field: string): number => STRUCTURAL_LABELS.has(field) ? 0 : 1;

/**
 * Counts each time it sees a traced Codex text. It keeps the text's length, so a second pass is not
 * clipped by a field's bound and shows as a count of two; a bypass shows as zero.
 */
const countingPolicy: ProviderDisplayPolicy = (value, { kind }) => (kind === 'identity'
  ? value
  : value.replace(TOKENS, (token, _field: string, count: string) => token.replace(`:${count}⟧`, `:${Number(count) + 1}⟧`)));
const identityPolicy: ProviderDisplayPolicy = (value) => value;

const traced = (strings: readonly string[]) => strings.filter((text) => NATIVE_TEXT_TOKEN.test(text));
/** Published text in which some composed Codex field was not seen exactly once. */
const notSeenOnce = (strings: readonly string[]) => traced(strings).filter((text) =>
  [...text.matchAll(TOKENS)].some(([, field, count]) => Number(count) !== policyPasses(field!)));
/** Published text that skipped the replacement of the key Codex was given. */
const quotingKey = (strings: readonly string[]) => strings.filter((text) => text.includes(DISPLAY_API_KEY));
/** The request text the Agent Protocol has a place for, by request family. */
const REQUEST_TEXT: Readonly<Record<string, readonly string[]>> = {
  approval: ['approval_reason'],
  question: ['question_text', 'option_label'],
  elicitation: ['elicitation_server', 'elicitation_message', 'elicitation_field', 'elicitation_field_description'],
};

test('every Codex text field a member sees passes the display policy exactly once, then only its protocol bounds', async () => {
  const shown = publishedStrings(await publishDisplayTurn(DISPLAY_TURN, countingPolicy));
  const missing = DISPLAY_FIELDS.filter(({ name, canonical }) => {
    const once = shownText(name, policyPasses(name));
    return !shown.includes(canonical ? once.trim() : once);
  });
  assert.deepEqual(missing.map(({ name }) => name), []);
  assert.deepEqual(notSeenOnce(shown), []);
  assert.deepEqual(quotingKey(shown), []);
});

test('without a policy, or with one that changes nothing, Codex text is published as Codex wrote it but for the key', async () => {
  const raw = publishedStrings(await publishDisplayTurn(DISPLAY_TURN, undefined));
  const missing = DISPLAY_FIELDS.filter(({ name, canonical }) => !raw.includes(canonical ? shownText(name).trim() : shownText(name)));
  assert.deepEqual(missing.map(({ name }) => name), []);
  assert.deepEqual(quotingKey(raw), []);
  const unchanged = publishedStrings(await publishDisplayTurn(DISPLAY_TURN, identityPolicy));
  assert.deepEqual(traced(unchanged), traced(raw));
  assert.deepEqual(quotingKey(unchanged), []);
});

for (const [family, names] of Object.entries(REQUEST_TEXT)) {
  test(`${family} request text passes the display policy exactly once and is otherwise Codex's own but for the key`, async () => {
    const turn = REQUEST_TURNS[family];
    assert.ok(turn);
    const shown = publishedStrings(await publishDisplayTurn(turn, countingPolicy));
    assert.deepEqual(names.filter((name) => !shown.some((text) => text.includes(shownText(name, policyPasses(name)).trim()))), []);
    assert.deepEqual(notSeenOnce(shown), []);
    assert.deepEqual(quotingKey(shown), []);
    const raw = publishedStrings(await publishDisplayTurn(turn, undefined));
    assert.deepEqual(names.filter((name) => !raw.some((text) => text.includes(shownText(name).trim()))), []);
    assert.deepEqual(quotingKey(raw), []);
    assert.deepEqual(traced(publishedStrings(await publishDisplayTurn(turn, identityPolicy))), traced(raw));
  });
}
