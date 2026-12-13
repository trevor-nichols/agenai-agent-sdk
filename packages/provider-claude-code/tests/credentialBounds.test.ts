// ------------------------------------------------------------------------------------------------
//                credentialBounds.test.ts - A bounded or trimmed field is settled whole, then fitted (D56, checklist 6)
// ------------------------------------------------------------------------------------------------
// D56 runs over the complete native value (view (a) ends where the value really ends), and the bound cuts
// the published text only between units, a placeholder being one unit, so the field is a prefix of the
// full value's published form and its size is checked on what is published. Against the reference
// oracle: every bounded display role in every form, a composed field and a provider field of its own (an
// MCP form's untitled key label), half B's three reproductions through the provider, the backstop that
// judges whole credentials only, and a policy projection published whole or left out. The fitter's five
// postconditions are property-tested in tests/credentialFit.test.ts.

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentRequest } from '@agen-ai/agent-protocol';

import { createClaudeCodeCredentialGuard } from '../src/node/credentials.js';
import { CLAUDE_CODE_DISPLAY_FIELDS, createClaudeCodeDisplayPolicy, displayText, withClaudeCodeDisplayPolicy, type ClaudeCodeTextField } from '../src/node/displayText.js';
import { claudeCodeProviderText, claudeCodeSettledText, fitClaudeCodePublished, joinClaudeCodePublished } from '../src/node/fit.js';
import { claudeCodeDeclaredSecret } from '../src/node/credentialVariables.js';
import { expectedFit, expectedUnits, providerUnits } from './support/credentialOracle.js';
import { approve, runTestTurn } from './support/harness.js';
import { mutate, withFixture } from './support/requestsFixtures.js';
import { CREDENTIAL, ORDINARY, PLACEHOLDER } from './support/routes.js';

/** The key with a second protected value nested in it (its 14th to 25th characters). */
const NESTED = 'FAKE-PLANTED';
/** Credentials under 20 characters: a replaced run can be shorter than the placeholder. */
const SHORT = ['FAKE-8ch', 'FAKE-0000-pw', 'tok-FAKE-0000-16'];

const bounded = Object.entries(CLAUDE_CODE_DISPLAY_FIELDS).flatMap(([field, rule]) => (rule === null ? [] : [[field as ClaudeCodeTextField, ...rule] as const]));
/** A display role's field as the oracle publishes it: the whole value settled, then fitted. */
const expectedDisplay = (values: readonly string[], raw: string, form: string, maximum: number, unit: 'utf16' | 'utf8' = 'utf16') =>
  expectedFit(expectedUnits(values, raw), maximum, form === 'free' ? 'none' : 'both', unit);

test('every bounded display role, in each form, is the whole value\'s settlement fitted between units, within its bound', () => {
  assert.ok(bounded.some(([, , form]) => form === 'trimmed') && bounded.some(([, , form]) => form === 'whole') && bounded.some(([, , form]) => form === 'free'));
  let straddling = 0;
  for (const values of [[CREDENTIAL, NESTED], ...SHORT.map((value) => [value])]) {
    const target = values[0]!;
    const policy = createClaudeCodeDisplayPolicy(undefined, createClaudeCodeCredentialGuard(values.map(claudeCodeDeclaredSecret))!);
    for (const [field, limit, form, unit = 'utf16'] of bounded) {
      const maximum = unit === 'utf8' ? 4_000 : limit;
      const lead = form === 'whole' ? '' : '  ';
      for (let length = 1; length <= target.length; length += 1) {
        // Past the bound: nothing, one or five more characters of the key, or the whole key; then diverging text, an
        // ending inside the key, or whitespace that the canonical forms drop.
        for (const extra of [0, 1, 5, target.length]) {
          for (const tail of [`#${'y'.repeat(20)}`, '', ` and more text after the bound${'y'.repeat(20)}`]) {
            for (const value of [target, ORDINARY]) {
              const raw = `${lead}${'x'.repeat(maximum - length)}${value.slice(0, Math.min(value.length, length + extra))}${tail}`;
              const shown = withClaudeCodeDisplayPolicy(policy, () => displayText(raw, field, maximum))?.text;
              const expected = expectedDisplay(value === target ? values : [], raw, form, maximum, unit);
              assert.equal(shown, expected || undefined, `${target} ${field} ${form} ${length}+${extra} ${JSON.stringify(tail.slice(0, 4))}`);
              assert.ok((shown ?? '').length <= maximum, `${field} within its bound`);
              if (value === target && !shown?.endsWith(PLACEHOLDER) && expectedDisplay(values, raw, form, maximum + PLACEHOLDER.length).endsWith(PLACEHOLDER)) straddling += 1;
            }
          }
        }
      }
    }
  }
  assert.ok(straddling > 0, 'some placeholders cross the bound and are left out whole');
});

test('a composed field settles each part whole, joins them with the provider\'s text and fits the result, a policy\'s projection whole', { timeout: 30_000 }, async (t) => {
  // native-turn's Bash approval: Claude's description leaves 29 characters for its decision reason.
  const [description, reason] = ['x'.repeat(970), `${CREDENTIAL.slice(0, 40)}#tail`];
  const fixture = mutate('native-turn', ({ events }) => {
    const options = events[35]!.options;
    Object.assign(options, { description, decisionReason: reason });
    delete options.blockedPath;
  });
  for (const displayPolicy of [undefined, (value: string) => value]) {
    const { session } = await withFixture(t, fixture, { credentials: { apiKey: CREDENTIAL }, extraSecretValues: [NESTED], ...(displayPolicy ? { displayPolicy } : {}) });
    const turn = await runTestTurn(session as never, 'Run it.', approve('allow-once'));
    const request = turn.requests.find((entry) => entry.requestKind === 'approval' && entry.subject.kind === 'command');
    assert.ok(request?.requestKind === 'approval' && request.subject.kind === 'command');
    const joined = [...providerUnits(description), ...providerUnits('\n'), ...expectedUnits([CREDENTIAL, NESTED], reason)];
    // The reason's own projection no longer fits whole after the description, so it is left out.
    assert.equal(request.subject.description, displayPolicy ? description : expectedFit(joined, 1_000, 'end'));
    await session.close({ reason: 'shutdown' });
  }
});

test('an MCP form\'s untitled key is a structural value: its label is the key byte for byte, or the fixed label when it does not fit', { timeout: 30_000 }, async (t) => {
  // A property name is structural (checklist 6): never the guard's text rules, so a credential inside it passes as written.
  for (const key of [`${'k'.repeat(150)}${CREDENTIAL.slice(0, 21)}#more`, `${'k'.repeat(164)}${CREDENTIAL}!`, `${'k'.repeat(190)}${CREDENTIAL}`]) {
    const fixture = mutate('mcp', ({ events }) => {
      events.find((event) => event.kind === 'elicitation')!.request.requestedSchema = { type: 'object', properties: { [key]: { type: 'string' } } };
    });
    const { session } = await withFixture(t, fixture, { credentials: { apiKey: CREDENTIAL }, extraSecretValues: [NESTED] });
    const turn = await runTestTurn(session as never, 'Use MCP.', (request: AgentRequest) => request.requestKind === 'approval' ? approve('allow-once')(request)
      : { requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled' } as never);
    const form = turn.requests.find((request) => request.requestKind === 'elicitation') as Extract<AgentRequest, { requestKind: 'elicitation' }>;
    assert.equal(form.fields[0]!.label, key.length <= 200 ? key : 'Field 1', `${key.length} characters`);
    await session.close({ reason: 'shutdown' });
  }
});

/** A turn's requests with the given options; it must settle, so no field outgrew its bound. */
async function settledTurn(t: Parameters<typeof withFixture>[0], fixture: Parameters<typeof withFixture>[1], options: Parameters<typeof withFixture>[2]) {
  const { session } = await withFixture(t, fixture, options);
  const turn = await runTestTurn(session as never, 'Run it.', (request: AgentRequest) => request.requestKind === 'approval'
    ? approve('allow-once')(request) : { requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled' } as never);
  await session.close({ reason: 'shutdown' });
  assert.equal(turn.events.at(-1)?.type, 'turn.completed');
  return turn;
}

test('a short inherited credential near a 1,000-character description\'s bound: the prompt opens, within its bound', { timeout: 30_000 }, async (t) => {
  const description = `${'x'.repeat(992)} FAKE-0 and more text after the bound`;
  const fixture = mutate('native-turn', ({ events }) => { events[104]!.options.description = description; });
  const turn = await settledTurn(t, fixture, { env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME!, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR!, AZURE_PASSWORD: 'FAKE-0000-pw' } });
  const request = turn.requests.find((entry) => entry.requestKind === 'approval' && entry.subject.kind === 'command'
    && entry.subject.description?.startsWith('x'));
  assert.ok(request?.requestKind === 'approval' && request.subject.kind === 'command');
  assert.equal(request.subject.description, expectedDisplay(['FAKE-0000-pw'], description, 'trimmed', 1_000));
  assert.ok(request.subject.description!.length <= 1_000);
});

test('a trimmed start equal to a credential\'s suffix is not the value\'s start: the label is published whole, within its bound', { timeout: 30_000 }, async (t) => {
  const displayName = ` -0000-16${'y'.repeat(112)}`;
  const fixture = mutate('native-turn', ({ events }) => { events[104]!.options.displayName = displayName; });
  const turn = await settledTurn(t, fixture, { extraSecretValues: ['tok-FAKE-0000-16'] });
  assert.ok(JSON.stringify(turn.events).includes(JSON.stringify(displayName.trim())), 'the label is published as Claude wrote it, trimmed');
});

test('a composed question label near its 200-character bound is the question settled whole and fitted', { timeout: 30_000 }, async (t) => {
  const question = `${'q'.repeat(192)} FAKE-0 more of the question`;
  const fixture = mutate('questions', ({ events }) => { events[49]!.input.questions[0].question = question; });
  const turn = await settledTurn(t, fixture, { extraSecretValues: ['FAKE-0000-pw'] });
  const form = turn.requests.find((request) => request.requestKind === 'elicitation') as Extract<AgentRequest, { requestKind: 'elicitation' }>;
  assert.equal(form.fields[0]!.label, expectedFit(expectedUnits(['FAKE-0000-pw'], question), 200, 'end'));
  assert.ok(form.fields[0]!.label.length <= 200);
});

test('the publication backstop knows fitted text by its type: whole credentials only, never across a span, and raw text settled whole', () => {
  const guard = createClaudeCodeCredentialGuard(['FAKE-8cq', 'tok-FAKE-0000-16', '[REDACTED]x'].map(claudeCodeDeclaredSecret))!;
  const fitted = (text: string) => fitClaudeCodePublished(claudeCodeProviderText(text), Number.POSITIVE_INFINITY).fitted;
  // A trimmed start equal to a key's suffix, a derived path starting with one, a pending prefix at the end: all fitted already.
  const texts = { label: `-0000-16${'y'.repeat(112)}`, path: 'FAKE-0000-16/notes.txt', tail: `${'x'.repeat(90)} tok-FAKE-` };
  assert.deepEqual(guard.replaceData({ label: fitted(texts.label), path: fitted(texts.path), tail: fitted(texts.tail) }, 'published'), texts);
  // A whole 8-character key ending a 100-character fitted value: fitted back between units, the placeholder whole or left out.
  assert.deepEqual(guard.replaceData({ text: fitted(`${'x'.repeat(92)}FAKE-8cq`) }, 'published'), { text: 'x'.repeat(92) });
  assert.deepEqual(guard.replaceData({ text: fitted(`${'x'.repeat(80)}FAKE-8cq${'z'.repeat(12)}`) }, 'published'), { text: `${'x'.repeat(80)}${PLACEHOLDER}${'z'.repeat(10)}` });
  // No match into or across a span: a placeholder followed by `x` is not the credential `[REDACTED]x`.
  const spanned = fitClaudeCodePublished(joinClaudeCodePublished(claudeCodeProviderText('a '), claudeCodeSettledText([{ text: PLACEHOLDER, placeholder: true }]),
    claudeCodeProviderText('x b')), Number.POSITIVE_INFINITY).fitted;
  assert.equal(guard.replaceData({ text: spanned }, 'published').text, spanned.text);
  // A raw string that never passed the fitter is never treated as fitted: it is settled whole, every D56 rule applied.
  assert.deepEqual(guard.replaceData({ label: `-0000-16${'w'.repeat(112)}` }, 'published'), { label: `${PLACEHOLDER}${'w'.repeat(110)}` });
  // The application's own identifiers are never altered, even holding a whole credential.
  assert.deepEqual(guard.replaceData({ sessionId: 'session-FAKE-8cq', turnId: 'turn-FAKE-8cq' }, 'published'), { sessionId: 'session-FAKE-8cq', turnId: 'turn-FAKE-8cq' });
  // Raw native data keeps every D56 rule.
  assert.deepEqual(guard.replaceData({ label: '-0000-16yyyy' }), { label: `${PLACEHOLDER}yyyy` });
});

test('an error whose credential sits only in a non-enumerable cause, an aggregate\'s errors or a cycle is replaced', () => {
  const guard = createClaudeCodeCredentialGuard([claudeCodeDeclaredSecret(CREDENTIAL)])!;
  const error = new Error('Claude Code failed.', { cause: new Error(`upstream said ${CREDENTIAL}`) });
  const safe = guard.protectError(error) as Error & { cause: Error };
  assert.notEqual(safe, error);
  assert.equal(Object.getOwnPropertyDescriptor(safe, 'cause')?.enumerable, false);
  assert.equal(safe.cause.message, `upstream said ${PLACEHOLDER}`);
  const aggregate = guard.protectError(new AggregateError([new Error(CREDENTIAL)], 'Several failed.')) as Error & { errors: Error[] };
  assert.equal(aggregate.errors[0]!.message, PLACEHOLDER);
  const cyclic = new Error(`cyclic ${CREDENTIAL}`) as Error & { cause?: unknown };
  cyclic.cause = cyclic;
  const safeCyclic = guard.protectError(cyclic) as Error & { cause: unknown };
  assert.equal(safeCyclic.cause, safeCyclic);
  assert.ok(![safe.stack, safe.cause.stack, aggregate.errors[0]!.stack, safeCyclic.stack].some((text) => text?.includes(CREDENTIAL)));
  const textCause = guard.protectError(new Error('Claude Code failed.', { cause: `upstream said ${CREDENTIAL.slice(0, -2)}` })) as Error & { cause: string };
  assert.equal(textCause.cause, `upstream said ${PLACEHOLDER}`, 'a text cause is judged as text, its trailing piece included');
});

test('a policy sees the fitted field once, and its projection is published whole or left out when it no longer fits', () => {
  const policy = createClaudeCodeDisplayPolicy((value) => `» ${value}`, createClaudeCodeCredentialGuard([claudeCodeDeclaredSecret('FAKE-0000-pw')])!);
  const show = (raw: string) => withClaudeCodeDisplayPolicy(policy, () => displayText(raw, 'elicitation.label'))?.text;
  assert.equal(show(`${'x'.repeat(190)}FAKE-0000-pw and more`), undefined);
  assert.equal(show(`${'x'.repeat(150)}FAKE-0000-pw and more`), `» ${'x'.repeat(150)}${PLACEHOLDER} and more`);
});

test('a failure code built from Claude\'s subtype never carries a credential\'s piece: it is the generic code', { timeout: 30_000 }, async (t) => {
  const secret = 'qzxwvutsrqponmlk';
  const fixture = mutate('structured-output', ({ events }) => {
    Object.assign(events.find((event) => event.message?.type === 'result')!.message, { subtype: `error_${secret.slice(0, 8)}`, is_error: true, errors: ['Failed.'] });
  });
  const turn = await settledTurn(t, fixture, { extraSecretValues: [secret] });
  assert.equal((turn.events.at(-1)!.payload as { error?: { code: string } }).error?.code, 'claude_code_result_unrecognized');
  assert.ok(!JSON.stringify(turn.events).includes(secret.slice(0, 8)));
});

test('a report\'s protocol values (an error\'s code and category, a diagnostic\'s reason code) are never altered, its text is', () => {
  const guard = createClaudeCodeCredentialGuard([claudeCodeDeclaredSecret('session')])!;
  const error = Object.assign(new Error('The session was lost.'), { code: 'claude_code_session_unavailable', category: 'session_state' });
  const safe = guard.protectError(error) as Error & { code: string; category: string };
  assert.equal(safe.message, `The ${PLACEHOLDER} was lost.`);
  assert.deepEqual([safe.code, safe.category], ['claude_code_session_unavailable', 'session_state']);
  assert.deepEqual(guard.replaceData({ reasonCode: 'claude_code_session_exited', location: '/tmp/session' }, 'report'),
    { reasonCode: 'claude_code_session_exited', location: `/tmp/${PLACEHOLDER}` });
});
