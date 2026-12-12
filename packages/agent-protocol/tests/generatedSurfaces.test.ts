// ------------------------------------------------------------------------------------------------
//                generatedSurfaces.test.ts - Export and JSON Schema parity coverage
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import Ajv2020 from 'ajv/dist/2020.js';

import {
  AGENT_PROTOCOL_JSON_SCHEMA_DIALECT,
  AGENT_PROTOCOL_JSON_SCHEMA_REGISTRY,
} from '../src/jsonSchema/index.js';
import {
  safeParseAgentAccountQuotaSnapshot,
  safeParseAgentArtifactDescriptor,
  safeParseAgentCapabilities,
  safeParseAgentCollaborationControlInput,
  safeParseAgentCollaborationNode,
  safeParseAgentCollaborationSpawnInput,
  safeParseAgentConfigurationCatalog,
  safeParseAgentConfigurationSelectionInput,
  safeParseAgentEvent,
  safeParseAgentError,
  safeParseAgentGeneratedResourceDescriptor,
  safeParseAgentIntegrationCatalog,
  safeParseAgentManagedContentCatalog,
  safeParseAgentOperationCatalog,
  safeParseAgentOperationInvocation,
  safeParseAgentOperationResult,
  safeParseAgentRequest,
  safeParseAgentRequestResolution,
  safeParseAgentSessionBinding,
  safeParseAgentSessionConfiguration,
  safeParseAgentSessionDecisionRequest,
  safeParseAgentSessionDecisionResponse,
  safeParseAgentSessionFormRequest,
  safeParseAgentSessionFormResponse,
  safeParseAgentSessionPlanReviewRequest,
  safeParseAgentSessionPlanReviewResponse,
  safeParseAgentSessionRequest,
  safeParseAgentSessionResponse,
  safeParseAgentSessionOpenInput,
  safeParseAgentTurnInputContent,
  safeParseAgentTurnRunInput,
} from '../src/public/index.js';
import { AGENT_PROTOCOL_TEXT_MAX_LENGTH } from '../src/foundation/types.js';
import { dependentCatalog } from './dependentOptions.fixture.js';
import {
  eventFixtureCorpus,
  protocolTimestamp,
  providerCapabilityFixtures,
} from './fixtures.js';
import { sessionDecisionFixture, sessionFormFixture, sessionFormResponseFixture, sessionPlanReviewFixture, sessionPlanReviewResponseFixture } from './sessionInteractions.fixture.js';

const packageManifest = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { readonly exports: Readonly<Record<string, unknown>> };

function stableJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableJson);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, stableJson(item)]),
    );
  }
  return value;
}

test('package exports are explicit and complete', () => {
  assert.deepEqual(Object.keys(packageManifest.exports).sort(), [
    '.',
    './account-quota',
    './artifacts',
    './capabilities',
    './collaboration',
    './commands',
    './configuration',
    './effective-content',
    './environment',
    './events',
    './extensions',
    './integrations',
    './json-schema',
    './managed-content',
    './operations',
    './package.json',
    './requests',
    './resources',
    './session-interactions',
    './sessions',
    './structured-output',
    './turns',
    './usage',
    './zod',
  ]);
  assert.equal(
    Object.keys(packageManifest.exports).some((key) => key.includes('*')),
    false,
  );
});

test('JSON Schema artifacts have stable identity, hashes, and draft 2020-12 shape', () => {
  assert.equal(AGENT_PROTOCOL_JSON_SCHEMA_REGISTRY.length, 42);
  const identities = new Set<string>();
  for (const artifact of AGENT_PROTOCOL_JSON_SCHEMA_REGISTRY) {
    assert.equal(artifact.dialect, AGENT_PROTOCOL_JSON_SCHEMA_DIALECT);
    assert.equal(artifact.schema.$schema, AGENT_PROTOCOL_JSON_SCHEMA_DIALECT);
    assert.equal(artifact.protocolVersion, 14);
    assert.match(artifact.sha256, /^[a-f0-9]{64}$/u);
    assert.equal(
      artifact.sha256,
      createHash('sha256')
        .update(`${JSON.stringify(stableJson(artifact.schema))}\n`)
        .digest('hex'),
    );
    const identity = `${artifact.contractId}:${artifact.direction}`;
    assert.equal(identities.has(identity), false);
    identities.add(identity);
  }
});

test('JSON Schemas compile and agree with the ordinary parsers on shared fixtures', () => {
  const leadingTraversalImage = {
    type: 'image',
    source: {
      type: 'local_file',
      path: '/../etc/passwd',
      mediaType: 'image/png',
      byteSize: 1,
      widthPixels: 1,
      heightPixels: 1,
      sha256: 'a'.repeat(64),
    },
  } as const;
  const fixtures = [
    {
      contractId: 'agenai.agent-protocol.session-decision-request',
      parser: safeParseAgentSessionDecisionRequest,
      accepted: sessionDecisionFixture(),
      rejected: { ...sessionDecisionFixture(), choices: [] },
    },
    {
      contractId: 'agenai.agent-protocol.session-decision-response',
      parser: safeParseAgentSessionDecisionResponse,
      accepted: { kind: 'decision', choiceId: 'grant' },
      rejected: { kind: 'decision', choiceId: 'grant', native: 'trust' },
    },
    {
      contractId: 'agenai.agent-protocol.session-form-request',
      parser: safeParseAgentSessionFormRequest,
      accepted: sessionFormFixture(),
      rejected: { ...sessionFormFixture(), native: 'unadmitted' },
    },
    {
      contractId: 'agenai.agent-protocol.session-form-response',
      parser: safeParseAgentSessionFormResponse,
      accepted: sessionFormResponseFixture(),
      rejected: { ...sessionFormResponseFixture(), native: 'unadmitted' },
    },
    {
      contractId: 'agenai.agent-protocol.session-plan-review-request',
      parser: safeParseAgentSessionPlanReviewRequest,
      accepted: sessionPlanReviewFixture(),
      rejected: { ...sessionPlanReviewFixture(), native: 'unadmitted' },
    },
    {
      contractId: 'agenai.agent-protocol.session-plan-review-response',
      parser: safeParseAgentSessionPlanReviewResponse,
      accepted: sessionPlanReviewResponseFixture(),
      rejected: { ...sessionPlanReviewResponseFixture(), native: 'unadmitted' },
    },
    {
      contractId: 'agenai.agent-protocol.session-request',
      parser: safeParseAgentSessionRequest,
      accepted: sessionDecisionFixture(),
      rejected: { ...sessionDecisionFixture(), native: 'unadmitted' },
    },
    {
      contractId: 'agenai.agent-protocol.session-request',
      parser: safeParseAgentSessionRequest,
      accepted: sessionFormFixture(),
      rejected: { ...sessionFormFixture(), native: 'unadmitted' },
    },
    {
      contractId: 'agenai.agent-protocol.session-request',
      parser: safeParseAgentSessionRequest,
      accepted: sessionPlanReviewFixture(),
      rejected: { ...sessionPlanReviewFixture(), native: 'unadmitted' },
    },
    {
      contractId: 'agenai.agent-protocol.session-response',
      parser: safeParseAgentSessionResponse,
      accepted: { kind: 'decision', choiceId: 'grant' },
      rejected: { ...{ kind: 'decision', choiceId: 'grant' }, native: 'unadmitted' },
    },
    {
      contractId: 'agenai.agent-protocol.session-response',
      parser: safeParseAgentSessionResponse,
      accepted: sessionFormResponseFixture(),
      rejected: { ...sessionFormResponseFixture(), native: 'unadmitted' },
    },
    {
      contractId: 'agenai.agent-protocol.session-response',
      parser: safeParseAgentSessionResponse,
      accepted: sessionPlanReviewResponseFixture(),
      rejected: { ...sessionPlanReviewResponseFixture(), native: 'unadmitted' },
    },
    {
      contractId: 'agenai.agent-protocol.error',
      parser: safeParseAgentError,
      accepted: {
        category: 'authentication',
        code: 'authentication_required',
        message: 'Authentication is required.',
        recovery: { kind: 'user_action', action: 'authenticate' },
      },
      rejected: { code: 'authentication_required', message: 'Authentication is required.', retryable: false },
    },
    {
      contractId: 'agenai.agent-protocol.account-quota-snapshot',
      parser: safeParseAgentAccountQuotaSnapshot,
      accepted: { schemaVersion: 1, sourceId: 'source-a', observedAt: protocolTimestamp, state: 'inapplicable' },
      rejected: { schemaVersion: 1, sourceId: 'source-a', observedAt: protocolTimestamp, state: 'inapplicable', windows: [] },
    },
    {
      contractId: 'agenai.agent-protocol.turn-input-content',
      parser: safeParseAgentTurnInputContent,
      accepted: { parts: [{ type: 'text', text: 'Steer this turn' }] },
      rejected: { parts: [leadingTraversalImage] },
    },
    {
      contractId: 'agenai.agent-protocol.session-binding',
      parser: safeParseAgentSessionBinding,
      accepted: { conversationId: 'native:1' },
      rejected: { conversationId: '' },
    },
    {
      contractId: 'agenai.agent-protocol.session-configuration',
      parser: safeParseAgentSessionConfiguration,
      accepted: {
        kind: 'selected',
        revision: 'config:1',
        catalogRevision: 1,
        selections: [{
          key: 'model',
          fieldRevision: 1,
          value: { fieldKind: 'single_select', optionId: 'native-model' },
        }],
      },
      rejected: { kind: 'managed', revision: '' },
    },
    {
      contractId: 'agenai.agent-protocol.session-open-input',
      parser: safeParseAgentSessionOpenInput,
      accepted: {
        operation: 'create',
        sessionId: 'session:1',
        configuration: { kind: 'managed', revision: 'config:1' },
      },
      rejected: { operation: 'create', sessionId: '' },
    },
    {
      contractId: 'agenai.agent-protocol.turn-run-input',
      parser: safeParseAgentTurnRunInput,
      accepted: {
        turnId: 'turn:1',
        interactionMode: 'default',
        parts: [{ type: 'text', text: 'Hello' }],
      },
      rejected: {
        turnId: 'turn:1',
        interactionMode: 'default',
        parts: [leadingTraversalImage],
      },
    },
    {
      contractId: 'agenai.agent-protocol.request',
      parser: safeParseAgentRequest,
      accepted: {
        requestKind: 'approval',
        requestId: 'request:1',
        prompt: 'p'.repeat(AGENT_PROTOCOL_TEXT_MAX_LENGTH),
        subject: {
          kind: 'other',
          title: 'Proceed',
          itemId: 'item:1',
        },
        options: [{
          optionId: 'approval:allow-once',
          label: 'Allow once',
          decision: 'approved',
          consequence: { kind: 'scoped', persistence: 'once', scope: { kind: 'exact_action' } },
        }],
      },
      rejected: { requestKind: 'unknown' },
    },
    {
      contractId: 'agenai.agent-protocol.request-resolution',
      parser: safeParseAgentRequestResolution,
      accepted: {
        requestKind: 'approval',
        requestId: 'request:1',
        disposition: 'selected',
        optionId: 'approval:allow-once',
      },
      rejected: { requestKind: 'approval', requestId: 'request:1' },
    },
    {
      contractId: 'agenai.agent-protocol.request',
      parser: safeParseAgentRequest,
      accepted: {
        requestKind: 'approval', requestId: 'request:remembered', prompt: 'Remember this decision?',
        subject: { kind: 'tool', title: 'Run a tool', itemId: 'item:remembered' },
        options: ['approved', 'denied'].map((decision) => ({
          optionId: `remembered:${decision}`, label: 'Remember', decision,
          consequence: { kind: 'provider_managed_remembrance', duration: { kind: 'unknown' },
            applicability: { kind: 'unknown' }, explanation: 'x'.repeat(1_000) },
        })),
      },
      rejected: {
        requestKind: 'approval', requestId: 'request:remembered', prompt: 'Remember this decision?',
        subject: { kind: 'tool', title: 'Run a tool', itemId: 'item:remembered' },
        options: [{ optionId: 'remembered:approved', label: 'Remember', decision: 'approved',
          consequence: { kind: 'provider_managed_remembrance', duration: { kind: 'unknown' },
            applicability: { kind: 'unknown' }, explanation: 'x'.repeat(1_001) } }],
      },
    },
    {
      contractId: 'agenai.agent-protocol.operation-catalog',
      parser: safeParseAgentOperationCatalog,
      accepted: {
        revision: 1,
        operations: [{
          operationId: 'operation:session-reset',
          revision: 1,
          kind: 'session_control',
          title: 'Reset session',
          context: 'session',
          timing: 'idle_session',
          executionMode: 'immediate',
          fields: [],
          confirmation: 'required',
          idempotency: 'required',
          resultKind: 'none',
        }],
      },
      rejected: { revision: 0, operations: [] },
    },
    {
      contractId: 'agenai.agent-protocol.operation-invocation',
      parser: safeParseAgentOperationInvocation,
      accepted: {
        invocationId: 'operation-invocation:1',
        operationId: 'operation:session-reset',
        expectedRevision: 1,
        values: [],
      },
      rejected: {
        invocationId: 'operation-invocation:1',
        operationId: 'operation:session-reset',
        expectedRevision: 0,
        values: [],
      },
    },
    {
      contractId: 'agenai.agent-protocol.operation-result',
      parser: safeParseAgentOperationResult,
      accepted: {
        invocationId: 'operation-invocation:1',
        status: 'failed',
        error: {
          category: 'permission',
          code: 'access_denied',
          message: 'Access was denied.',
          recovery: { kind: 'user_action', action: 'review_access' },
        },
      },
      rejected: {
        invocationId: 'operation-invocation:1',
        status: 'unknown',
      },
    },
    {
      contractId: 'agenai.agent-protocol.managed-content-catalog',
      parser: safeParseAgentManagedContentCatalog,
      accepted: { revision: 1, entries: [] },
      rejected: { revision: 0, entries: [] },
    },
    {
      contractId: 'agenai.agent-protocol.configuration-catalog',
      parser: safeParseAgentConfigurationCatalog,
      accepted: {
        revision: 1,
        fields: [{
          key: 'auto_compact',
          revision: 1,
          label: 'Automatic compaction',
          scope: 'session',
          applicationTiming: 'immediate',
          mutable: true,
          fieldKind: 'boolean',
          currentValue: true,
        }],
      },
      rejected: { revision: 0, fields: [] },
    },
    {
      contractId: 'agenai.agent-protocol.configuration-catalog',
      parser: safeParseAgentConfigurationCatalog,
      accepted: dependentCatalog(),
      rejected: {
        revision: 1,
        fields: [{
          key: 'model',
          revision: 1,
          label: 'Model',
          scope: 'session',
          applicationTiming: 'next_session',
          mutable: true,
          fieldKind: 'single_select',
          currentValue: 'luna',
          options: [{
            optionId: 'luna',
            label: 'Luna',
            dependentOptions: [{ fieldKey: 'reasoning_effort', options: [] }],
          }],
        }],
      },
    },
    {
      contractId: 'agenai.agent-protocol.configuration-selection',
      parser: safeParseAgentConfigurationSelectionInput,
      accepted: {
        key: 'auto_compact',
        expectedCatalogRevision: 1,
        expectedFieldRevision: 1,
        value: { fieldKind: 'boolean', value: false },
      },
      rejected: {
        key: 'auto_compact',
        expectedCatalogRevision: 0,
        expectedFieldRevision: 1,
        value: { fieldKind: 'boolean', value: false },
      },
    },
    {
      contractId: 'agenai.agent-protocol.integration-catalog',
      parser: safeParseAgentIntegrationCatalog,
      accepted: {
        revision: 1,
        observedAt: protocolTimestamp,
        integrations: [],
      },
      rejected: {
        revision: 0,
        observedAt: protocolTimestamp,
        integrations: [],
      },
    },
    {
      contractId: 'agenai.agent-protocol.collaboration-node',
      parser: safeParseAgentCollaborationNode,
      accepted: {
        collaborationId: 'collaboration:1',
        rootCollaborationId: 'collaboration:1',
        role: 'delegate',
        title: 'Implementation inspection',
        status: 'failed',
        objective: 'Inspect the implementation.',
        usage: { kind: 'unavailable' },
        outcome: {
          kind: 'failed',
          error: {
            category: 'execution_limit',
            code: 'max_turns',
            message: 'The maximum number of turns was reached.',
            recovery: { kind: 'none' },
          },
        },
        createdAt: protocolTimestamp,
        updatedAt: protocolTimestamp,
        terminalAt: protocolTimestamp,
      },
      rejected: {
        collaborationId: 'collaboration:1',
        rootCollaborationId: 'collaboration:1',
        role: 'unknown',
        title: 'Implementation inspection',
        status: 'queued',
        objective: 'Inspect the implementation.',
        usage: { kind: 'unavailable' },
        createdAt: protocolTimestamp,
        updatedAt: protocolTimestamp,
      },
    },
    {
      contractId: 'agenai.agent-protocol.collaboration-spawn',
      parser: safeParseAgentCollaborationSpawnInput,
      accepted: {
        collaborationId: 'collaboration:2',
        role: 'reviewer',
        title: 'Implementation review',
        objective: 'Review the implementation.',
        createdAt: protocolTimestamp,
      },
      rejected: {
        collaborationId: 'collaboration:2',
        role: 'reviewer',
        title: 'Implementation review',
        objective: '',
        createdAt: protocolTimestamp,
      },
    },
    {
      contractId: 'agenai.agent-protocol.collaboration-control',
      parser: safeParseAgentCollaborationControlInput,
      accepted: { action: 'close', collaborationId: 'collaboration:2' },
      rejected: { action: 'delete', collaborationId: 'collaboration:2' },
    },
    {
      contractId: 'agenai.agent-protocol.generated-resource',
      parser: safeParseAgentGeneratedResourceDescriptor,
      accepted: {
        resourceId: 'resource:1',
        kind: 'image',
        status: 'unavailable',
        displayName: 'Generated preview',
        producer: { kind: 'session', sessionId: 'session:1' },
        createdAt: protocolTimestamp,
        error: {
          category: 'provider',
          code: 'generation_failed',
          message: 'Resource generation failed.',
          recovery: { kind: 'unknown' },
        },
      },
      rejected: {
        resourceId: 'resource:1',
        kind: 'image',
        status: 'pending',
        displayName: '',
        producer: { kind: 'session', sessionId: 'session:1' },
        createdAt: protocolTimestamp,
      },
    },
    {
      contractId: 'agenai.agent-protocol.capabilities',
      parser: safeParseAgentCapabilities,
      accepted: providerCapabilityFixtures.codex,
      rejected: { ...providerCapabilityFixtures.codex, protocolVersion: 10 },
    },
    {
      contractId: 'agenai.agent-protocol.capabilities',
      parser: safeParseAgentCapabilities,
      accepted: { ...providerCapabilityFixtures.codex, requests: {
        ...providerCapabilityFixtures.codex.requests,
        approval: { kind: 'supported', modes: [], providerManagedRemembrance: true },
      } },
      rejected: { ...providerCapabilityFixtures.codex, requests: {
        ...providerCapabilityFixtures.codex.requests,
        approval: { kind: 'supported', modes: [], providerManagedRemembrance: false },
      } },
    },
    {
      contractId: 'agenai.agent-protocol.capabilities',
      parser: safeParseAgentCapabilities,
      accepted: { ...providerCapabilityFixtures.codex, requests: {
        ...providerCapabilityFixtures.codex.requests,
        approval: { kind: 'supported', providerManagedRemembrance: false,
          modes: ['once', 'session', 'workspace'].map((persistence) => ({ persistence, scopeKinds: ['exact_action'] })) },
      } },
      rejected: { ...providerCapabilityFixtures.codex, requests: {
        ...providerCapabilityFixtures.codex.requests,
        approval: { kind: 'supported', providerManagedRemembrance: false,
          modes: ['once', 'session', 'workspace', 'workspace'].map((persistence) => ({ persistence, scopeKinds: ['exact_action'] })) },
      } },
    },
    {
      contractId: 'agenai.agent-protocol.artifact-descriptor',
      parser: safeParseAgentArtifactDescriptor,
      accepted: {
        artifactId: 'artifact:1',
        kind: 'report',
        displayName: 'report.md',
      },
      rejected: { artifactId: '', kind: 'report', displayName: 'report.md' },
    },
    {
      contractId: 'agenai.agent-protocol.event',
      parser: safeParseAgentEvent,
      accepted: eventFixtureCorpus.find((event) => event.type === 'runtime.retrying'),
      rejected: {
        protocolVersion: 3,
        sessionId: 'session:1',
        turnId: 'turn:1',
        occurredAt: protocolTimestamp,
        type: 'progress.updated',
        payload: {
          progressId: ' progress:1 ',
          kind: 'task',
          phase: 'started',
        },
      },
    },
  ] as const;
  const ajv = new Ajv2020({
    allErrors: true,
    strict: true,
    // Precise approval modes use a bounded head-plus-rest tuple.
    strictTuples: false,
    validateFormats: false,
  });

  for (const fixture of fixtures) {
    const artifact = AGENT_PROTOCOL_JSON_SCHEMA_REGISTRY.find(
      (candidate) => candidate.contractId === fixture.contractId,
    );
    assert.ok(artifact, fixture.contractId);
    const validate = ajv.compile(artifact.schema);
    assert.equal(validate(fixture.accepted), true, fixture.contractId);
    const parsed = fixture.parser(fixture.accepted);
    assert.equal(parsed.success, true, fixture.contractId);
    if (parsed.success) assert.deepEqual(parsed.data, fixture.accepted, fixture.contractId);
    assert.equal(validate(fixture.rejected), false, fixture.contractId);
    assert.equal(
      fixture.parser(fixture.rejected).success,
      false,
      fixture.contractId,
    );
  }
});

test('turn JSON Schemas declare decoded inline-image byte-size parity', () => {
  const inlineImage = {
    type: 'image',
    source: {
      type: 'base64',
      data: 'YQ==',
      mediaType: 'image/png',
      byteSize: 2,
      widthPixels: 1,
      heightPixels: 1,
    },
  } as const;
  const cases = [
    {
      contractId: 'agenai.agent-protocol.turn-input-content',
      value: { parts: [inlineImage] },
      parser: safeParseAgentTurnInputContent,
    },
    {
      contractId: 'agenai.agent-protocol.turn-run-input',
      value: {
        turnId: 'turn:inline-image',
        interactionMode: 'default',
        parts: [inlineImage],
      },
      parser: safeParseAgentTurnRunInput,
    },
  ] as const;
  const ajv = new Ajv2020({
    allErrors: true,
    strict: true,
    strictTuples: false,
    validateFormats: false,
  });

  for (const testCase of cases) {
    const artifact = AGENT_PROTOCOL_JSON_SCHEMA_REGISTRY.find(
      (candidate) => candidate.contractId === testCase.contractId,
    );
    assert.ok(artifact, testCase.contractId);
    assert.ok(artifact.parserInvariants.some((invariant) => invariant === 'inline_image_decoded_byte_size'));
    assert.equal(ajv.compile(artifact.schema)(testCase.value), true);
    assert.equal(testCase.parser(testCase.value).success, false);
  }
});

test('session decision JSON Schema declares parser-only identity and encoding bounds', () => {
  const artifact = AGENT_PROTOCOL_JSON_SCHEMA_REGISTRY.find(
    (candidate) => candidate.contractId === 'agenai.agent-protocol.session-decision-request',
  );
  assert.ok(artifact);
  const validate = new Ajv2020({ allErrors: true, strict: true, validateFormats: false }).compile(artifact.schema);
  const request = sessionDecisionFixture();
  const cases = [
    { invariant: 'unique_choice_ids', value: { ...request, choices: [request.choices[0], request.choices[0]] } },
    { invariant: 'utf16_text_lengths', value: { ...request, title: '😀'.repeat(61) } },
    { invariant: 'utf8_field_bytes', value: { ...request, choices: [{ ...request.choices[0], choiceId: '界'.repeat(43) }] } },
    {
      invariant: 'serialized_utf8_bytes',
      value: {
        ...request,
        description: '界'.repeat(4_000),
        choices: Array.from({ length: 16 }, (_, index) => ({
          ...request.choices[0], choiceId: `choice:${index}`, label: '界'.repeat(120), description: '界'.repeat(1_000),
        })),
      },
    },
  ];
  for (const entry of cases) {
    assert.ok(artifact.parserInvariants.some((invariant) => invariant === entry.invariant));
    assert.equal(validate(entry.value), true, entry.invariant);
    assert.equal(safeParseAgentSessionDecisionRequest(entry.value).success, false, entry.invariant);
  }
});

test('capability JSON Schema publishes collection uniqueness and residual parser invariants', () => {
  const artifact = AGENT_PROTOCOL_JSON_SCHEMA_REGISTRY.find(
    (candidate) =>
      candidate.contractId === 'agenai.agent-protocol.capabilities',
  );
  assert.ok(artifact);
  assert.deepEqual(artifact.parserInvariants, [
    'canonical_artifact_kinds',
    'canonical_approval_modes',
    'canonical_approval_scope_kinds',
    'canonical_authentication_flows',
    'canonical_collaboration_control_actions',
    'canonical_collaboration_roles',
    'canonical_configuration_field_kinds',
    'canonical_elicitation_field_kinds',
    'canonical_generated_resource_kinds',
    'canonical_image_input_media_types',
    'canonical_image_input_source_kinds',
    'canonical_integration_kinds',
    'canonical_managed_content_kinds',
    'canonical_operation_execution_modes',
    'canonical_operation_field_kinds',
    'canonical_operation_kinds',
    'canonical_context_compaction_triggers',
    'canonical_context_measurement_scopes',
    'image_input_pixels_bounded_by_dimensions',
    'image_input_total_bytes_admits_max_image',
    'image_input_total_bytes_bounded_by_count',
    'canonical_token_usage_reported_counters',
    'canonical_token_usage_attribution_kinds',
    'unique_token_usage_view_ids',
    'single_authoritative_token_usage_view',
    'token_usage_count_basis_consistency',
  ]);
  const validate = new Ajv2020({
    allErrors: true,
    strict: true,
    strictTuples: false,
    validateFormats: false,
  }).compile(artifact.schema);
  const fixture = providerCapabilityFixtures.fixture;
  const duplicateCollections: readonly Readonly<{
    name: string;
    value: unknown;
  }>[] = [
    {
      name: 'artifact kinds',
      value: {
        ...fixture,
        output: { ...fixture.output, artifactKinds: ['diff', 'diff'] },
      },
    },
    {
      name: 'configuration field kinds',
      value: {
        ...fixture,
        configuration: {
          kind: 'selectable',
          fieldKinds: ['boolean', 'boolean'],
          maxFields: fixture.configuration.maxFields,
        },
      },
    },
    {
      name: 'authentication flows',
      value: {
        ...fixture,
        authentication: {
          kind: 'supported',
          flows: ['device_code', 'device_code'],
        },
      },
    },
  ];
  for (const duplicate of duplicateCollections) {
    assert.equal(validate(duplicate.value), false, duplicate.name);
    assert.equal(
      safeParseAgentCapabilities(duplicate.value).success,
      false,
      duplicate.name,
    );
  }

  assert.equal(fixture.input.images.kind, 'supported');
  const parserOnlyCases = [
    {
      ...fixture,
      configuration: {
        kind: 'selectable',
        fieldKinds: ['single_select', 'boolean'],
        maxFields: fixture.configuration.maxFields,
      },
    },
    {
      ...fixture,
      input: {
        ...fixture.input,
        images: {
          ...fixture.input.images,
          sourceKinds: ['base64', 'url', 'local_file'],
        },
      },
    },
    {
      ...fixture,
      input: {
        ...fixture.input,
        images: {
          ...fixture.input.images,
          mediaTypes: ['image/jpeg', 'image/png', 'image/webp'],
        },
      },
    },
    {
      ...fixture,
      input: {
        ...fixture.input,
        images: {
          ...fixture.input.images,
          maxBytesPerImage: 10,
          maxTotalBytes: 9,
        },
      },
    },
    {
      ...fixture,
      input: {
        ...fixture.input,
        images: {
          ...fixture.input.images,
          maxImages: 2,
          maxBytesPerImage: 10,
          maxTotalBytes: 100,
        },
      },
    },
    {
      ...fixture,
      input: {
        ...fixture.input,
        images: {
          ...fixture.input.images,
          maxWidthPixels: 10,
          maxHeightPixels: 10,
          maxPixelsPerImage: 101,
        },
      },
    },
  ];
  for (const parserOnly of parserOnlyCases) {
    assert.equal(validate(parserOnly), true);
    assert.equal(safeParseAgentCapabilities(parserOnly).success, false);
  }
});

test('event JSON Schema declares residual semantic parser invariants', () => {
  const artifact = AGENT_PROTOCOL_JSON_SCHEMA_REGISTRY.find(
    (candidate) => candidate.contractId === 'agenai.agent-protocol.event',
  );
  assert.ok(artifact);
  assert.deepEqual(artifact.parserInvariants, [
    'failure_quota_category',
    'quota_reset_observation_ordering',
    'serialized_failure_bytes',
    'event_state_correlation',
    'context_usage_bounds',
    'file_change_path_ordering_and_uniqueness',
    'item_detail_identification',
    'item_final_content_position_order',
    'item_final_content_terminal_status',
    'item_final_content_utf8_budget',
    'non_empty_provider_refs',
    'request_semantics',
    'retry_counter_ordering',
    'serialized_bytes',
    'bounded_plain_json_data',
    'structured_value_node_and_depth_limits',
    'structured_value_collection_limits',
    'serialized_utf8_bytes',
    'structured_issue_utf8_bytes',
    'usage_canonical_reasons',
    'usage_exact_requires_complete_coverage',
    'usage_counter_subsets',
    'usage_count_basis_consistency',
    'usage_measurement_matches_view_accounting',
    'usage_initial_epoch_cause',
    'usage_detail_containment',
    'usage_model_row_order_and_reconciliation',
  ]);

  const validate = new Ajv2020({
    allErrors: true,
    strict: true,
    validateFormats: false,
  }).compile(artifact.schema);
  const eventWithPayload = <Payload>(payload: Payload) => ({
    protocolVersion: 14,
    type: 'item.completed',
    sessionId: 'session:1',
    turnId: 'turn:1',
    occurredAt: protocolTimestamp,
    payload,
  });
  const validCommand = eventWithPayload({
    itemId: 'item:command',
    itemKind: 'command_execution',
    status: 'completed',
    details: { commandSummary: 'Run contract tests', exitCode: 0 },
  });
  assert.equal(validate(validCommand), true);
  assert.equal(safeParseAgentEvent(validCommand).success, true);
  const finalContent = [{ streamKind: 'command_output', chunkIndex: 0, text: 'Final capture.' }];
  const final = { ...validCommand, payload: { ...validCommand.payload, finalContent } };
  assert.equal(validate(final), true);
  assert.equal(validate({ ...final, type: 'item.updated' }), false);
  assert.equal(validate({ ...final, payload: {
    ...final.payload, finalContent: [{ streamKind: 'command_output', chunkIndex: 0, text: 'a'.repeat(4_001) }],
  } }), false);
  assert.equal(validate({ ...final, payload: {
    ...final.payload, finalContent: [{ streamKind: 'command_output', text: 'Unindexed' }],
  } }), false);

  for (const structurallyInvalid of [
    eventWithPayload({
      itemId: 'item:command',
      itemKind: 'command_execution',
      status: 'completed',
      attributes: { commandSummary: 'Retired V2 shape' },
    }),
    eventWithPayload({
      itemId: 'item:assistant',
      itemKind: 'assistant_message',
      status: 'completed',
      details: { actionSummary: 'Cross-kind details' },
    }),
    eventWithPayload({
      itemId: 'item:review',
      itemKind: 'review',
      status: 'completed',
    }),
  ]) {
    assert.equal(validate(structurallyInvalid), false);
    assert.equal(safeParseAgentEvent(structurallyInvalid).success, false);
  }

  for (const parserOnlyInvalid of [
    eventWithPayload({
      itemId: 'item:command',
      itemKind: 'command_execution',
      status: 'completed',
      details: { truncated: true },
    }),
    eventWithPayload({
      itemId: 'item:file',
      itemKind: 'file_change',
      status: 'completed',
      details: {
        changes: [
          { path: 'z.ts', changeKind: 'modified' },
          { path: 'a.ts', changeKind: 'modified' },
        ],
      },
    }),
  ]) {
    assert.equal(validate(parserOnlyInvalid), true);
    assert.equal(safeParseAgentEvent(parserOnlyInvalid).success, false);
  }

  const retry = eventFixtureCorpus.find((event) => event.type === 'runtime.retrying');
  assert.ok(retry);
  assert.equal(validate(retry), true);
  const invalidCounters = { ...retry, payload: { ...retry.payload, attempt: 2, maxAttempts: 1 } };
  assert.equal(validate(invalidCounters), true);
  assert.equal(safeParseAgentEvent(invalidCounters).success, false);
  const invalidOwner = { ...retry, payload: { ...retry.payload, owner: 'host' } };
  assert.equal(validate(invalidOwner), false);
  assert.equal(safeParseAgentEvent(invalidOwner).success, false);
});

test('failure JSON Schema declares evidence refinements while enforcing the closed recovery shape', () => {
  const artifact = AGENT_PROTOCOL_JSON_SCHEMA_REGISTRY.find(
    (candidate) => candidate.contractId === 'agenai.agent-protocol.error',
  );
  assert.ok(artifact);
  assert.deepEqual(artifact.parserInvariants, [
    'failure_quota_category',
    'quota_reset_observation_ordering',
    'serialized_failure_bytes',
  ]);
  const validate = new Ajv2020({ allErrors: true, strict: true, validateFormats: false }).compile(artifact.schema);
  const failure = {
    category: 'quota_exhausted',
    code: 'allowance_exhausted',
    message: 'The included allowance was exhausted.',
    recovery: {
      kind: 'wait_for_quota',
      quota: {
        sourceId: 'source:funding',
        poolId: 'pool:included',
        windowId: 'window:weekly',
        observedAt: protocolTimestamp,
      },
    },
  } as const;
  assert.equal(validate(failure), true);
  assert.equal(safeParseAgentError(failure).success, true);
  const invalidShape = { ...failure, recovery: { ...failure.recovery, notBefore: protocolTimestamp } };
  assert.equal(validate(invalidShape), false);
  assert.equal(safeParseAgentError(invalidShape).success, false);
  const invalidApplicability = { ...failure, category: 'budget_exhausted' };
  assert.equal(validate(invalidApplicability), true);
  assert.equal(safeParseAgentError(invalidApplicability).success, false);
});

test('session JSON Schemas enforce action payloads while declaring response correlation refinements', () => {
  const ajv = new Ajv2020({ allErrors: true, strict: true, validateFormats: false });
  const fixtures = [
    {
      contractId: 'agenai.agent-protocol.session-form-response',
      parser: safeParseAgentSessionFormResponse,
      accepted: { kind: 'form', action: 'cancel', choiceId: 'cancel' },
      rejected: { kind: 'form', action: 'cancel', choiceId: 'cancel', answers: [] },
    },
    {
      contractId: 'agenai.agent-protocol.session-form-response',
      parser: safeParseAgentSessionFormResponse,
      accepted: sessionFormResponseFixture(),
      rejected: { kind: 'form', action: 'submit', choiceId: 'submit' },
    },
    {
      contractId: 'agenai.agent-protocol.session-plan-review-response',
      parser: safeParseAgentSessionPlanReviewResponse,
      accepted: { kind: 'plan_review', action: 'approve', choiceId: 'approve', planId: 'plan:1', revision: 'revision:1' },
      rejected: { kind: 'plan_review', action: 'approve', choiceId: 'approve', planId: 'plan:1', revision: 'revision:1', feedback: 'Unadmitted' },
    },
    {
      contractId: 'agenai.agent-protocol.session-plan-review-response',
      parser: safeParseAgentSessionPlanReviewResponse,
      accepted: { kind: 'plan_review', action: 'abandon', choiceId: 'abandon', planId: 'plan:1', revision: 'revision:1' },
      rejected: { kind: 'plan_review', action: 'revise', choiceId: 'revise', planId: 'plan:1', revision: 'revision:1' },
    },
  ];
  for (const fixture of fixtures) {
    const artifact = AGENT_PROTOCOL_JSON_SCHEMA_REGISTRY.find((entry) => entry.contractId === fixture.contractId);
    assert.ok(artifact);
    const validate = ajv.compile(artifact.schema);
    assert.equal(validate(fixture.accepted), true);
    assert.equal(fixture.parser(fixture.accepted).success, true);
    assert.equal(validate(fixture.rejected), false);
    assert.equal(fixture.parser(fixture.rejected).success, false);
  }
  const requestArtifact = AGENT_PROTOCOL_JSON_SCHEMA_REGISTRY.find((entry) => entry.contractId === 'agenai.agent-protocol.session-plan-review-request');
  assert.ok(requestArtifact);
  assert.ok(requestArtifact.parserInvariants.some((entry) => entry === 'unique_choice_actions'));
  const request = sessionPlanReviewFixture();
  const duplicateActions = { ...request, choices: [request.choices[0], { ...request.choices[0], choiceId: 'second-approve' }] };
  assert.equal(ajv.compile(requestArtifact.schema)(duplicateActions), true);
  assert.equal(safeParseAgentSessionPlanReviewRequest(duplicateActions).success, false);
});
