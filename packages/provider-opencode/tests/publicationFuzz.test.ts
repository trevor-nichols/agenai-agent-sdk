// ------------------------------------------------------------------------------------------------
//                publicationFuzz.test.ts - With the redacting policy, credential-shaped OpenCode text never reaches members
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';

import type { AgentRequest, AgentRequestResolution } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderSession } from '@agen-ai/agent-runtime';

import { openCodeRecordingPath, readOpenCodeRecording, type OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, openCodeTurn } from './support/harness.js';
import { redactingPolicy } from './support/policies.js';

type Rec = Record<string, unknown>;
type Holder = readonly [Rec, string];

interface Secret {
  readonly kind: string;
  /** A fragment that must never appear in what the provider publishes under the redacting policy. */
  readonly marker: string;
  readonly value: (n: number) => string;
  /** For ids, which OpenCode never sends with control characters. */
  readonly id?: (n: number) => string;
}

const SECRETS: readonly Secret[] = [
  { kind: 'user-info URL', marker: 'hunter2-pass', value: (n) => `https://deploy:hunter2-pass@mirror${n}.example.com/f` },
  { kind: 'user-info URL with a control character', marker: 'hunter2', value: (n) => `https://deploy:hunter2\u0007pass@mirror${n}.example.com/f`,
    id: (n) => `https://deploy:hunter2pass@mirror${n}.example.com/f` },
  { kind: 'signed URL', marker: '5f1c0a9e7d3b', value: (n) => `https://bucket.s3.amazonaws.com/f${n}?X-Amz-Expires=300&X-Amz-Signature=5f1c0a9e7d3b` },
  { kind: 'scheme-less signed URL', marker: '9a8b7c6d5e', value: (n) => `cdn.example.com/f${n}?sv=2024&sig=9a8b7c6d5e` },
  { kind: 'sk- key', marker: 'Q1w2E3r4T5y6U7i8', value: (n) => `sk-proj-Q1w2E3r4T5y6U7i8n${n}` },
  { kind: 'JWT', marker: 'c2lnbmF0dXJlLXZhbHVl', value: (n) => `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvcGVuY29kZSJ9.c2lnbmF0dXJlLXZhbHVl${n}` },
];

const rec = (value: unknown): Rec | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Rec : undefined;
const list = (value: unknown): Rec[] => Array.isArray(value) ? value.map(rec).filter((entry) => entry !== undefined) : [];
const strings = (holder: Rec | undefined, keys: readonly string[]): Holder[] =>
  holder ? keys.filter((key) => typeof holder[key] === 'string').map((key) => [holder, key] as const) : [];
const entries = (value: unknown): Holder[] => Array.isArray(value)
  ? value.flatMap((entry, index) => typeof entry === 'string' ? [[value as unknown as Rec, String(index)] as const] : []) : [];

interface Field<T> {
  readonly name: string;
  /** `text` keeps OpenCode's text and adds a secret; `id` replaces a value OpenCode reads back exactly. */
  readonly mode: 'text' | 'id';
  /**
   * Tool names decide an item's kind, so they are injected in a second pass of their own: in the first,
   * OpenCode's own tools keep reaching the native mappers that read their input, results and paths.
   */
  readonly classifying?: true;
  readonly find: (input: T) => Holder[];
}

type Event = OpenCodeRecordedEvent['event'];
const form = (event: Event) => event.type === 'form.created' ? rec(event.data.form) : undefined;
const TOOL_INPUT = ['command', 'path', 'filePath', 'pattern', 'query', 'url', 'description', 'agent', 'prompt', 'word', 'patchText'];

/** Every OpenCode event string the turn mapper reads. */
const EVENT_FIELDS: readonly Field<Event>[] = [
  { name: 'assistant text', mode: 'text', find: (e) => e.type === 'session.text.delta' ? strings(e.data, ['delta']) : [] },
  { name: 'tool name', mode: 'text', classifying: true, find: (e) => e.type === 'session.tool.input.started' ? strings(e.data, ['name']) : [] },
  { name: 'tool input', mode: 'text', find: (e) => e.type === 'session.tool.called' ? strings(rec(e.data.input), TOOL_INPUT) : [] },
  { name: 'tool result file', mode: 'text', find: (e) => e.type === 'session.tool.success' ? list(rec(e.data.metadata)?.files).flatMap((f) => strings(f, ['file'])) : [] },
  { name: 'todo', mode: 'text', find: (e) => e.type === 'session.tool.success' ? list(rec(e.data.metadata)?.todos).flatMap((t) => strings(t, ['content'])) : [] },
  { name: 'permission action, resources and patterns', mode: 'text', find: (e) => e.type === 'permission.asked'
    ? [...strings(e.data, ['action']), ...entries(e.data.resources), ...entries(e.data.save)] : [] },
  { name: 'question text', mode: 'text', find: (e) => [...strings(form(e), ['title']), ...list(form(e)?.fields).flatMap((f) => strings(f, ['title', 'description']))] },
  { name: 'question choice text', mode: 'text', find: (e) => list(form(e)?.fields).flatMap((f) => list(f.options).flatMap((o) => strings(o, ['label', 'description']))) },
  { name: 'question choice value', mode: 'id', find: (e) => list(form(e)?.fields).flatMap((f) => list(f.options).flatMap((o) => strings(o, ['value']))) },
  { name: 'question key', mode: 'id', find: (e) => list(form(e)?.fields).flatMap((f) => strings(f, ['key'])) },
  { name: 'subagent title and agent', mode: 'text', find: (e) => e.type === 'session.created' && e.data.parentID ? strings(e.data, ['title', 'agent']) : [] },
];

/** What the installed OpenCode lists, which the configuration catalog offers. */
const CATALOG_FIELDS: readonly Field<Rec>[] = [
  { name: 'agent name and description', mode: 'text', find: (c) => list(rec(c.agents)?.data).flatMap((a) => strings(a, ['name', 'description'])) },
  { name: 'agent id', mode: 'id', find: (c) => list(rec(c.agents)?.data).filter((a) => a.id !== 'plan').flatMap((a) => strings(a, ['id'])) },
  { name: 'model name', mode: 'text', find: (c) => [...list(rec(c.models)?.data), ...list([rec(c.defaultModel)?.data])].flatMap((m) => strings(m, ['name'])) },
  { name: 'model id', mode: 'id', find: (c) => list(rec(c.models)?.data).flatMap((m) => strings(m, ['id'])) },
  { name: 'variant id', mode: 'id', find: (c) => list(rec(rec(c.defaultModel)?.data)?.variants).flatMap((v) => strings(v, ['id'])) },
];

const MCP_SERVER_FIELD = 'MCP server name';

/** OpenCode's own ids, rewritten wherever they occur (gates included) so the recording stays one consistent session. */
const ID_FIELDS: readonly { name: string; prefix: string }[] = [
  { name: 'tool call id', prefix: 'call_' }, { name: 'permission id', prefix: 'per_' }, { name: 'question id', prefix: 'frm_' },
];

function injector(secret: Secret) {
  let counter = 0;
  return { text: () => secret.value(counter++), id: () => (secret.id ?? secret.value)(counter++) };
}

function apply<T>(fields: readonly Field<T>[], input: T, next: ReturnType<typeof injector>, classifying: boolean, coverage: Map<string, number>) {
  for (const field of fields.filter((candidate) => classifying || !candidate.classifying)) {
    const holders = field.find(input);
    coverage.set(field.name, (coverage.get(field.name) ?? 0) + holders.length);
    for (const [holder, key] of holders) holder[key] = field.mode === 'text' ? `${String(holder[key])} ${next.text()}` : next.id();
  }
}

function inject(events: readonly OpenCodeRecordedEvent[], catalogs: Rec, secret: Secret, classifying: boolean, coverage: Map<string, number>) {
  const next = injector(secret);
  let text = JSON.stringify(events);
  for (const field of ID_FIELDS) {
    const ids = new Set(text.match(new RegExp(`"${field.prefix}[A-Za-z0-9]+"`, 'gu')) ?? []);
    for (const quoted of ids) {
      const id = JSON.parse(quoted) as string;
      const replacement = next.id();
      text = text.replaceAll(quoted, JSON.stringify(replacement)).replaceAll(`:${id}"`, `:${replacement}"`);
    }
    coverage.set(field.name, (coverage.get(field.name) ?? 0) + ids.size);
  }
  const injected = JSON.parse(text) as OpenCodeRecordedEvent[];
  if (classifying) {
    // A connected server's name decides which tools are its; its tools carry the name OpenCode derives from it.
    for (const server of list(rec(catalogs.mcp)?.data)) {
      const prefix = `${String(server.name)}_`;
      server.name = next.id();
      for (const { event } of injected) {
        const data = event.data as Rec;
        if (event.type === 'session.tool.input.started' && String(data.name).startsWith(prefix)) {
          data.name = `${String(server.name).replace(/[^A-Za-z0-9_-]/gu, '_')}_${String(data.name).slice(prefix.length)}`;
        }
      }
      coverage.set(MCP_SERVER_FIELD, (coverage.get(MCP_SERVER_FIELD) ?? 0) + 1);
    }
  }
  for (const { event } of injected) apply(EVENT_FIELDS, event, next, classifying, coverage);
  apply(CATALOG_FIELDS, catalogs, next, classifying, coverage);
  return injected;
}

/** Approvals get OpenCode's once; questions their first choice (or text / yes). */
function memberAnswer(request: AgentRequest): AgentRequestResolution {
  if (request.requestKind === 'approval') return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: 'once' as never };
  return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered', answers: request.fields.map((field) =>
    field.kind === 'single_select' ? { fieldId: field.fieldId, kind: 'single_select' as const, value: field.options[0]!.value }
      : field.kind === 'boolean' ? { fieldId: field.fieldId, kind: 'boolean' as const, value: true }
        : { fieldId: field.fieldId, kind: 'text' as const, value: 'ok' }) };
}

/**
 * Where OpenCode's own identifiers are published as OpenCode wrote them, never shown to the policy (D33): catalog option
 * ids, provider references and the paths of file changes. A planted value there is OpenCode's identifier, not text.
 */
const IDENTIFIER_KEYS = new Set(['optionId', 'itemId', 'requestId']);

/** The paths OpenCode wrote into tool calls and results, as published: relative to the workspace. */
function nativePaths(events: readonly OpenCodeRecordedEvent[]): Set<string> {
  const paths = events.flatMap(({ event }) => event.type === 'session.tool.called' ? strings(rec(event.data.input), ['path', 'filePath', 'file'])
    : event.type === 'session.tool.success' ? list(rec(event.data.metadata)?.files).flatMap((file) => strings(file, ['file'])) : []);
  return new Set(paths.map(([holder, key]) => String(holder[key]).replace(/^\/srv\/agenai\/workspace\//u, '')));
}

/**
 * Strings carrying `marker` outside identifier positions. A path is one only where it is a path OpenCode wrote, as a
 * file change's path or as the summary that names it.
 */
function outsideIdentifiers(value: unknown, marker: string, paths: ReadonlySet<string>, key = ''): string[] {
  if (typeof value === 'string') {
    if (!value.includes(marker) || IDENTIFIER_KEYS.has(key)) return [];
    return (key === 'path' || key === 'actionSummary') && paths.has(value) ? [] : [`${key}: ${value}`];
  }
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([name, entry]) => outsideIdentifiers(entry, marker, paths, Array.isArray(value) ? key : name));
}

/** Fails with where the secret appeared in what a member can see: outputs, the catalog and inspected collaboration nodes. */
async function assertNotPublished(session: AgentProviderSession, outputs: readonly AgentProviderOutput[], secret: Secret, source: string,
  paths: ReadonlySet<string>) {
  const nodes = outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'collaboration.updated' ? [output.event.payload.node] : []);
  const inspected = await Promise.all(nodes.map(({ collaborationId }) => session.collaboration.kind === 'supported'
    && session.collaboration.controlCollaboration({ control: { action: 'inspect', collaborationId } })));
  const catalog = session.configuration.kind === 'selectable' ? await session.configuration.listConfiguration() : null;
  const text = JSON.stringify([catalog, inspected, ...outputs.map((output) => output.kind === 'event' ? output.event : output.kind !== 'artifact' ? null
    : [output.candidate.descriptor, output.candidate.source.kind === 'bytes' ? Buffer.from(output.candidate.source.bytes).toString('utf8') : null])]);
  assert.deepEqual(outsideIdentifiers(JSON.parse(text), secret.marker, paths).map((entry) => entry.slice(0, 280)), [],
    `${secret.kind} reached a member from ${source}`);
}

const RECORDINGS = [['native-turn', 'default'], ['todos-mcp-question-subagent', 'default'], ['plan-agent', 'plan']] as const;
const NATIVE_ITEM_KINDS = ['collaboration_tool_call', 'command_execution', 'dynamic_tool_call', 'file_change', 'mcp_tool_call', 'web_search'];

test('credential-shaped text in every OpenCode field the adapter reads never reaches a member, and OpenCode receives its own values', async (t: TestContext) => {
  const coverage = new Map<string, number>();
  const firstPassKinds = new Set<string>();
  let exactSecretReplies = 0;
  for (const secret of SECRETS) {
    for (const [recording, mode] of RECORDINGS) {
      for (const [classifying, policy] of [[false, redactingPolicy], [true, redactingPolicy], [false, undefined]] as const) {
        const catalogs = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')) as Rec;
        const events = inject(readOpenCodeRecording(recording), catalogs, secret, classifying, coverage);
        const harness = await createOpenCodeHarness({ events: [events], catalogs }, policy ? { options: { displayPolicy: policy } } : {});
        try {
          const session = await harness.createSession();
          const outputs: AgentProviderOutput[] = [];
          const execution = session.startTurn(openCodeTurn('Work', '1', mode));
          for await (const output of execution.outputs) {
            outputs.push(output);
            if (output.kind === 'event' && output.event.type === 'request.opened') await execution.resolveRequest({ resolution: memberAnswer(output.event.payload.request) });
          }
          assert.equal(outputs.flatMap((output) => output.kind === 'event' ? [output.event.type] : []).at(-1), 'turn.completed', `${secret.kind} ${recording}`);
          for (const output of classifying ? [] : outputs) {
            if (output.kind === 'event' && output.event.type === 'item.completed') firstPassKinds.add(output.event.payload.itemKind);
          }
          // Without a policy OpenCode's text is published as written (D33); OpenCode still receives its own values.
          if (policy) await assertNotPublished(session, outputs, secret, recording, nativePaths(events));
          const asked = events.flatMap(({ event }) => form(event) ? [form(event)!] : []);
          for (const reply of harness.requests().filter((entry) => /\/form\/[^/]+\/reply$/u.test(entry.path ?? ''))) {
            const question = asked.find((candidate) => reply.path.includes(`/form/${encodeURIComponent(String(candidate.id))}/`));
            const [field] = list(question?.fields);
            assert.deepEqual(reply.body, { answer: { [String(field?.key)]: list(field?.options)[0]?.value } }, 'OpenCode reads back its own key and value');
            if (JSON.stringify(reply.body).includes(secret.marker)) exactSecretReplies += 1;
          }
          const expected = events.filter(({ event }) => event.type === 'permission.asked').map(({ event }) => [event.data.id, 'once']);
          const decisions = harness.requests().filter((entry) => /\/permission\/[^/]+\/reply$/u.test(entry.path ?? ''))
            .map((entry) => [decodeURIComponent(String(entry.path.split('/').at(-2))), entry.body.decision]);
          assert.deepEqual(decisions, expected);
        } finally {
          await harness.dispose();
        }
      }
    }
  }
  t.diagnostic(`field coverage (injections over ${SECRETS.length} shapes): ${[...coverage].map(([name, count]) => `${name}=${count}`).join(', ')}`);
  assert.deepEqual([...EVENT_FIELDS, ...CATALOG_FIELDS, ...ID_FIELDS, { name: MCP_SERVER_FIELD }].filter(({ name }) => !coverage.get(name)).map(({ name }) => name), []);
  assert.deepEqual(NATIVE_ITEM_KINDS.filter((kind) => !firstPassKinds.has(kind)), [], 'the first pass reaches every tool mapper');
  assert.ok(exactSecretReplies >= 2 * SECRETS.length, 'questions whose OpenCode keys and values carry credentials were answered with and without a policy');
});
