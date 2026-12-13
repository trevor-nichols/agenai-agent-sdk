// Provider-authored protocol vocabulary has no native display text, even when a credential happens to match it.
const PROTOCOL_MEMBERS = new Set([
  'accounting', 'action', 'algorithm', 'allowanceKind', 'applicationTiming', 'artifactKinds', 'attribution', 'authority',
  'auxiliary', 'category', 'cause', 'changeKind',
  'code', 'component', 'confirmation', 'contentKinds', 'context', 'controlActions', 'decision', 'descendants',
  'disposition', 'domain', 'domains', 'executionMode', 'executionModes', 'fieldKind', 'fieldKinds', 'fileChanges',
  'finality', 'flow', 'flows', 'idempotency', 'integrationKinds', 'interactionMode', 'interactionModes', 'itemKind', 'kind',
  'measurementScope', 'measurementScopes', 'mechanism', 'mediaType', 'mediaTypes', 'method', 'mode', 'modelCalls',
  'modes', 'operationKinds', 'origin', 'outcome', 'owner', 'persistence', 'phase', 'precision', 'providerKey', 'reason',
  'reasonCode', 'reasons', 'reportedCounters', 'requestKind', 'requestState', 'resourceKinds', 'resultKind', 'role',
  'roles', 'rowCoverage', 'schemaProfile', 'scope', 'scopeKind', 'scopeKinds',
  'sensitivity', 'signal', 'source', 'sourceKinds', 'state', 'status', 'streamKind', 'timing', 'trigger', 'triggers',
  'truncationReason', 'turns', 'type', 'unit', 'view', 'viewId',
]);

// Machine identities and digests are protocol data, including native round-trip values.
const PROTOCOL_IDS = new Set([
  'artifactId', 'artifactIds', 'attemptId', 'collaborationId', 'contentId', 'defaultOptionId', 'environmentId', 'extensionId', 'fieldId', 'fieldKey',
  'integrationId', 'invocationId', 'itemId', 'observationId', 'operationId', 'parentCollaborationId', 'populationId',
  'progressId', 'requestId', 'resourceId', 'resourceIds', 'rootCollaborationId', 'scopeId', 'serverId', 'toolId',
  'usageScopeId', 'sourceTurnId', 'rootTurnId', 'sessionId', 'turnId', 'instanceId', 'conversationId', 'historyAnchor',
  'providerResponseId', 'providerLoginId', 'optionId', 'callId', 'parentItemId', 'handle', 'digest', 'hash', 'sha256',
  'requestKey', 'stepId', 'projectId', 'poolId', 'windowId', 'nativeId',
]);

export type CodexPublicationShape = 'protocol' | 'native' | 'error_context' | 'text_formats' | 'capabilities' | 'request_context';

const marked = new WeakMap<object, ReadonlySet<string>>();

export function markCodexProtocolFields(value: object, fields: readonly string[]): void {
  marked.set(value, new Set(fields));
}

const markedNames = new WeakMap<object, ReadonlySet<string>>();

export function markCodexProtocolFieldNames(value: object, names: ReadonlySet<string>): void {
  markedNames.set(value, names);
}

export function codexProtocolFieldName(key: string, owner: object): boolean {
  return markedNames.get(owner)?.has(key) === true || codexProtocolMember(key, owner, 'native');
}

export function codexProtocolMember(key: string, owner: object, shape: CodexPublicationShape): boolean {
  if (marked.get(owner)?.has(key)) return true;
  if (shape === 'capabilities') return true;
  if (shape === 'request_context') return key === 'providerResponseId';
  if (shape === 'native') return false;
  if (shape === 'error_context' && key === 'status') return false;
  if (shape === 'text_formats' && (key === 'prompt' || key === 'arguments')) return true;
  if (key === 'reason' && 'structuredOutput' in owner) return false;
  if (key === 'key' && 'fieldKind' in owner) return true;
  if (key === 'currentValue' && 'fieldKind' in owner && owner.fieldKind === 'single_select') return true;
  if (key === 'id' && 'domain' in owner) return true;
  if (key === 'value' && ('label' in owner || 'algorithm' in owner)) return true;
  return PROTOCOL_MEMBERS.has(key) || PROTOCOL_IDS.has(key) || key.endsWith('At');
}

/** Native JSON is deliberately opaque, including keys that happen to have a protocol field's spelling. */
export function codexMemberShape(key: PropertyKey, owner: object, shape: CodexPublicationShape): CodexPublicationShape {
  if (shape === 'native' || shape === 'capabilities') return shape;
  if (shape === 'request_context') return 'native';
  if (key === 'capabilities') return 'capabilities';
  if (key === 'context') return 'error_context';
  if (key === 'textFormats') return 'text_formats';
  if (key === 'diagnostics' || key === 'errorData' || key === 'data' && 'dataBytes' in owner
    || key === 'value' && 'kind' in owner && (owner.kind === 'json' || owner.kind === 'json_value')) return 'native';
  return 'protocol';
}
