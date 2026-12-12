// ------------------------------------------------------------------------------------------------
//                structuralIdentifiers.test.ts - OpenCode's identifiers, digests and vocabulary from its own document, and the drift check (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { OPENCODE_RECORDED_STRUCTURE, openCodeIdentifierSchema } from '../src/node/nativeIdentifiers.js';
import type { OpenCodeDiagnostic } from '../src/node/index.js';
import { OPENCODE_GENERATED_IDENTIFIERS, renderOpenCodeNativeIdentifiers } from './support/generateNativeIdentifiers.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { readOpenCodeOpenApi } from './support/schema.js';

const sorted = (set: ReadonlySet<string> | undefined) => [...(set ?? [])].sort();

/** What OpenCode 2.2.5's document declares; a change in its identifiers, digests or vocabulary fails here first. */
const DECLARED = {
  types: ['Agent.ID', 'Artifact.ID', 'Credential.ID', 'Form.ID', 'InstructionEntry.Key', 'Integration.AttemptID', 'Integration.ID',
    'Integration.MethodID', 'MediaHash', 'Permission.ID', 'PermissionSaved.ID', 'Plugin.ID', 'Project.ID', 'Provider.ID', 'Pty.ID', 'Schedule.ID',
    'Session.ID', 'Session.Message.ID', 'Shell.ID', 'Skill.ID', 'Snapshot.ID', 'WebSearch.ID'],
  digests: ['MediaHash'],
  members: ['agentID', 'artifactID', 'attachmentID', 'attemptID', 'before', 'end', 'id', 'instanceID', 'integrationID', 'messageID',
    'methodID', 'modelID', 'parentID', 'partID', 'pluginID', 'previous', 'projectID', 'providerID', 'ptyID', 'requestID', 'scheduleID', 'sessionID',
    'shellID', 'skill', 'snapshot'],
  positional: ['agent', 'canonical', 'key', 'start'],
  vocabulary: ['_tag', 'activation', 'coverage', 'disabled', 'effect', 'finish', 'format', 'gui', 'method', 'mode', 'more', 'op', 'outcome',
    'outdated', 'per', 'rpc', 'share', 'source', 'status', 'supported', 'tui', 'update', 'updating'],
};

test('the identifiers, digests and vocabulary OpenCode 2.2.5\'s own document declares, nested definitions included, are exactly the pinned set', () => {
  const schema = openCodeIdentifierSchema(readOpenCodeOpenApi());
  assert.ok(schema);
  assert.deepEqual(Object.fromEntries(Object.entries(DECLARED).map(([name]) => [name, sorted(schema[name as keyof typeof schema])])), DECLARED);
});

test('the identifiers and vocabulary generated at build time are current with the recorded document and decide before any document is read', () => {
  assert.equal(readFileSync(OPENCODE_GENERATED_IDENTIFIERS, 'utf8'), renderOpenCodeNativeIdentifiers(readOpenCodeOpenApi()));
  assert.deepEqual({ members: sorted(OPENCODE_RECORDED_STRUCTURE.identifiers), vocabulary: sorted(OPENCODE_RECORDED_STRUCTURE.vocabulary) },
    { members: DECLARED.members, vocabulary: DECLARED.vocabulary });
  const secret = 'target-v1';
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }), [secret]);
  // Members only the document declares (no identifier name), with no document read yet.
  const data = { snapshot: `${secret}0`, skill: `skill-${secret}`, before: `msg_${secret}`, status: secret, note: `uses ${secret}` };
  assert.deepEqual(guard.redactValue(data), { ...data, note: 'uses [REDACTED]' });
  // A provider id at some declarations and a project's absolute path at others: never published as an identifier.
  assert.deepEqual(guard.redactValue({ canonical: `/home/${secret}/project` }), { canonical: '/home/[REDACTED]/project' });
});

test('a new id or digest field anywhere in the document, nested in an inline object or a list, is noticed', () => {
  const document = structuredClone(readOpenCodeOpenApi()) as unknown as { components: { schemas: Record<string, Record<string, unknown>> } };
  const info = document.components.schemas['Form.Info']!;
  info.properties = { ...(info.properties as object), extension: { type: 'object', properties: {
    attachments: { type: 'array', items: { type: 'object', properties: { snapshotRef: { $ref: '#/components/schemas/Snapshot.ID' },
      contentDigest: { $ref: '#/components/schemas/MediaHash' }, note: { type: 'string' } } } },
  } } };
  document.components.schemas['Blob.Hash'] = { type: 'string', pattern: '^[0-9a-f]{40}$' };
  (info.properties as Record<string, unknown>).blob = { $ref: '#/components/schemas/Blob.Hash' };
  const schema = openCodeIdentifierSchema(document)!;
  assert.deepEqual(sorted(schema.members).filter((name) => !DECLARED.members.includes(name)), ['blob', 'contentDigest', 'snapshotRef']);
  assert.deepEqual(sorted(schema.digests), ['Blob.Hash', 'MediaHash']);
});

test('native JSON keeps its keys, the identifiers and digests the document declares and a JSON Schema\'s structure (const, enum, type, format, '
  + 'required, a default among its choices) verbatim; every other value, a free-text default under anyOf of string and null included, is guarded', () => {
  const secret = 'target-v1';
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }), [secret]);
  guard.observeDocument(readOpenCodeOpenApi());
  const data = {
    type: `session.${secret}.called`, [secret]: 'a key OpenCode wrote', id: `prt_${secret}`, sessionID: `ses_${secret}`, snapshot: `${secret}0`,
    status: secret, part: { messageID: `msg_${secret}`, nested: [{ partID: `prt_${secret}ef`, eventIds: [`evt_${secret}`] }],
      note: `uses ${secret} here` },
    requestedSchema: { type: 'object', required: [`project-${secret}`], $id: `urn:${secret}`, properties: {
      [`project-${secret}`]: { type: 'string', format: 'uri', default: `project-${secret}`, enum: [`project-${secret}`], enumNames: [`The ${secret}`],
        pattern: `^${secret}$`, examples: [`e-${secret}`], oneOf: [{ const: `project-${secret}`, title: `The project ${secret}` }], description: `Pick the ${secret}` },
      // A union of string and null offers no choice: its default is free text.
      docs: { anyOf: [{ type: 'string' }, { type: 'null' }], default: `Use ${secret} for the docs bucket` },
      tags: { type: 'array', items: { enum: [`tag-${secret}`, 'b'] }, default: [`tag-${secret}`] },
    } },
  };
  const guarded = guard.redactValue(data);
  const target = data.requestedSchema.properties[`project-${secret}`];
  assert.deepEqual(guarded, { ...data, part: { ...data.part, note: 'uses [REDACTED] here' },
    requestedSchema: { ...data.requestedSchema, $id: 'urn:[REDACTED]', properties: {
      [`project-${secret}`]: { ...target, enumNames: ['The [REDACTED]'], pattern: '^[REDACTED]$', examples: ['e-[REDACTED]'],
        oneOf: [{ const: `project-${secret}`, title: 'The project [REDACTED]' }], description: 'Pick the [REDACTED]' },
      docs: { ...data.requestedSchema.properties.docs, default: 'Use [REDACTED] for the docs bucket' },
      tags: data.requestedSchema.properties.tags,
    } } });
});

test('a nested futureDigest a newer OpenCode adds is left out of every public result and reported by its nested path, never its name or value',
  { timeout: 30_000 }, async () => {
    const call = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_future0001', id: 'call_future0001' };
    const run = async (metadata: Readonly<Record<string, unknown>>) => {
      const diagnostics: OpenCodeDiagnostic[] = [];
      const harness = await createOpenCodeHarness({ version: '2.3.0', events: [openCodeSyntheticTurn([
        { event: { type: 'session.tool.input.started', data: { ...call, name: 'read' } } },
        { event: { type: 'session.tool.success', data: { ...call, content: [{ type: 'text', text: 'done' }], metadata } } },
      ], 'msg_future0001')] }, { options: { extraSecretValues: ['future-protected-value'], onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) } });
      try {
        const { events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Read'));
        const paths = diagnostics.filter(({ reasonCode }) => reasonCode === 'opencode_field_unrecognized').map(({ valuePath }) => valuePath);
        // The provider's own derived ids are seeded per run, and so is the server's password, which a delta's end may hold
        // as a password's possible start: consecutive deltas of one item compare as one.
        const unseeded = JSON.parse(JSON.stringify(events.map(({ occurredAt: _at, ...event }) => event)).replace(/[0-9a-f]{12,}/gu, '#')) as {
          type: string; payload: { itemId?: string; delta?: string } }[];
        const joined = unseeded.reduce<typeof unseeded>((list, event) => {
          const last = list.at(-1);
          if (event.type === 'content.delta' && last?.type === 'content.delta' && last.payload.itemId === event.payload.itemId) {
            return [...list.slice(0, -1), { ...last, payload: { ...last.payload, delta: `${last.payload.delta}${event.payload.delta}` } }];
          }
          return [...list, event];
        }, []);
        return { events: joined, paths, text: JSON.stringify([events, diagnostics]) };
      } finally {
        await harness.dispose();
      }
    };
    const plain = await run({ files: [{ file: 'notes.md' }] });
    const newer = await run({ files: [{ file: 'notes.md', futureDigest: 'future-protected-value-0' }] });
    assert.deepEqual(newer.events, plain.events);
    assert.ok(!newer.text.includes('future-protected-value'));
    assert.deepEqual([plain.paths, newer.paths], [[], ['session.tool.success:data.metadata.files[]']]);
  });
