// ------------------------------------------------------------------------------------------------
//                controlledReceiptLaunch.test.ts - Grok process requests and offline receipt boundaries
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { controlReason, createControlReceipt } from '@agen-ai/provider-kit';

import { grokBuildControlSchema, parseGrokBuildControlReceipt } from '../src/controlReceipt.js';
import type { GrokBuildControlField, GrokBuildControlReceipt } from '../src/controlTypes.js';
import { readGrokBuildPromptUsage } from '../src/promptUsage.js';

const reservationId = '67a7ec82-072d-4451-bb30-af5e03b82e1a';
const model = 'grok-fixture';
const threshold = 'autoCompactThresholdPercent';
const info = '_x.ai/session/info';
const requests = {
  noAutoUpdate: true,
  permissionMode: 'acceptEdits', disableWebSearch: true, disableMemory: true, disableSubagents: true, disablePlan: true,
  disallowedTools: ['grep', 'read_file'], denyRules: ['Edit', 'Bash'],
} as const;
const order = [
  'noAutoUpdate', 'permissionMode', 'disableWebSearch', 'disableMemory', 'disableSubagents', 'disablePlan', 'disallowedTools', 'denyRules',
] as const;
type Choices = Partial<Record<GrokBuildControlField, unknown>>;

function start(fields: Choices, requireBeforeInput: readonly GrokBuildControlField[] = []) {
  return createControlReceipt(grokBuildControlSchema, {
    launchId: 'launch', proposalRevision: 'revision', runtime: { route: 'api-key', version: 'fixture' },
    selection: { reservationId, model, samplingModel: model, ...fields }, requireBeforeInput,
  });
}

function completed(fields: Choices) {
  const observer = start(fields);
  for (const key of order) if (key in fields) observer.sent(key, `launch.${key}`, fields[key]);
  if (threshold in fields) observer.sent(threshold, 'session.auto_compact_threshold_percent', fields[threshold]);
  if ('webSettings' in fields) observer.sent('webSettings', 'profile.webSettings', fields.webSettings);
  if ('instructionFiles' in fields) observer.sent('instructionFiles', 'paths.extra_rule_dirs', fields.instructionFiles);
  observer.sent('reservationId', 'session/new._meta.sessionId', reservationId);
  observer.sent('model', 'session/new._meta.modelId', model);
  observer.bind({ sessionId: reservationId });
  observer.reported('reservationId', info, reservationId);
  observer.reported('model', 'configOptions', model);
  for (let read = 0; read < 2; read++) {
    observer.reported('samplingModel', info, model);
    if (threshold in fields) observer.reported(threshold, info, fields[threshold]);
    if (read === 0 && 'instructionFiles' in fields) observer.reported('instructionFiles', 'prompt_context.json', fields.instructionFiles);
  }
  observer.dispatch();
  observer.bind({ requestId: 'agenai-grok-1' });
  observer.bind({ turnId: 'agenai-turn-task' });
  observer.reported('promptResult', 'session/prompt', 'end_turn');
  observer.reported('promptUsage', 'session/prompt._meta.usage', readGrokBuildPromptUsage({}, () => true));
  observer.settle('completed');
  observer.cleanup('confirmed');
  return observer.receipt();
}

test('source lists can only contradict a registered choice between idle reads', () => {
  for (const registered of [false, true]) {
    const observer = start(registered ? { nativeSources: 'registered' } : {});
    if (registered) observer.sent('nativeSources', 'profile.nativeSources', 'registered');
    observer.sent('reservationId', 'session/new._meta.sessionId', reservationId);
    observer.sent('model', 'session/new._meta.modelId', model);
    observer.bind({ sessionId: reservationId });
    observer.reported('reservationId', info, reservationId);
    observer.reported('model', 'configOptions', model);
    const source = '_x.ai/plugins/list';
    assert.throws(() => observer.conflict('model', source));
    observer.reported('samplingModel', info, model);
    assert.throws(() => observer.reported('model', source, model));
    if (!registered) assert.throws(() => observer.conflict('model', source));
    observer.reported('samplingModel', info, model);
    assert.throws(() => observer.conflict('model', source));
  }
});

test('revision 6 records launch requests in order without claiming enforcement after success', () => {
  const wire = completed({ ...requests, [threshold]: 60 });
  const receipt = parseGrokBuildControlReceipt(JSON.parse(JSON.stringify(wire)));
  assert.deepEqual(receipt, wire);
  assert.equal(receipt.schemaRevision, 6);
  assert.equal(receipt.fields.length, 23);
  assert.deepEqual(receipt.observations.slice(0, order.length), order.map(field => ({
    kind: 'sent', timing: 'before_input', field, destination: `launch.${field}`, value: requests[field],
  })));
  for (const field of order) {
    const row = receipt.fields.find(item => item.field === field)!;
    assert.deepEqual(row.selected, requests[field]);
    assert.ok(Object.isFrozen(row.selected));
    assert.equal(row.earliest, 'unavailable');
    assert.equal(row.outcome, 'unavailable');
    assert.equal(row.reason, 'missing');
    assert.throws(() => start(requests, [field]), TypeError);
    assert.throws(() => start(requests).reported(field, info, requests[field]), TypeError);
  }
  assert.equal(receipt.fields.find(item => item.field === threshold)?.outcome, 'matched');
});

test('a launch without options retains inheritance and each permission mode is independently requestable', () => {
  const omitted = parseGrokBuildControlReceipt(completed({}));
  assert.deepEqual(omitted.observations.flatMap(event => event.kind === 'sent' ? [event.field] : []), ['reservationId', 'model']);
  for (const field of [...order, 'webSettings', 'instructionFiles', 'sandboxProfile', 'nativeSources', 'tools']) {
    assert.equal(omitted.fields.find(item => item.field === field)?.reason, 'inherited');
  }
  for (const permissionMode of ['default', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions', 'plan']) {
    const receipt = parseGrokBuildControlReceipt(completed({ permissionMode }));
    assert.equal(receipt.fields.find(item => item.field === 'permissionMode')?.selected, permissionMode);
  }
  const sparse = parseGrokBuildControlReceipt(completed({ disableMemory: true, denyRules: ['WebSearch', 'MCPTool'] }));
  assert.deepEqual(sparse.observations.flatMap(event => event.kind === 'sent' ? [event.field] : []),
    ['disableMemory', 'denyRules', 'reservationId', 'model']);
});

test('replay rejects forged launch writes, partial batches and false enforcement', () => {
  const receipt = completed(requests);
  const events = receipt.observations;
  const partial = start(requests);
  partial.sent('noAutoUpdate', 'launch.noAutoUpdate', true);
  assert.throws(() => parseGrokBuildControlReceipt(partial.receipt()), TypeError);
  const reordered = start({ disallowedTools: requests.disallowedTools });
  assert.throws(() => reordered.sent('disallowedTools', 'launch.disallowedTools', ['read_file', 'grep']), TypeError);
  assert.throws(() => start({}).sent('disableMemory', 'launch.disableMemory', true), TypeError);
  for (const observations of [
    events.toSpliced(1, 1), events.toSpliced(1, 2, events[2]!, events[1]!),
    events.toSpliced(2, 1, { kind: 'reported', timing: 'before_input', field: 'disableWebSearch', source: info, value: true }),
    events.map(event => event.kind === 'sent' && event.field === 'disallowedTools' ? { ...event, value: ['read_file', 'grep'] } : event),
    events.map(event => event.kind === 'sent' && event.field === 'denyRules' ? { ...event, value: ['Edit'] } : event),
  ]) assert.throws(() => parseGrokBuildControlReceipt({ ...receipt, observations, revision: observations.length + 1 }), TypeError);
  for (const field of order) {
    const fields = receipt.fields.map(row => row.field === field ? { ...row, outcome: 'matched', reason: 'confirmed' } : row);
    assert.throws(() => parseGrokBuildControlReceipt({ ...receipt, fields }), TypeError);
  }
  for (const schemaRevision of [2, 3, 4, 5, 7]) {
    assert.throws(() => parseGrokBuildControlReceipt({ ...receipt, schemaRevision }), TypeError);
  }
  const refused = start(requests);
  refused.refuse(controlReason('canceled', 'open'));
  refused.cleanup('confirmed');
  assert.equal(parseGrokBuildControlReceipt(refused.receipt()).send, 'refused');
});

test('update suppression is an independent first launch write and never an enforcement report', () => {
  const field = 'noAutoUpdate';
  const receipt = completed({ noAutoUpdate: true });
  const events = receipt.observations;
  const first = { kind: 'sent', timing: 'before_input', field, destination: 'launch.noAutoUpdate', value: true } as const;
  assert.deepEqual(events[0], first);
  assert.deepEqual(parseGrokBuildControlReceipt(receipt), receipt);
  assert.throws(() => start({}).sent(field, first.destination, true), TypeError);
  assert.throws(() => start(requests).sent('permissionMode', 'launch.permissionMode', requests.permissionMode), TypeError);
  for (const observations of [
    events.slice(1), [first, ...events], [events[1], first, ...events.slice(2)],
    [{ ...first, value: false }, ...events.slice(1)],
    [{ ...first, destination: 'launch.permissionMode' }, ...events.slice(1)],
    [{ kind: 'reported', timing: 'before_input', field, source: info, value: true }, ...events.slice(1)],
  ]) assert.throws(() => parseGrokBuildControlReceipt({ ...receipt, observations, revision: observations.length + 1 }), TypeError);
  const denied = start({ noAutoUpdate: true });
  denied.invalidate(controlReason('stale', 'open', field));
  assert.throws(() => denied.sent(field, first.destination, true), TypeError);
  const omitted = completed({});
  assert.throws(() => parseGrokBuildControlReceipt({ ...omitted, observations: events, revision: receipt.revision }), TypeError);
});

function previousLaunch(receipt: GrokBuildControlReceipt, schemaRevision: 3 | 4) {
  const fields = receipt.fields.filter(row => row.field !== 'webSettings' && row.field !== 'instructionFiles'
    && row.field !== 'sandboxProfile' && row.field !== 'nativeSources' && row.field !== 'tools'
    && (schemaRevision === 4 || row.field !== 'noAutoUpdate'));
  return { ...receipt, fields, schemaRevision };
}

test('revision 3 still requires its complete launch batch and cannot accept update suppression', () => {
  const observer = start({ permissionMode: 'plan', disableMemory: true });
  const previous = () => previousLaunch(observer.receipt(), 3);
  observer.sent('permissionMode', 'launch.permissionMode', 'plan');
  assert.throws(() => parseGrokBuildControlReceipt(previous()), TypeError);
  observer.sent('disableMemory', 'launch.disableMemory', true);
  assert.deepEqual(parseGrokBuildControlReceipt(previous()), previous());
  let reads = 0;
  const accessor = { ...previous(), get schemaRevision() { reads++; return 3; } };
  assert.throws(() => parseGrokBuildControlReceipt(accessor), TypeError);
  assert.equal(reads, 0);
  assert.throws(() => parseGrokBuildControlReceipt({ ...previous(), schemaRevision: '3' }), TypeError);
  assert.throws(() => parseGrokBuildControlReceipt(previousLaunch(completed({ noAutoUpdate: true }), 3)), TypeError);
});

test('revision 5 introduced the extended inventory IDs, Task denial and registered profile', () => {
  const previous = previousLaunch(completed({ ...requests, [threshold]: 0 }), 4);
  assert.deepEqual(parseGrokBuildControlReceipt(JSON.parse(JSON.stringify(previous))), previous);
  const partial = start({ noAutoUpdate: true, denyRules: ['WebSearch'] });
  partial.sent('noAutoUpdate', 'launch.noAutoUpdate', true);
  assert.throws(() => parseGrokBuildControlReceipt(previousLaunch(partial.receipt(), 4)), TypeError);
  for (const choice of [
    ...['web_search', 'web_fetch', 'list_dir'].map(tool => ({ disallowedTools: [tool] })),
    { denyRules: ['Task'] }, { webSettings: 'registered' }, { instructionFiles: 'registered' },
  ]) {
    const receipt = completed(choice);
    assert.deepEqual(parseGrokBuildControlReceipt(receipt), receipt);
    for (const revision of [3, 4] as const) {
      assert.throws(() => parseGrokBuildControlReceipt(previousLaunch(receipt, revision)), TypeError);
    }
  }
});

test('only the registered marker follows the native threshold and no session report can confirm it', () => {
  const field = 'webSettings';
  const marker = { kind: 'sent', timing: 'before_input', field, destination: 'profile.webSettings', value: 'registered' } as const;
  const choices = { noAutoUpdate: true, disallowedTools: ['list_dir'], denyRules: ['Task'], [threshold]: 0, [field]: 'registered' };
  const receipt = completed(choices);
  assert.deepEqual(parseGrokBuildControlReceipt(JSON.parse(JSON.stringify(receipt))), receipt);
  assert.deepEqual(receipt.fields.find(row => row.field === field), {
    field, scope: 'session', selected: 'registered', earliest: 'unavailable', required: false, outcome: 'unavailable', reason: 'missing',
  });
  const events = receipt.observations;
  assert.deepEqual(events.slice(0, 5).flatMap(event => event.kind === 'sent' ? [event.field] : []),
    ['noAutoUpdate', 'disallowedTools', 'denyRules', threshold, field]);
  assert.deepEqual(events[4], marker);
  assert.throws(() => start(choices, [field]), TypeError);
  assert.throws(() => start(choices).reported(field, info, marker.value), TypeError);
  assert.throws(() => start({}).sent(field, marker.destination, marker.value), TypeError);
  assert.throws(() => start(choices).sent(field, marker.destination, marker.value), TypeError);
  for (const observations of [
    events.slice(0, 4), events.toSpliced(4, 1), events.toSpliced(4, 0, marker),
    events.toSpliced(3, 2, marker, events[3]!), events.toSpliced(4, 2, events[5]!, marker),
    events.toSpliced(4, 1, { ...marker, destination: 'launch.webSettings' }),
    events.toSpliced(4, 1, { ...marker, value: 'private.example' }),
    events.toSpliced(4, 1, { kind: 'reported', field, value: marker.value, timing: 'before_input', source: info }),
  ]) assert.throws(() => parseGrokBuildControlReceipt({ ...receipt, observations, revision: observations.length + 1 }), TypeError);
  for (const change of [{ selected: { allowedDomains: ['private.example'] } }, { required: true }, { outcome: 'matched', reason: 'confirmed' }]) {
    const fields = receipt.fields.map(row => row.field === field ? { ...row, ...change } : row);
    assert.throws(() => parseGrokBuildControlReceipt({ ...receipt, fields }), TypeError);
  }
  const incomplete = start(choices);
  incomplete.sent('noAutoUpdate', 'launch.noAutoUpdate', true);
  incomplete.sent('disallowedTools', 'launch.disallowedTools', choices.disallowedTools);
  incomplete.sent('denyRules', 'launch.denyRules', choices.denyRules);
  incomplete.sent(threshold, 'session.auto_compact_threshold_percent', 0);
  assert.throws(() => parseGrokBuildControlReceipt(incomplete.receipt()), TypeError);
});

test('web controls and Task use one writer per operation in live and replayed selections', () => {
  for (const webSettings of [true, false, null, 'private.example', { allowedDomains: ['private.example'] }]) {
    assert.throws(() => start({ webSettings }), TypeError);
  }
  for (const rule of ['Task(explore)', 'Agent', 'WebFetch(domain:example.com)']) {
    assert.throws(() => start({ denyRules: [rule] }), TypeError);
  }
  const draft = start({}).receipt();
  const conflicts: Choices[] = [
    { webSettings: 'registered', disableWebSearch: true },
    { disableSubagents: true, denyRules: ['Task'] },
    { disallowedTools: ['task'], denyRules: ['Task'] },
  ];
  for (const [id, rule] of [['web_search', 'WebSearch'], ['web_fetch', 'WebFetch']] as const) {
    conflicts.push({ disallowedTools: [id], denyRules: [rule] });
    for (const choice of [{ disableWebSearch: true }, { webSettings: 'registered' }]) {
      conflicts.push({ ...choice, disallowedTools: [id] }, { ...choice, denyRules: [rule] });
    }
  }
  for (const choice of conflicts) {
    assert.throws(() => start(choice), TypeError);
    const fields = draft.fields.map(row => row.field in choice ? { ...row, selected: choice[row.field], reason: 'missing' } : row);
    assert.throws(() => parseGrokBuildControlReceipt({ ...draft, fields }), TypeError);
  }
  const separate = completed({ disallowedTools: ['web_fetch'], denyRules: ['WebSearch'] });
  assert.deepEqual(parseGrokBuildControlReceipt(separate), separate);
});

const instructionField = 'instructionFiles';
const instructionSource = 'prompt_context.json';
const instructionDestination = 'paths.extra_rule_dirs';
const registered = 'registered';

test('the native instruction proof follows the complete opening sample and precedes the second one', () => {
  const receipt = completed({ [threshold]: 0, webSettings: registered, instructionFiles: registered });
  const events = receipt.observations;
  assert.deepEqual(events.slice(0, 3).flatMap(event => event.kind === 'sent' ? [event.destination] : []),
    ['session.auto_compact_threshold_percent', 'profile.webSettings', instructionDestination]);
  const index = events.findIndex(event => event.kind === 'reported' && event.field === instructionField);
  const proof = { kind: 'reported', field: instructionField, timing: 'before_input', source: instructionSource, value: registered } as const;
  assert.deepEqual(events[index], proof);
  assert.deepEqual(parseGrokBuildControlReceipt(JSON.parse(JSON.stringify(receipt))), receipt);
  assert.deepEqual(receipt.fields.find(row => row.field === instructionField), {
    field: instructionField, scope: 'session', selected: registered, earliest: 'before_input', required: false,
    outcome: 'matched', reason: 'confirmed',
  });
  const display = { kind: 'reported', field: 'resolvedModelId', timing: 'before_input', source: info, value: model } as const;
  const withEvents = (observations: readonly unknown[]) => ({ ...receipt, observations, revision: observations.length + 1 });
  const full = withEvents(events.toSpliced(index, 0, display));
  assert.deepEqual(parseGrokBuildControlReceipt(full), full);
  const without = events.toSpliced(index, 1);
  for (const observations of [
    events.toSpliced(2, 1), events.toSpliced(1, 2, events[2]!, events[1]!),
    events.toSpliced(index, 0, proof), events.toSpliced(index + 1, 0, display),
    events.toSpliced(index, 1, { ...proof, source: info }), events.toSpliced(index, 1, { ...proof, value: 'private' }),
    without.toSpliced(5, 0, proof), without.toSpliced(index - 2, 0, proof), without.toSpliced(index - 1, 0, proof),
    without.toSpliced(index + 2, 0, proof), without.toSpliced(index + 5, 0, { ...proof, timing: 'during_run' }),
  ]) assert.throws(() => parseGrokBuildControlReceipt(withEvents(observations)), TypeError);
  const missing = receipt.fields.map(row => row.field === instructionField ? { ...row, outcome: 'unavailable', reason: 'missing' } : row);
  assert.throws(() => parseGrokBuildControlReceipt({ ...withEvents(without), fields: missing }), TypeError);
  const omitted = completed({});
  const unselected = omitted.observations.toSpliced(6, 0, proof);
  assert.throws(() => parseGrokBuildControlReceipt({ ...omitted, observations: unselected, revision: unselected.length + 1 }), TypeError);
});

function instructionOpening(assigned: boolean, required: boolean) {
  const identity = assigned ? { sessionIdentity: 'provider-assigned' } : { reservationId };
  const observer = createControlReceipt(grokBuildControlSchema, {
    launchId: 'launch', proposalRevision: 'revision', runtime: { route: 'harness-login', version: 'fixture' },
    selection: { ...identity, model, samplingModel: model, instructionFiles: registered },
    requireBeforeInput: required ? [instructionField] : [],
  });
  observer.sent(instructionField, instructionDestination, registered);
  if (!assigned) observer.sent('reservationId', 'session/new._meta.sessionId', reservationId);
  observer.sent('model', 'session/new._meta.modelId', model);
  observer.bind({ sessionId: reservationId });
  if (assigned) observer.reported('sessionIdentity', '_x.ai/sessions/list', 'provider-assigned');
  else observer.reported('reservationId', info, reservationId);
  observer.reported('model', 'configOptions', model);
  observer.reported('samplingModel', info, model);
  return observer;
}

test('registered instructions require an owned opening proof even without an explicit report requirement', () => {
  assert.throws(() => start({}, [instructionField]), TypeError);
  for (const value of [false, 'private', ['private'], { body: 'private' }]) {
    assert.throws(() => start({ instructionFiles: value }), TypeError);
  }
  for (const assigned of [false, true]) {
    const absent = instructionOpening(assigned, false);
    absent.reported('samplingModel', info, model);
    assert.throws(() => absent.dispatch(), TypeError);
    assert.throws(() => absent.reported(instructionField, instructionSource, registered), TypeError);
    const ready = instructionOpening(assigned, true);
    ready.reported(instructionField, instructionSource, registered);
    ready.reported('samplingModel', info, model);
    ready.dispatch();
    ready.bind({ requestId: 'agenai-grok-1' });
    ready.bind({ turnId: 'agenai-turn-task' });
    assert.throws(() => ready.reported(instructionField, instructionSource, registered), TypeError);
    assert.throws(() => ready.conflict(instructionField, instructionSource), TypeError);
    assert.deepEqual(parseGrokBuildControlReceipt(ready.receipt()), ready.receipt());
  }
});

test('the opening context can contradict the instructions initially or during a pre-dispatch recheck', () => {
  for (const stage of ['opening', 'before-idle', 'after-idle']) {
    const observer = instructionOpening(true, true);
    if (stage !== 'opening') observer.reported(instructionField, instructionSource, registered);
    if (stage === 'after-idle') observer.reported('samplingModel', info, model);
    observer.conflict(instructionField, instructionSource);
    assert.throws(() => observer.reported(instructionField, instructionSource, registered), TypeError);
    assert.throws(() => observer.conflict(instructionField, instructionSource), TypeError);
    observer.refuse(controlReason('mismatch', stage === 'opening' ? 'open' : 'send', instructionField));
    observer.cleanup('confirmed');
    const receipt = parseGrokBuildControlReceipt(observer.receipt());
    assert.equal(receipt.fields.find(row => row.field === instructionField)?.outcome, 'mismatch');
  }
});

test('invalid launch values and conflicting requests cannot be selected or replayed', () => {
  for (const field of ['noAutoUpdate', 'disableWebSearch', 'disableMemory', 'disableSubagents', 'disablePlan']) {
    for (const value of [null, false, 1, 'true']) assert.throws(() => start({ [field]: value }), TypeError);
  }
  for (const invalid of [
    { permissionMode: 'unsafe' }, { permissionMode: 'plan', disablePlan: true },
    { disallowedTools: [] }, { disallowedTools: ['Read'] }, { disallowedTools: ['grep', 'grep'] },
    { denyRules: [] }, { denyRules: ['run_terminal_cmd'] }, { denyRules: ['Edit', 'Edit'] }, { denyRules: ['Bash(*)'] },
    { disallowedTools: ['task'], disableSubagents: true }, { disallowedTools: ['run_terminal_cmd'], denyRules: ['Bash'] },
    { disableWebSearch: true, denyRules: ['WebFetch'] }, { disableWebSearch: true, denyRules: ['WebSearch'] },
  ]) assert.throws(() => start(invalid), TypeError);
  const draft = start({ disablePlan: true, permissionMode: 'auto' }).receipt();
  const fields = draft.fields.map(row => row.field === 'permissionMode' ? { ...row, selected: 'plan' } : row);
  assert.throws(() => parseGrokBuildControlReceipt({ ...draft, fields }), TypeError);
});
