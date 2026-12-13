// ------------------------------------------------------------------------------------------------
//                requests.test.ts - Every Claude prompt reaches the application and gets Claude's reply
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import type { AgentRequest, AgentRequestResolution } from '@agen-ai/agent-protocol';

import { approve, FAKE_API_KEY, openTestInstance, openTestSession, runTestTurn } from './support/harness.js';
import { mutate, withFixture } from './support/requestsFixtures.js';

const answerQuestions = (values: Record<string, string>) => (request: AgentRequest): AgentRequestResolution | undefined => {
  if (request.requestKind !== 'elicitation') return undefined;
  return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered', answers: request.fields.map((field) => {
    const value = Object.hasOwn(values, field.label) ? values[field.label]! : '';
    return field.kind === 'multi_select'
      // Claude's labels are text: each choice is answered by the local value its option carries.
      ? { fieldId: field.fieldId, kind: 'multi_select', values: value.split(', ').map((label) => field.options.find((option) => option.label === label)?.value ?? label) }
      : { fieldId: field.fieldId, kind: 'single_select', other: value };
  }) as never };
};

type QuestionReply = { behavior: string; updatedInput: { answers: Record<string, string>; annotations?: Record<string, unknown>; questions: unknown[] } };

test('AskUserQuestion answers are keyed by Claude\'s exact question text, __proto__ included', { timeout: 20_000 }, async (t) => {
  const fixture = mutate('questions', ({ events }) => {
    const call = events.find((event) => event.kind === 'can_use_tool')!;
    call.input.questions[0].question = '__proto__';
  });
  const { sdk, session } = await withFixture(t, fixture);
  const turn = await runTestTurn(session as never, 'Ask me.', answerQuestions(Object.fromEntries([['__proto__', 'Teal'], ['Which fruits do you like?', 'Apple, Cherry']])));
  const request = turn.requests[0]!;
  assert.equal(request.requestKind, 'elicitation');
  assert.deepEqual(request.requestKind === 'elicitation' && request.fields.map((field) => [field.kind, field.label, field.required]),
    [['single_select', '__proto__', false], ['multi_select', 'Which fruits do you like?', false]]);
  const reply = sdk.received.permissionReplies[0] as QuestionReply;
  assert.equal(reply.behavior, 'allow');
  assert.ok(Object.hasOwn(reply.updatedInput.answers, '__proto__'));
  assert.equal(reply.updatedInput.answers.__proto__, 'Teal');
  assert.equal(reply.updatedInput.answers['Which fruits do you like?'], 'Apple, Cherry');
  assert.equal(reply.updatedInput.questions.length, 2);
  await session.close({ reason: 'shutdown' });
});

test('questions sharing a text are published and answered with one answer keyed by that text', { timeout: 20_000 }, async (t) => {
  const fixture = mutate('questions', ({ events }) => {
    const call = events.find((event) => event.kind === 'can_use_tool')!;
    call.input.questions[1].question = call.input.questions[0].question;
  });
  const { sdk, session } = await withFixture(t, fixture);
  const turn = await runTestTurn(session as never, 'Ask me.', (request) => request.requestKind === 'elicitation' ? {
    requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered', answers: [
      { fieldId: request.fields[0]!.fieldId, kind: 'single_select', other: 'Teal' },
      { fieldId: request.fields[1]!.fieldId, kind: 'multi_select', values: [(request.fields[1] as unknown as { options: { value: string }[] }).options[2]!.value] },
    ] } as never : undefined);
  assert.equal(turn.requests.length, 1);
  const request = turn.requests[0]!;
  assert.deepEqual(request.requestKind === 'elicitation' && request.fields.map((field) => field.label),
    ['Which color do you prefer?', 'Which color do you prefer?']);
  const reply = sdk.received.permissionReplies[0] as QuestionReply;
  assert.equal(reply.behavior, 'allow');
  assert.deepEqual(reply.updatedInput.answers, { 'Which color do you prefer?': 'Cherry' });
  assert.equal(reply.updatedInput.questions.length, 2);
  await session.close({ reason: 'shutdown' });
});

test('an option\'s preview reaches the application, returns in annotations, and multi-select answers use Claude\'s join', { timeout: 20_000 }, async (t) => {
  const preview = '```\n+-------+\n| Login |\n+-------+\n```';
  const fixture = mutate('questions', ({ events }) => {
    const call = events.find((event) => event.kind === 'can_use_tool')!;
    call.input.questions[0].options[1].preview = preview;
    call.input.questions[1].options[0].label = 'Apple, green';
  });
  const { sdk, session } = await withFixture(t, fixture);
  const turn = await runTestTurn(session as never, 'Ask me.', (request) => {
    if (request.requestKind !== 'elicitation') return undefined;
    const [color, fruits] = request.fields as unknown as { fieldId: string; options: { value: string }[] }[];
    return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered', answers: [
      { fieldId: color!.fieldId, kind: 'single_select', value: color!.options[1]!.value },
      { fieldId: fruits!.fieldId, kind: 'multi_select', values: [fruits!.options[0]!.value, fruits!.options[2]!.value], other: 'Say "kiwi"' },
    ] } as never;
  });
  const fields = turn.requests[0]!.requestKind === 'elicitation' ? turn.requests[0]!.fields as unknown as { options: { label: string; description?: string }[] }[] : [];
  const blue = fields[0]!.options[1] as unknown as { value: string; label: string; description?: string };
  assert.match(blue.value, /^option-[0-9a-f]{16}$/u, 'a label the model wrote is text: its value is a local id');
  assert.deepEqual({ label: blue.label, description: blue.description }, { label: 'Blue', description: `Choose blue\n\n${preview}` });
  const reply = sdk.received.permissionReplies[0] as QuestionReply;
  assert.deepEqual(reply.updatedInput.answers, {
    'Which color do you prefer?': 'Blue', 'Which fruits do you like?': '"Apple, green", Cherry, "Say \\"kiwi\\""',
  });
  assert.deepEqual(reply.updatedInput.annotations, { 'Which color do you prefer?': { preview } });
  await session.close({ reason: 'shutdown' });
});

test('ExitPlanMode offers Claude\'s own plan rows and replies with Claude\'s session setMode updates', { timeout: 20_000 }, async (t) => {
  const { sdk, instance, directory } = await openTestInstance(t, ['plan-mode']);
  const { session } = await openTestSession(instance, directory);
  let plans = 0;
  const turn = await runTestTurn(session as never, 'Plan it.', (request) => {
    if (request.requestKind !== 'approval') return undefined;
    if (request.subject.kind !== 'plan') return approve('allow-once')(request);
    plans += 1;
    return approve(plans === 1 ? 'yes-accept-edits-keep-context' : 'yes-default-keep-context')(request);
  });
  assert.equal(turn.outputs.filter((output) => output.kind === 'artifact').length, 2);
  assert.equal(turn.events.filter((event) => event.type === 'turn.plan.proposed').length, 2);
  const plan = turn.requests[0]!;
  assert.equal(plan.requestKind === 'approval' && plan.prompt,
    'Ready to code? Claude has written up a plan and is ready to execute. Would you like to proceed?');
  assert.deepEqual(plan.requestKind === 'approval' && plan.options.map((option) => [option.optionId, option.label, option.decision]), [
    ['yes-accept-edits-keep-context', 'Yes, auto-accept edits', 'approved'],
    ['yes-default-keep-context', 'Yes, manually approve edits', 'approved'],
    ['no', 'No, keep planning', 'denied'],
  ]);
  const [first, second] = sdk.received.permissionReplies as { behavior: string; updatedPermissions?: unknown[] }[];
  assert.equal(first!.behavior, 'allow');
  assert.deepEqual(first!.updatedPermissions, [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]);
  assert.deepEqual(second!.updatedPermissions, [{ type: 'setMode', mode: 'default', destination: 'session' }]);
  await session.close({ reason: 'shutdown' });
});

test('the plan proposal is stamped by the provider\'s injected clock', { timeout: 20_000 }, async (t) => {
  const at = '2026-01-02T03:04:05.000Z';
  const { session } = await withFixture(t, 'plan-mode', { now: () => new Date(at) });
  const turn = await runTestTurn(session as never, 'Plan it.', (request) => request.requestKind === 'approval'
    ? approve(request.subject.kind === 'plan' ? 'no' : 'allow-once')(request) : undefined);
  const proposed = turn.events.filter((event) => event.type === 'turn.plan.proposed');
  assert.equal(proposed.length, 2);
  assert.deepEqual(proposed.map((event) => event.occurredAt), [at, at]);
  await session.close({ reason: 'shutdown' });
});

test('the plan artifact\'s id, size and digest describe the published plan, never the raw text holding a credential', { timeout: 30_000 }, async (t) => {
  const descriptors: unknown[] = [];
  for (const key of [FAKE_API_KEY, FAKE_API_KEY.replace(/0+$/u, (zeros) => '1'.repeat(zeros.length))]) {
    const fixture = mutate('plan-mode', ({ events }) => {
      events.find((event) => event.kind === 'can_use_tool')!.input.plan = `# Plan\nDeploy with ${key} once.\n`;
    });
    const { session } = await withFixture(t, fixture, { credentials: { apiKey: key } });
    const turn = await runTestTurn(session as never, 'Plan it.', (request) => request.requestKind === 'approval'
      ? approve(request.subject.kind === 'plan' ? 'no' : 'allow-once')(request) : undefined);
    const artifact = turn.outputs.find((output) => output.kind === 'artifact') as unknown as {
      candidate: { descriptor: { artifactId: string; byteSize: number; digest: { value: string } }; source: { bytes: Uint8Array } } };
    const text = Buffer.from(artifact.candidate.source.bytes).toString('utf8');
    assert.equal(text, '# Plan\nDeploy with [REDACTED] once.\n');
    const { artifactId, ...rest } = artifact.candidate.descriptor;
    const sha256 = createHash('sha256').update(text, 'utf8').digest('hex');
    assert.equal(rest.byteSize, Buffer.byteLength(text, 'utf8'));
    assert.equal(rest.digest.value, sha256);
    assert.equal(artifactId.split(':').at(-1), sha256.slice(0, 32));
    descriptors.push({ ...rest, artifactId: artifactId.split(':').slice(2).join(':') });
    await session.close({ reason: 'shutdown' });
  }
  assert.deepEqual(descriptors[0], descriptors[1], 'nothing in the descriptor depends on which credential the raw plan held');
});

test('a plan longer than Claude\'s display limit offers only Claude\'s "No, keep planning"', { timeout: 20_000 }, async (t) => {
  const fixture = mutate('plan-mode', ({ events }) => {
    events.find((event) => event.kind === 'can_use_tool')!.input.plan = `# Plan\n${'step\n'.repeat(40_001)}`;
  });
  const { sdk, session } = await withFixture(t, fixture);
  const turn = await runTestTurn(session as never, 'Plan it.', (request) => request.requestKind === 'approval'
    ? approve(request.options.some((option) => option.optionId === 'allow-once') ? 'allow-once' : request.options[0]!.optionId)(request)
    : undefined);
  const plan = turn.requests[0]!;
  assert.deepEqual(plan.requestKind === 'approval' && plan.options.map((option) => option.optionId), ['no']);
  assert.equal((sdk.received.permissionReplies[0] as { behavior: string }).behavior, 'deny');
  await session.close({ reason: 'shutdown' });
});

test('an interrupted turn withdraws its open prompt and ends canceled', { timeout: 20_000 }, async (t) => {
  const { sdk, instance, directory } = await openTestInstance(t, ['interrupt']);
  const { session } = await openTestSession(instance, directory);
  const record = await runTestTurn(session as never, 'Run it.', () => {
    if (session.interruption.kind === 'supported') {
      void session.interruption.interruptTurn({ turnId: 'turn-1' as never, reason: 'user_requested' });
    }
    return undefined;
  });
  assert.equal(record.events.filter((event) => event.type === 'request.unavailable').length, 1);
  assert.equal((record.events.at(-1)!.payload as { outcome: string }).outcome, 'canceled');
  assert.deepEqual(sdk.received.controls.find((control) => control.action === 'interrupt')?.args, [{ cancelQueued: true }]);
  await session.close({ reason: 'shutdown' });
});

test('defaultToNo puts deny first and suppressAlwaysAllowRule removes the remembered choice', { timeout: 20_000 }, async (t) => {
  const fixture = mutate('native-turn', ({ events }) => {
    const calls = events.filter((event) => event.kind === 'can_use_tool');
    calls[0]!.options.defaultToNo = true;
    calls[1]!.options.suppressAlwaysAllowRule = true;
  });
  const { session } = await withFixture(t, fixture);
  const turn = await runTestTurn(session as never, 'Run it.', approve('allow-once'));
  const options = turn.requests.map((request) => request.requestKind === 'approval' ? request.options.map((option) => option.optionId) : []);
  assert.deepEqual(options[0], ['deny', 'allow-once', 'allow-remember']);
  assert.deepEqual(options[1], ['allow-once', 'deny']);
  await session.close({ reason: 'shutdown' });
});

test('suggestions of a kind Claude does not document keep the remembered choice, its whole set and everything they show', { timeout: 20_000 }, async (t) => {
  const fixture = mutate('native-turn', ({ events }) => {
    const suggestions = events.find((event) => event.kind === 'can_use_tool')!.options.suggestions;
    suggestions[0].type = 'addRulesV2';
    suggestions[1].type = 'grantDirectories';
  });
  const { sdk, session } = await withFixture(t, fixture);
  let asked = 0;
  const turn = await runTestTurn(session as never, 'Run it.', (request) => approve((asked += 1) === 1 ? 'allow-remember' : 'allow-once')(request));
  const first = turn.requests[0]!;
  const remembered = first.requestKind === 'approval' ? first.options.find((option) => option.optionId === 'allow-remember') : undefined;
  assert.match((remembered?.consequence as { explanation: string }).explanation, new RegExp([
    '^Claude Code will apply Claude Code\'s suggested permission change: allow Bash\\(touch made-by-bash\\.txt\\), ',
    'saved in this project\'s \\.claude/settings\\.local\\.json; apply Claude Code\'s suggested permission change: [^;]+, ',
    'for the rest of this Claude Code session; switch to acceptEdits mode for the rest of this Claude Code session\\.$',
  ].join(''), 'u'));
  const reply = sdk.received.permissionReplies[0] as { behavior: string; updatedPermissions: { type: string }[] };
  assert.equal(reply.behavior, 'allow');
  assert.deepEqual(reply.updatedPermissions.map((update) => update.type), ['addRulesV2', 'grantDirectories', 'setMode']);
  assert.deepEqual(reply.updatedPermissions[0], { type: 'addRulesV2', rules: [{ toolName: 'Bash', ruleContent: 'touch made-by-bash.txt' }],
    behavior: 'allow', destination: 'localSettings' });
  await session.close({ reason: 'shutdown' });
});
