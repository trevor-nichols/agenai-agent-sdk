// ------------------------------------------------------------------------------------------------
//                parity.test.ts - Public-output parity for the installed declaration surface
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { parseCursorRunSelection } from '../src/index.js';
import { createScriptedCursorSdk, type CursorFixture } from '../src/testing/index.js';
import { collect, events, nativeOptions, open, sessionInput, turn } from './support.js';
import { declaredClassifications, leaf, replace, visit, type Path } from './support/wire.js';

import { fixture, recordings } from './support/recordings.js';

const declarations = { delta: 'InteractionUpdate', message: 'SDKMessage', step: 'ConversationStep' } as const;
const marker = 'future-sdk-value';
const markerField = 'futureSdkProperty';

async function replay(recording: CursorFixture) {
  const sdk = createScriptedCursorSdk(recording);
  const diagnostics: string[] = [];
  const { registry, instance } = await open({ sdk: async () => sdk, onDiagnostic: ({ reasonCode }) => diagnostics.push(reasonCode) });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const output = await collect(session.startTurn(turn).outputs);
    await session.close({ reason: 'other' });
    const { wire: _rows, ingress, ...writes } = sdk.calls;
    return { output, ingress, writes: { ...writes, create: writes.create.map(nativeOptions),
      resume: writes.resume.map(({ agentId, options }) => ({ agentId, options: nativeOptions(options) })) }, diagnostics };
  } finally { await registry.dispose(); }
}

type Replay = Awaited<ReturnType<typeof replay>>;
function assertWireChange(control: Replay, mutated: Replay, path: Path) {
  assert.notDeepEqual(mutated.ingress, control.ingress, 'mutation did not reach the SDK boundary');
  assert.equal(leaf(mutated.ingress, path), marker, `mutation reached the wrong SDK position ${JSON.stringify(path)}`);
  assert.deepEqual(mutated.writes, control.writes, 'native writes changed');
}

// An unknown model field invalidates the whole selection, even when the
// recording already lacks a handle identity. Compare all other output as usual.
function checkModelExtension(replay: Replay, reason: 'missing_identity' | 'invalid') {
  let terminals = 0;
  const output = replay.output.map(entry => {
    if (entry.kind !== 'event' || entry.event.type !== 'turn.completed') return entry;
    terminals++;
    const { evidence, ...terminal } = entry;
    assert.deepEqual(parseCursorRunSelection(evidence), { kind: 'unavailable', reason });
    return terminal;
  });
  assert.equal(terminals, 1);
  return { ...replay, output };
}

const labels = new Set(['itemKind', 'status', 'kind', 'outcome']);
const generated = new Set(['itemId', 'artifactId', 'occurredAt', 'createdAt', 'terminalAt', 'updatedAt']);
const collaborationRefs = new Set(['collaborationId', 'parentCollaborationId', 'rootCollaborationId']);
function leaves(output: readonly AgentProviderOutput[], additive: boolean, terminal: boolean, classification?: unknown, childText = false) {
  const result = new Map<string, number>();
  const ids = new Map<string, string>();
  function count(value: unknown, path: ReadonlyArray<string | number>) {
    if (value instanceof Uint8Array) value = Buffer.from(value).toString('utf8');
    const field = String(path.at(-1));
    if ((!additive && labels.has(field)) || generated.has(field)) return;
    if (childText && field === 'streamKind') return;
    if (!additive && field === 'toolName' && value === classification) return;
    if (!additive && field === 'changeKind' && ['edit', 'write', 'delete'].includes(String(classification))) return;
    if (terminal && path.includes('reasons') && (value === 'not_reported' || value === 'observation_interrupted')) return;
    if (typeof value === 'string' && collaborationRefs.has(field)) {
      if (!ids.has(value)) ids.set(value, `collaboration:${ids.size}`);
      value = ids.get(value);
    }
    if (typeof value === 'string' || typeof value === 'number') {
      const key = JSON.stringify(additive ? [field, value] : value);
      result.set(key, (result.get(key) ?? 0) + 1);
    } else if (Array.isArray(value)) value.forEach((entry, index) => count(entry, [...path, index]));
    else if (value && typeof value === 'object') Object.entries(value).forEach(([field, entry]) => count(entry, [...path, field]));
  }
  output.forEach((value, index) => count(value, [index]));
  return result;
}

function transcriptItems(output: readonly AgentProviderOutput[]) {
  return new Set(events(output).flatMap((event) => event.type === 'item.started' && event.providerRefs?.itemId &&
    ['assistant_message', 'reasoning', 'unknown'].includes(event.payload.itemKind) ? [event.payload.itemId] : []));
}

function parityEvents(output: readonly AgentProviderOutput[], transcript: ReadonlySet<string>) {
  return events(output).filter((event) => !('itemId' in event.payload) || !transcript.has(event.payload.itemId)
    || event.type === 'content.delta');
}

function sequences(output: readonly AgentProviderOutput[], transcript: ReadonlySet<string>) {
  const items = new Map<string, string>();
  const transcripts = new Map<string, string>();
  const nodes = new Map<string, string>();
  const subjects = new Map<string, string[]>();
  for (const event of parityEvents(output, transcript)) {
    const payload = event.payload;
    if (event.type === 'content.delta' && transcript.has(event.payload.itemId)) {
      const id = event.providerRefs!.itemId!;
      if (!transcripts.has(id)) transcripts.set(id, `child-text:${transcripts.size}`);
      const subject = transcripts.get(id)!;
      subjects.set(subject, [...subjects.get(subject) ?? [], event.type]);
      continue;
    }
    if ('itemId' in payload && !items.has(payload.itemId)) items.set(payload.itemId, `item:${items.size}`);
    if (event.type === 'collaboration.updated') {
      const id = event.payload.node.collaborationId;
      if (!nodes.has(id)) nodes.set(id, `collaboration:${nodes.size}`);
    }
    const subject = 'itemId' in payload ? items.get(payload.itemId)!
      : event.type === 'collaboration.updated' ? nodes.get(event.payload.node.collaborationId)!
        : event.type === 'usage.observed' ? event.payload.observationId
          : event.type === 'runtime.error' ? 'error' : 'turn';
    const detail = event.type === 'content.delta' ? `:${event.payload.streamKind}` : '';
    subjects.set(subject, [...subjects.get(subject) ?? [], `${event.type}${detail}`]);
  }
  return subjects;
}

function assertParity(control: Replay, mutated: Replay, name: string, additive = false, terminal = false, classification?: unknown, childText = false, toolOutcome = false) {
  // An unclassified child chunk can require its own item. Compare its content in
  // the same child transcript and keep the turn-wide order of every delta.
  const transcript = (output: readonly AgentProviderOutput[]) => childText ? transcriptItems(output) : new Set<string>();
  const completions = (output: readonly AgentProviderOutput[]) => {
    const observed = events(output);
    const ended = new Map(observed.flatMap((event) => event.type === 'item.completed'
      ? [[event.payload.itemId, event.payload.status] as const] : []));
    return observed.flatMap((event) => event.type === 'item.started'
      ? [{ id: event.payload.itemId, status: ended.get(event.payload.itemId) }] : []);
  };
  // Only a tool whose status changes may move its terminal observation to
  // teardown. Its payload and per-subject order are still compared below.
  const before = toolOutcome ? completions(control.output) : [];
  const after = toolOutcome ? completions(mutated.output) : [];
  const changedStatus = new Set(before.flatMap((entry, index) =>
    entry.status !== after[index]?.status ? [entry.id, after[index]?.id] : []));
  const turnSequence = (output: readonly AgentProviderOutput[]) => parityEvents(output, transcript(output))
    .filter((event) => event.type !== 'item.completed' || !changedStatus.has(event.payload.itemId))
    .map(({ type }) => type).filter((type) => !terminal || type !== 'runtime.error');
  assert.deepEqual(turnSequence(mutated.output), turnSequence(control.output), `${name} changed turn-wide event order`);
  const expected = leaves(control.output, additive, terminal, classification, childText);
  const actual = leaves(mutated.output, additive, terminal, classification, childText);
  const missing = [...expected].flatMap(([value, count]) => (actual.get(value) ?? 0) < count ? [[value, count, actual.get(value)]] : []);
  assert.deepEqual(missing, [], `${name} lost public values`);
  if (additive) assert.deepEqual(actual, expected, `${name} added public values`);
  const bySubject = sequences(mutated.output, transcript(mutated.output));
  const baselineSequences = sequences(control.output, transcript(control.output));
  if (additive) assert.deepEqual(bySubject, baselineSequences, name);
  for (const [subject, sequence] of baselineSequences) {
    assert.deepEqual(bySubject.get(subject), sequence, `${name} changed the event sequence for ${subject}`);
  }
}

test('a future classification at shell start retains the public command and later completion details', async () => {
  const path = visit(fixture.rows, (value, where) => value === 'shell' && where.at(-2) === 'toolCall')[0];
  assert(path && typeof path[0] === 'number');
  const baseline = await replay(fixture);
  const mutated = await replay({ ...fixture, rows: replace(fixture.rows, path, () => marker) });
  assertWireChange(baseline, mutated, [path[0], 'update', ...path.slice(2)]);
  const outputs = events(mutated.output);
  const completion = outputs.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution');
  assert.equal(completion?.type, 'item.completed');
  if (completion?.payload.itemKind !== 'command_execution') throw new Error('Missing shell completion.');
  assert.deepEqual(completion.payload.details, { commandSummary: 'printf "cursor-smoke\\n"', exitCode: 0, durationMs: 193 });
  assert.equal(outputs.flatMap((event) => event.type === 'content.delta' && event.payload.itemId === completion.payload.itemId ? [event.payload.delta] : []).join(''), 'cursor-smoke\n');
  assertParity(baseline, mutated, JSON.stringify(path));
});

test('the installed unions and all recording objects drive the public-output mutation matrix', async (t) => {
  const isDeclared = declaredClassifications();
  const tagField = /^(?:type|kind|variant|status|case|subtype|role|backgroundReason|stop_reason|selectorType)$/u;
  const object = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value);
  for (const [ordinal, recording] of recordings.entries()) {
    const control = await replay(recording);
    assert.equal(control.ingress.length, recording.rows.length + 1);
    assert.throws(() => assertWireChange(control, control, [0, markerField]), /mutation did not reach/u);
    let additions = 0;
    let tags = 0;
    let ownKinds = 0;
    let addedEnvelopes = 0;
    for (const [index, row] of recording.rows.entries()) {
      const prefix = row.source === 'message' ? [index] : [index, row.source === 'delta' ? 'update' : 'step'];
      for (const path of visit(row.payload, object)) {
        const rows = replace(recording.rows, [index, 'payload', ...path], (value) => ({ ...value as object, [markerField]: marker }));
        const changed = await replay({ ...recording, rows });
        assertWireChange(control, changed, [...prefix, ...path, markerField]);
        assertParity(control, changed, JSON.stringify(prefix.concat(path)), true);
        additions++;
      }
      if (row.source !== 'message') {
        const rows = recording.rows.map((entry, offset) => offset === index ? { ...entry, callbackFields: { [markerField]: marker } } : entry);
        const changed = await replay({ ...recording, rows });
        assertWireChange(control, changed, [index, markerField]);
        assertParity(control, changed, `callback envelope ${index}`, true);
        addedEnvelopes++;
      }
      for (const path of visit(row.payload, (value, path) => typeof value === 'string' &&
        (tagField.test(String(path.at(-1))) || isDeclared(declarations[row.source], row.payload, path)))) {
        const rows = replace(recording.rows, [index, 'payload', ...path], () => marker);
        const toolUpdate = path[0] === 'taskUpdate' ? ['taskUpdate'] : [];
        const callbackResult = (path.at(-2) === 'result' && path.at(-1) === 'status' ||
          path.length === 2 && path[0] === 'taskUpdate' && path[1] === 'type') &&
          row.source === 'delta' && leaf(row.payload, [...toolUpdate, 'type']) === 'tool-call-completed';
        const completedStreamTool = row.source === 'message'
          && (path.at(-1) === 'status' && (path.length === 1 || path.at(-2) === 'result'))
          && leaf(row.payload, ['type']) === 'tool_call' && ['completed', 'error'].includes(String(leaf(row.payload, ['status'])));
        const changed = await replay({ ...recording, rows }).catch((cause: unknown) => {
          throw new Error(`Public replay failed at ${JSON.stringify([...prefix, ...path])}`, { cause });
        });
        assertWireChange(control, changed, [...prefix, ...path]);
        const ownKind = path.length === 1 && path[0] === 'type';
        const expected = ownKind ? await replay({ ...recording, rows: recording.rows.filter((_, position) => position !== index) }) : control;
        const classification = path.at(-1) === 'type' && path.at(-2) === 'toolCall' ? leaf(row.payload, path) : undefined;
        const childText = path.at(-1) === 'type' && path.at(-2) === 'taskUpdate'
          && ['text-delta', 'thinking-delta'].includes(String(leaf(row.payload, path)));
        assertParity(expected, changed, JSON.stringify(prefix.concat(path)), false, false, classification, childText, callbackResult || completedStreamTool);
        if (ownKind) {
          assert(changed.diagnostics.includes('cursor_message_kind_unknown'));
          assert(!JSON.stringify(changed.output).includes(marker));
          ownKinds++;
        }
        tags++;
      }
    }
    for (const path of visit(recording.result, object)) {
      const changed = await replay({ ...recording, result: replace(recording.result, path, (value) => ({ ...value as object, [markerField]: marker })) });
      assertWireChange(control, changed, [recording.rows.length, ...path, markerField]);
      const name = `wait response at ${JSON.stringify(path)}`;
      if (path.length === 1 && path[0] === 'model') {
        assertParity(checkModelExtension(control, 'missing_identity'), checkModelExtension(changed, 'invalid'), name, true);
      } else assertParity(control, changed, name, true);
      additions++;
    }
    assert(isDeclared('RunResult', recording.result, ['status']));
    const terminal = await replay({ ...recording, result: replace(recording.result, ['status'], () => marker) });
    assertWireChange(control, terminal, [recording.rows.length, 'status']);
    assertParity(control, terminal, 'wait status', false, true);
    assert.equal(events(terminal.output).find((event) => event.type === 'turn.completed')?.payload.outcome, 'failed');
    tags++;
    const counts = [additions, tags, ownKinds, addedEnvelopes];
    t.diagnostic(`${recording.origin}: ${JSON.stringify(counts)}`);
    assert.deepEqual(counts, [
      [161, 115, 51, 31], [38, 28, 16, 9], [53, 27, 12, 5], [37, 27, 12, 6], [9, 9, 4, 1],
      [153, 45, 10, 6], [6, 9, 4, 0], [22, 17, 6, 4], [8, 7, 2, 0], [2, 1, 0, 0],
    ][ordinal]);
  }
});

test('additive catalog, login, status and MCP callback values preserve public data and native replies', async (t) => {
  const source = {
    catalog: [
      { id: 'auto', displayName: 'Auto' },
      { id: 'composer-parity', displayName: 'Composer parity',
        parameters: [{ id: 'effort', values: [{ value: 'high', displayName: 'High' }] }] },
    ],
    loggedOut: { status: 'logged-out' } as const,
    loggedIn: { status: 'logged-in', backendUrl: 'https://api2.cursor.sh' } as const,
    login: { apiKey: 'CURSOR_PARITY_MINTED_KEY_NOT_REAL', apiKeyExpiresAtMs: 2_000_000_000_000 },
    callback: { serverName: 'native-server', toolCallId: 'mcp-sign-in' },
  } satisfies {
    catalog: import('@cursor/sdk').SDKModel[];
    loggedOut: import('@cursor/sdk').SdkAuthStatus;
    loggedIn: import('@cursor/sdk').SdkAuthStatus;
    login: import('@cursor/sdk').SdkLoginResult;
    callback: Parameters<NonNullable<import('@cursor/sdk').LocalAgentOptions['onMcpAuthRequest']>>[0];
  };
  async function invoke(native: typeof source) {
    const sdk = createScriptedCursorSdk(fixture);
    const ingress: unknown[] = [];
    const requests: unknown[] = [];
    const writes: unknown[] = [];
    let signedIn = false;
    const { registry, instance } = await open({
      credentials: 'harness-login',
      sdk: async () => ({ ...sdk, Cursor: {
        models: { async list() { ingress.push(native.catalog); return native.catalog; } },
        auth: {
          async status() {
            const status = signedIn ? native.loggedIn : native.loggedOut;
            ingress.push(status);
            return status;
          },
          async login() { signedIn = true; ingress.push(native.login); return native.login; },
          async logout() {},
        },
      } }),
      onMcpAuthRequest: async (request) => { requests.push(request); return { kind: 'rejected', reason: 'Native reply\nunchanged.' }; },
    });
    try {
      const auth = instance.adapter.authentication;
      if (auth.kind !== 'supported') throw new Error('Missing native login.');
      const login = await collect(auth.start({ attemptId: 'parity:login', flow: 'browser' }));
      const configuration = await instance.configuration!.listConfiguration();
      await instance.adapter.createSession(sessionInput);
      const callback = sdk.calls.create[0]?.local?.onMcpAuthRequest;
      assert(callback);
      ingress.push(native.callback);
      writes.push(await callback(native.callback));
      const status = await instance.authenticationState!.read();
      return {
        ingress, writes,
        publicOutput: { configuration, login: login.flatMap((entry) => entry.kind === 'authentication' ? [entry.progress.status] : []),
          status: status.status, method: status.method, requests },
      };
    } finally { await registry.dispose(); }
  }

  const environment = process.env.CURSOR_API_KEY;
  delete process.env.CURSOR_API_KEY;
  t.after(() => { if (environment !== undefined) process.env.CURSOR_API_KEY = environment; });
  const baseline = await invoke(source);
  const positions = visit(source, (entry, path) => path.length > 0 && entry !== null && typeof entry === 'object' && !Array.isArray(entry));
  assert.equal(positions.length, 8);
  for (const path of positions) {
    const input = replace(source, path, (entry) => ({ ...entry as object, [markerField]: marker }));
    const replay = await invoke(input);
    assert.notDeepEqual(replay.ingress, baseline.ingress);
    assert(visit(replay.ingress, (value, path) => path.at(-1) === markerField && value === marker).length > 0);
    assert.deepEqual(replay.publicOutput, baseline.publicOutput, JSON.stringify(path));
    assert.deepEqual(replay.writes, baseline.writes, JSON.stringify(path));
  }
  assert.deepEqual(baseline.writes, [{ kind: 'rejected', reason: 'Native reply\nunchanged.' }]);
  t.diagnostic(`${positions.length} SDK call and callback additive cases`);
});
