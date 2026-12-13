// ------------------------------------------------------------------------------------------------
//                credentialBoundSites.test.ts - Every bounded field ends OpenCode's value at its raw boundary (D56, item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { AgentRequest, AgentRequestResolution } from '@agen-ai/agent-protocol';
import type { AgentAccountQuotaPort, AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_KEY as KEY, OPENCODE_TEST_SESSION,
  select } from './support/harness.js';

/** A second protected value nested in the key's first half, so a bound that re-scanned replaced text would split it. */
const NESTED = KEY.slice(20, 27);
const PLACEHOLDER = '[REDACTED]';
const sessionID = OPENCODE_TEST_SESSION;
/** The instance's own key alone, or with the nested value declared too. */
const SETS = [{ name: 'the key', declared: [] as string[] }, { name: 'the key and a value nested in it', declared: [NESTED] }] as const;

/**
 * OpenCode's text past every protocol bound: units of 30 of the key's characters and a `Z` (a run that diverges, so
 * ordinary whole), after `phase` characters. Wherever a bound falls, one of the phases 0, 10 and 20 puts it at least 17
 * characters (half the key) into a unit's run, which stays ordinary there too; the nested value inside each run is
 * replaced whole.
 */
const PHASES = [0, 10, 20] as const;
const beyond = (phase: number, filler: string) => `${filler.repeat(phase)}${`${KEY.slice(0, 30)}Z`.repeat(140)} tail`;

/** What a field may never show of a value D56 replaced whole: part of its placeholder, or half of the nested value. */
function shownInPart(text: string, values: readonly string[]): boolean {
  const cutPlaceholder = /\[(?:R(?:E(?:D(?:A(?:C(?:T(?:E(?:D)?)?)?)?)?)?)?)?$/u.test(text.endsWith('…') ? text.slice(0, -1) : text);
  // The nested value sits 20 characters into each run of the key: half of it there would follow the key's first 20.
  return cutPlaceholder || (values.includes(NESTED) && text.includes(KEY.slice(0, 20 + Math.ceil(NESTED.length / 2))));
}

/**
 * Whether `text` ends, before a marker the provider appended, in a run of at least half a protected value: read as
 * published, and with a cut placeholder dropped and each placeholder read back as the nested value.
 */
function endsInHalf(text: string, values: readonly string[]): boolean {
  let shown = text.endsWith('…') ? text.slice(0, -1) : text;
  for (let length = PLACEHOLDER.length - 1; length > 0; length -= 1) {
    if (shown.endsWith(PLACEHOLDER.slice(0, length))) {
      shown = shown.slice(0, -length);
      break;
    }
  }
  const readings = values.includes(NESTED) ? [shown, shown.replaceAll(PLACEHOLDER, NESTED)] : [shown];
  return readings.some((reading) => values.some((value) => {
    for (let length = Math.ceil(value.length / 2); length < value.length; length += 1) if (reading.endsWith(value.slice(0, length))) return true;
    return false;
  }));
}

/**
 * Every string a published output carries, by path, but a stream's pieces (whose ends are not a value's) and an approval's
 * subject title, which is derived from the tool item's published title and cut as published.
 */
function publicStrings(value: unknown, path = '', found: [string, string][] = []): [string, string][] {
  if (typeof value === 'string') found.push([path, value]);
  else if (Array.isArray(value)) value.forEach((entry, index) => publicStrings(entry, `${path}[${index}]`, found));
  else if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      if (path.endsWith('.payload') && key === 'delta') continue;
      if (path.endsWith('.subject') && key === 'title') continue;
      publicStrings(entry, `${path}.${key}`, found);
    }
  }
  return found;
}

/** One call of `name` with `input`, OpenCode's result, and a permission for it when `permission` is given. */
function call(id: string, name: string, input: Readonly<Record<string, unknown>>, permission?: Readonly<{ resources: string[]; save: string[] }>,
  metadata: Readonly<Record<string, unknown>> = {}): OpenCodeRecordedEvent[] {
  const ids = { id, assistantMessageID: `msg_${id}`, sessionID };
  return [
    { event: { type: 'session.tool.input.started', data: { ...ids, name } } },
    { event: { type: 'session.tool.called', data: { ...ids, input, executed: true } } },
    ...(permission ? [{ event: { type: 'permission.asked', data: { id: `per_${id}`, sessionID, action: name, ...permission,
      source: { type: 'tool', messageID: ids.assistantMessageID, id }, metadata: {} } } },
    { gate: `permission:per_${id}`, event: { type: 'permission.replied', data: { sessionID, requestID: `per_${id}`, reply: 'once' } } }] : []),
    { event: { type: 'session.tool.success', data: { ...ids, content: [{ type: 'text', text: 'done' }], metadata, executed: true } } },
  ];
}

/** Every bounded field a turn publishes, each with OpenCode's text past its bound. */
function sites(phase: number): OpenCodeRecordedEvent[] {
  const text = (filler: string) => beyond(phase, filler);
  return [
    ...call(`call_todo_${phase}`, 'todowrite', { todos: [] }, undefined, { todos: [{ content: text('t'), status: 'pending' }] }),
    ...call(`call_scope_${phase}`, 'read', { path: 'notes.txt' }, { resources: [text('p')], save: [text('s')] }),
    ...call(`call_shell_${phase}`, 'bash', { command: text('c') }),
    ...call(`call_fetch_${phase}`, 'webfetch', { url: text('u') }),
    ...call(`call_task_${phase}`, 'task', { subagent_type: 'general', description: text('d') }),
    ...call(`call_named_${phase}`, text('n'), {}),
    { event: { type: 'tui.toast.show', data: { variant: 'warning', title: text('h'), message: text('m') } } },
    { event: { type: 'session.step.failed', data: { sessionID, assistantMessageID: `msg_step_${phase}`, error: { type: 'provider', message: text('e') } } } },
    { event: { type: 'session.created', data: { sessionID: `ses_bounded_child_${phase}`, parentID: sessionID, title: text('o') } } },
    ...form(`frm_fields_${phase}`, [{ key: 'release', type: 'string', required: true, title: text('l'), description: text('r'), pattern: text('g'),
      default: text('q') }]),
    // Past the protocol's field count the rest go to the JSON carrier, whose prose takes what the structure leaves.
    ...form(`frm_carrier_${phase}`, Array.from({ length: 17 }, (_, index) => ({ key: `f${index + 1}`, type: 'boolean', required: true,
      description: text('x') }))),
  ];
}

/** How many published strings each site cuts, in every phase: OpenCode's text past the bound reached each field once. */
const SITE_COUNTS = {
  '[].event.payload.details.actionSummary': 2, '[].event.payload.details.commandSummary': 2, '[].event.payload.details.querySummary': 2,
  '[].event.payload.details.toolName': 3, '[].event.payload.message': 3, '[].event.payload.node.objective': 1, '[].event.payload.node.title': 1,
  '[].event.payload.request.fields[].description': 2, '[].event.payload.request.fields[].label': 1,
  '[].event.payload.request.options[].consequence.explanation': 1, '[].event.payload.request.prompt': 1, '[].event.payload.steps[].text': 1,
  '[].event.payload.title': 3,
};

/** One form OpenCode asks, and its reply once the application answers or cancels it. */
function form(id: string, fields: readonly Readonly<Record<string, unknown>>[]): OpenCodeRecordedEvent[] {
  return [{ event: { type: 'form.created', data: { form: { id, sessionID, title: 'Release details', metadata: { kind: 'mcp-elicitation' }, fields } } } },
    { gate: `form:${id}`, event: { type: 'form.replied', data: { id, sessionID } } }];
}

/** Approvals once; forms canceled, so a turn never waits on an answer a bounded form cannot carry. */
const answer = (request: AgentRequest): AgentRequestResolution => (request.requestKind === 'approval' ? select(request, 'once')
  : { requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled' });

for (const set of SETS) for (const phase of PHASES) {
  test(`${set.name}, phase ${phase}: every bounded field of a turn is cut between the units of its whole settlement`, { timeout: 120_000 }, async () => {
    const values = [KEY, ...set.declared];
    const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(sites(phase))] }, { options: { extraSecretValues: set.declared } });
    try {
      // Without a summary of the application's own, the turn's input summary is the provider's, from the prompt's text.
      const { summary: _summary, ...prompt } = openCodeTurn(beyond(phase, 'i'));
      const { outputs } = await collectOpenCodeTurn(await harness.createSession(), prompt, answer);
      const strings = publicStrings(outputs);
      assert.deepEqual(strings.filter(([, value]) => shownInPart(value, values)).map(([path, value]) => `${path}: …${value.slice(-40)}`), []);
      // Each site published its text, cut: the units it kept are OpenCode's (each run diverges, so is ordinary text, where
      // the cut falls too).
      const cut = strings.filter(([, value]) => value.includes(KEY.slice(0, 20)) && !value.endsWith(' tail'));
      const bySite = new Map<string, number>();
      for (const [path] of cut) bySite.set(path.replace(/\[\d+\]/gu, '[]'), (bySite.get(path.replace(/\[\d+\]/gu, '[]')) ?? 0) + 1);
      assert.deepEqual(Object.fromEntries([...bySite].sort()), SITE_COUNTS);
    } finally {
      await harness.dispose();
    }
  });
}

test('a Console budget\'s model names and its workspace name are cut between the units of their whole settlement, in every phase', { timeout: 120_000 }, async () => {
  for (const set of SETS) for (const phase of PHASES) {
    const values = [KEY, ...set.declared];
    const usageLimits = { workspace: { id: 'wrk_1', name: beyond(phase, 'w'), usageURL: 'https://opencode.ai/workspace/wrk_1/usage' },
      budgets: [{ id: 'bud_1', limit: 50, spent: 1, scope: 'combined', per: 'set', coverage: 'models', vendors: [], picked: true, shared: false,
        models: [{ providerID: 'anthropic', modelID: 'm1', name: beyond(phase, 'a'), spent: 1 }], resetsAt: Date.parse('2026-11-20T00:00:00.000Z') }] };
    // A harness sign-in has no provider key of its own: the key is declared too.
    const harness = await createOpenCodeHarness({ events: [], usageLimits }, { options: { extraSecretValues: values },
      driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, credentials: 'harness-login' } });
    try {
      const quota: AgentAccountQuotaPort = harness.instance.accountQuota;
      if (quota.kind !== 'query_and_observe') throw new Error('unreachable');
      const snapshot = await quota.query({ signal: new AbortController().signal });
      assert.equal(snapshot.state, 'available');
      if (snapshot.state !== 'available') continue;
      const labels = [snapshot.accountLabel ?? '', ...snapshot.windows.map((window) => window.label)];
      assert.deepEqual(labels.filter((label) => shownInPart(label, values)), [], `${set.name}, phase ${phase}`);
      assert.ok(labels.some((label) => label.includes(KEY.slice(0, 20))), 'a label shows the ordinary run its bound cuts');
      assert.ok(labels.every((label) => label === label.trim()));
    } finally {
      await harness.dispose();
    }
  }
});

test('the turn\'s input summary is the prompt settled whole, then cut: a diverged run the bound falls inside stays ordinary', { timeout: 60_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([])] });
  try {
    // The summary's bound falls 25 characters into a run of the key that diverges after 30: ordinary in the whole prompt,
    // so the cut keeps those 25 characters, never judged again as a run the summary's end leaves pending.
    const { summary: _summary, ...prompt } = openCodeTurn(`${'p'.repeat(1_975)}${KEY.slice(0, 30)}Z tail`);
    const { events } = await collectOpenCodeTurn(await harness.createSession(), prompt);
    const started = events.find((event) => event.type === 'turn.started');
    assert.equal(started?.type === 'turn.started' ? started.payload.message : undefined, `${'p'.repeat(1_975)}${KEY.slice(0, 25)}`);
  } finally {
    await harness.dispose();
  }
});

test('a Console label whose cut would end in a space is published without it, and the snapshot stays available', { timeout: 60_000 }, async () => {
  const usageLimits = { workspace: { id: 'wrk_1', name: `${'a'.repeat(159)} tail`, usageURL: 'https://opencode.ai/workspace/wrk_1/usage' }, budgets: [] };
  const harness = await createOpenCodeHarness({ events: [], usageLimits },
    { driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, credentials: 'harness-login' } });
  try {
    const quota: AgentAccountQuotaPort = harness.instance.accountQuota;
    if (quota.kind !== 'query_and_observe') throw new Error('unreachable');
    const snapshot = await quota.query({ signal: new AbortController().signal });
    assert.equal(snapshot.state, 'available');
    assert.equal(snapshot.state === 'available' ? snapshot.accountLabel : undefined, 'a'.repeat(159));
  } finally {
    await harness.dispose();
  }
});

/** Short credentials learned mid-turn: OpenCode's sign-in variable holds one, which its catalog names only after some fields were published. */
const SHORT = ['7Kq2Lp9X', '7Kq2Lp9Xw', '7Kq2Lp9XwR4t'] as const;

/**
 * A subagent and three calls published before OpenCode names `secret`, then their ends and every other site after it,
 * and the subagent's next execution, a node first published once the credential is known.
 */
function lateSites(secret: string): OpenCodeRecordedEvent[] {
  const text = (filler: string) => `${filler.repeat(5)}${`${secret}Z`.repeat(Math.ceil(4_200 / (secret.length + 1)))} tail`;
  const child = 'ses_bounded_late_child';
  const started = (id: string, name: string, input: Readonly<Record<string, unknown>>): OpenCodeRecordedEvent[] => [
    { event: { type: 'session.tool.input.started', data: { id, assistantMessageID: `msg_${id}`, sessionID, name } } },
    { event: { type: 'session.tool.called', data: { id, assistantMessageID: `msg_${id}`, sessionID, input, executed: true } } }];
  const ended = (id: string): OpenCodeRecordedEvent => ({ event: { type: 'session.tool.success', data: { id, assistantMessageID: `msg_${id}`, sessionID,
    content: [{ type: 'text', text: 'done' }], metadata: {}, executed: true } } });
  return [
    { event: { type: 'session.created', data: { sessionID: child, parentID: sessionID, title: text('o') } } },
    { event: { type: 'session.execution.started', data: { sessionID: child } } },
    ...started('call_late_shell', 'bash', { command: text('c') }), ...started('call_late_fetch', 'webfetch', { url: text('u') }),
    ...started('call_late_task', 'task', { subagent_type: 'general', description: text('d') }),
    { pauseMs: 300 } as never, { event: { type: 'integration.updated', data: { integrationID: 'latecomer' } } },
    ended('call_late_shell'), ended('call_late_fetch'), ended('call_late_task'),
    ...call('call_late_todo', 'todowrite', { todos: [] }, undefined, { todos: [{ content: text('t'), status: 'pending' }] }),
    ...call('call_late_scope', 'read', { path: 'notes.txt' }, { resources: [text('p')], save: [text('s')] }),
    { event: { type: 'tui.toast.show', data: { variant: 'warning', title: text('h'), message: text('m') } } },
    ...form('frm_late_fields', [{ key: 'release', type: 'string', required: true, title: text('l'), description: text('r'), pattern: text('g'), default: text('q') }]),
    { event: { type: 'session.execution.succeeded', data: { sessionID: child } } },
    { event: { type: 'session.execution.started', data: { sessionID: child } } },
    { event: { type: 'session.execution.succeeded', data: { sessionID: child } } },
  ];
}

for (const secret of SHORT) {
  test(`a ${secret.length}-character credential learned mid-turn: the turn completes and no bounded field ends in half of it`, { timeout: 120_000 }, async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-bounded-late-')));
    const late = { id: 'latecomer', name: 'Latecomer', methods: [{ type: 'env', names: ['LATECOMER_API_KEY'] }], connections: [] };
    const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(lateSites(secret))], lateIntegrations: [late], lateIntegrationsDelayMs: 400 } as never, {
      driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), LATECOMER_API_KEY: secret } },
    });
    try {
      const { outputs, events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'), answer);
      const last = events.at(-1);
      assert.equal(last?.type === 'turn.completed' ? last.payload.outcome : undefined, 'completed');
      // Each node's identity stays as first published, the application told once per field of the node published before
      // the credential was known; every other field, the next execution's identity included, is cut at its raw boundary.
      const nodes = events.flatMap((event) => (event.type === 'collaboration.updated' ? [event.payload.node] : []));
      const identities = new Map(nodes.map((node) => [node.collaborationId, new Set<string>()]));
      for (const node of nodes) identities.get(node.collaborationId)!.add(`${node.title}|${node.objective}`);
      assert.deepEqual([...identities.values()].map((identity) => identity.size), [1, 1]);
      assert.equal(events.filter((event) => event.type === 'runtime.warning' && event.payload.code === 'opencode_credential_learned_after_identity').length, 2);
      // What was published before OpenCode named the value could not know it; from the warning on, every field does.
      const known = outputs.findIndex((output) => output.kind === 'event' && output.event.type === 'runtime.warning'
        && output.event.payload.code === 'opencode_credential_learned_after_identity');
      assert.ok(known > 0);
      const nodeOf = (output: AgentProviderOutput) => (output.kind === 'event' && output.event.type === 'collaboration.updated'
        ? output.event.payload.node : undefined);
      const kept = new Set<string>(outputs.slice(0, known).flatMap((output) => nodeOf(output)?.collaborationId ?? []));
      const strings = outputs.slice(known).flatMap((output, index) => publicStrings(output, `[${known + index}]`)
        .filter(([path]) => !(kept.has(nodeOf(output)?.collaborationId ?? '') && /\.node\.(?:title|objective)$/u.test(path))));
      const next = nodes.filter((node) => !kept.has(node.collaborationId));
      assert.ok(next.length > 0 && next.every((node) => !node.title.includes(secret) && !node.objective.includes(secret)), 'the next execution\'s node knows the credential');
      assert.deepEqual(strings.filter(([, value]) => endsInHalf(value, [secret])).map(([path, value]) => `${path}: …${value.slice(-30)}`), []);
      const summaries = events.flatMap((event) => (event.type === 'item.completed' && event.payload.itemKind === 'command_execution'
        ? [event.payload.details?.commandSummary ?? ''] : []));
      assert.equal(summaries.length, 1);
      assert.ok(summaries.every((summary) => !summary.includes(secret)));
    } finally {
      await harness.dispose();
      rmSync(home, { recursive: true, force: true });
    }
  });
}
