// ------------------------------------------------------------------------------------------------
//                nativeRequests.test.ts - Codex permission and MCP elicitation requests - Dependencies: mapper, resolutionCodec
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseAgentApprovalOptionId,
  parseAgentRequestId,
  parseAgentSessionId,
  parseAgentTurnId,
  type AgentElicitationAnswer,
  type AgentRequest,
} from '@agen-ai/agent-protocol';

import { mapCodexAppServerMessage } from '../src/node/mapper.js';
import type { CodexPendingRequest, CodexRuntimeMappingContext } from '../src/node/mapperTypes.js';
import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { codexResponsePayloadForResolution } from '../src/node/resolutionCodec.js';

const CONTEXT: CodexRuntimeMappingContext = {
  sessionId: parseAgentSessionId('codex-native-request-session'),
  turnId: parseAgentTurnId('codex-native-request-turn'),
  providerThreadId: 'thread-1',
  occurredAt: '2026-11-17T12:00:00.000Z',
  workingDirectory: '/workspace',
};

function openRequest(message: CodexAppServerInboundMessage, providerTurnId = 'turn-1'): {
  readonly request: AgentRequest;
  readonly pending: CodexPendingRequest;
} {
  const mapped = mapCodexAppServerMessage(message, CONTEXT, { providerTurnId });
  const opened = mapped.events.find(({ event }) => event.type === 'request.opened')?.event;
  assert.ok(opened?.type === 'request.opened');
  assert.ok(mapped.pendingRequest);
  return { request: opened.payload.request, pending: mapped.pendingRequest };
}

function answered(pending: CodexPendingRequest, answers: readonly AgentElicitationAnswer[]) {
  return codexResponsePayloadForResolution(pending, {
    requestKind: 'elicitation', requestId: parseAgentRequestId(pending.requestKey), disposition: 'answered', answers,
  });
}

// ------------------------------------------------------------------------------------------------
//                Native Request Mapping
// ------------------------------------------------------------------------------------------------

test('Codex permission requests become approvals that grant exactly the requested permissions for the turn', () => {
  const permissions = { network: { enabled: true }, fileSystem: { entries: [{ access: 'write', path: { type: 'path', path: '/tmp/out' } }] } };
  const { request, pending } = openRequest({
    id: 'permissions-1',
    method: 'item/permissions/requestApproval',
    params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'permissions-tool', cwd: '/workspace', startedAtMs: 1, permissions },
  });
  assert.ok(request.requestKind === 'approval');
  assert.equal(request.subject.kind, 'other');
  assert.equal(request.prompt, 'Approve additional Codex permissions: network access and access to 1 filesystem path.');
  assert.deepEqual(request.options.map(({ optionId }) => optionId), ['turn', 'strictAutoReview', 'session', 'decline']);
  const decide = (optionId: string) => codexResponsePayloadForResolution(pending, {
    requestKind: 'approval', requestId: parseAgentRequestId(pending.requestKey), disposition: 'selected',
    optionId: parseAgentApprovalOptionId(optionId),
  });
  assert.deepEqual(decide('turn'), { permissions, scope: 'turn' });
  assert.deepEqual(decide('strictAutoReview'), { permissions, scope: 'turn', strictAutoReview: true });
  assert.deepEqual(decide('session'), { permissions, scope: 'session' });
  assert.deepEqual(decide('decline'), { permissions: {} });
});

test('Codex MCP form elicitations become typed fields whose answers return native content', () => {
  const { request, pending } = openRequest({
    id: 42,
    method: 'mcpServer/elicitation/request',
    params: {
      threadId: 'thread-1', turnId: null, serverName: 'tickets', mode: 'form', message: 'Create the ticket?',
      requestedSchema: {
        type: 'object',
        required: ['title'],
        properties: {
          title: { type: 'string', title: 'Title' },
          points: { type: 'integer', title: 'Points' },
          urgent: { type: 'boolean', title: 'Urgent' },
          team: { type: 'string', oneOf: [{ const: 'core', title: 'Core' }, { const: 'web', title: 'Web' }] },
          labels: { type: 'array', title: 'Labels', items: { anyOf: [{ const: 'bug', title: 'Bug' }, { const: 'docs', title: 'Docs' }] } },
        },
      },
    },
  }, 'turn-active');
  assert.equal(pending.providerTurnId, 'turn-active');
  assert.ok(request.requestKind === 'elicitation');
  assert.equal(request.prompt, 'tickets: Create the ticket?');
  assert.deepEqual(request.fields.map((field) => [field.label, field.kind, field.required]), [
    ['Title', 'text', true], ['Points', 'text', false], ['Urgent', 'boolean', false],
    ['team', 'single_select', false], ['Labels', 'multi_select', false],
  ]);
  const [title, points, urgent, team, labels] = request.fields;
  const option = (field: typeof team, label: string) => {
    assert.ok(field && (field.kind === 'single_select' || field.kind === 'multi_select'));
    return field.options.find((candidate) => candidate.label === label)!.value;
  };
  assert.deepEqual(answered(pending, [
    { fieldId: title!.fieldId, kind: 'text', value: 'Parser crash' },
    { fieldId: points!.fieldId, kind: 'text', value: '3' },
    { fieldId: urgent!.fieldId, kind: 'boolean', value: true },
    { fieldId: team!.fieldId, kind: 'single_select', value: option(team, 'Web') },
    { fieldId: labels!.fieldId, kind: 'multi_select', values: [option(labels, 'Bug')] },
  ]), { action: 'accept', content: { title: 'Parser crash', points: 3, urgent: true, team: 'web', labels: ['bug'] } });
  assert.throws(() => answered(pending, [{ fieldId: points!.fieldId, kind: 'text', value: '2.5' }]),
    { name: 'CodexAnswerRejectedError', message: 'The MCP server accepts only a whole number for this field.' });
  assert.deepEqual(codexResponsePayloadForResolution(pending, {
    requestKind: 'elicitation', requestId: parseAgentRequestId(pending.requestKey), disposition: 'canceled',
  }), { action: 'cancel' });
});

test('Codex MCP forms offer required properties first within the field limit and are never declined', () => {
  const form = (properties: readonly string[], required: readonly string[]): CodexAppServerInboundMessage => ({
    id: `mcp-${properties.length}-${required.length}`,
    method: 'mcpServer/elicitation/request',
    params: { threadId: 'thread-1', turnId: 'turn-1', serverName: 'tickets', mode: 'form', requestedSchema: {
      type: 'object', required: [...required],
      properties: Object.fromEntries(properties.map((property) => [property, { type: 'string', title: property }])),
    } },
  });
  const names = (count: number) => Array.from({ length: count }, (_, index) => `field_${String(index).padStart(2, '0')}`);
  const { request } = openRequest(form(names(20), ['field_19']));
  assert.ok(request.requestKind === 'elicitation');
  assert.deepEqual(request.fields.map(({ label, required }) => [label, required]),
    [...names(14).map((label) => [label, false]), ['field_19', true], ['Additional answers', false]]);

  const crowded = mapCodexAppServerMessage(form(names(17), names(17)), CONTEXT, { providerTurnId: 'turn-1' });
  assert.equal(crowded.nativeResponses, undefined);
  assert.deepEqual(crowded.events.map(({ event }) => event.type === 'runtime.warning' ? event.payload.code : event.type),
    ['codex_request_display_changed', 'codex_request_choices_limited', 'request.opened', 'turn.state_changed']);
  const opened = crowded.events.find(({ event }) => event.type === 'request.opened')?.event;
  assert.ok(opened?.type === 'request.opened' && opened.payload.request.requestKind === 'elicitation');
  assert.deepEqual(opened.payload.request.fields.map(({ label, required }) => [label, required]),
    [...names(15).map((label) => [label, true]), ['Additional answers', true]]);
});

test('Codex MCP URL elicitations ask the member to continue or decline', () => {
  const { request, pending } = openRequest({
    id: 'mcp-url-1',
    method: 'mcpServer/elicitation/request',
    params: { threadId: 'thread-1', turnId: 'turn-1', serverName: 'github', mode: 'url',
      elicitationId: 'oauth-1', message: 'Authorize GitHub access.', url: 'https://github.example/authorize' },
  });
  assert.ok(request.requestKind === 'elicitation');
  const [action] = request.fields;
  assert.ok(action?.kind === 'single_select');
  assert.equal(action.description, 'https://github.example/authorize');
  assert.deepEqual(action.options.map(({ label }) => label), ['Open and continue', 'Decline']);
  assert.deepEqual(answered(pending, [{ fieldId: action.fieldId, kind: 'single_select', value: action.options[1]!.value }]),
    { action: 'decline' });
});
