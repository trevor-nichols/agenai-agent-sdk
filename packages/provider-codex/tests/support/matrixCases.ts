// ------------------------------------------------------------------------------------------------
//                matrixCases.ts - Each recorded turn changed at one position, and each answer Codex gives the provider - Dependencies: mapperMatrix
// ------------------------------------------------------------------------------------------------

import type { CodexAppServerInboundMessage, CodexAppServerRequest, CodexJsonRpcId } from '../../src/node/protocol.js';
import type { CodexRecordedTurn } from '../../src/testing/index.js';
import {
  UNKNOWN_FIELD, UNKNOWN_MARKER, UNKNOWN_VALUE, changedMessage, envelopePositions, originalAt, schemaPositions, type Position,
} from './mapperMatrix.js';
import type { MatrixFraming } from './matrixInstance.js';

type Segment = 'beforeApproval' | 'approval' | 'afterApproval';

export type MatrixCaseKind = 'enum' | 'discriminator' | 'tag' | 'object' | 'envelope' | 'item enum' | 'item discriminator' | 'item tag'
  | 'unknown notification' | 'unknown request' | 'response envelope' | 'error envelope';

export interface MatrixCase {
  readonly name: string;
  readonly kind: MatrixCaseKind;
  readonly recording: string;
  readonly turn: CodexRecordedTurn;
  readonly position?: Position;
  /** The recorded messages before they were changed. */
  readonly messages?: readonly CodexAppServerInboundMessage[];
  readonly method: string;
  /** The values the change replaced, one per changed message that held a different one. */
  readonly originals?: readonly unknown[];
  /** A server request with a method this provider does not know, which must get method-not-found. */
  readonly unknownRequestId?: string;
  /** Codex's answer to one of the provider's requests, changed at `position`. */
  readonly answer?: Readonly<{ id: CodexJsonRpcId; framing: MatrixFraming }>;
  /** Codex refuses a turn after the continuation, so an error answer is among the answers. */
  readonly refused?: boolean;
}

/** Whether the case changes a classification (a value Codex chose from a set), rather than adding a field or a kind. */
export const changesClassification = (matrixCase: MatrixCase): boolean =>
  matrixCase.position !== undefined && matrixCase.position.kind !== 'object' && matrixCase.answer === undefined;

function withMessage(turn: CodexRecordedTurn, segment: Segment, index: number | undefined, message: CodexAppServerInboundMessage): CodexRecordedTurn {
  if (segment === 'approval') return { ...turn, approval: message as CodexAppServerRequest };
  const messages = [...turn[segment]];
  messages[index!] = message;
  return { ...turn, [segment]: messages };
}

type Located = readonly [Segment, number | undefined, CodexAppServerInboundMessage];

const methodOf = (message: CodexAppServerInboundMessage) => (message as { method: string }).method;
const itemIdOf = (message: CodexAppServerInboundMessage): unknown => (message as { params?: { item?: { id?: unknown } } }).params?.item?.id;
const samePosition = (left: Position, right: Position) => left.kind === right.kind && left.path.join('.') === right.path.join('.');

/** A newer Codex reports an item's new classification on every message of that item. */
function itemWideCases(recording: string, turn: CodexRecordedTurn, messages: readonly Located[]): MatrixCase[] {
  const seen = new Set<string>();
  return messages.flatMap(([, , message]) => {
    const itemId = itemIdOf(message);
    if (typeof itemId !== 'string') return [];
    return schemaPositions(message).filter((position) => position.kind !== 'object' && position.path[1] === 'item').flatMap((position) => {
      const key = `${itemId} ${position.kind} ${position.path.join('.')}`;
      const carriers = messages.filter(([, , other]) => itemIdOf(other) === itemId && schemaPositions(other).some((candidate) => samePosition(candidate, position)));
      if (seen.has(key) || carriers.length < 2) return [];
      seen.add(key);
      return [{
        name: `${recording} item ${itemId} ${key.slice(itemId.length + 1)}`,
        kind: `item ${position.kind}` as MatrixCaseKind,
        recording,
        turn: carriers.reduce((changed, [segment, index, other]) => withMessage(changed, segment, index, changedMessage(other, position)), turn),
        position,
        messages: carriers.map(([, , other]) => other),
        method: methodOf(message),
        originals: [...new Set(carriers.map(([, , other]) => originalAt(other, position)))],
      }];
    });
  });
}

function unknownMethodCases(recording: string, turn: CodexRecordedTurn): MatrixCase[] {
  return ['syntheticUnknown/notification', '$/syntheticUnknown'].flatMap((method) => {
    const notification = { method, params: { [UNKNOWN_FIELD]: UNKNOWN_VALUE } } as unknown as CodexAppServerInboundMessage;
    const requestId = `${UNKNOWN_MARKER}-request-${method}`;
    const request = { id: requestId, method: method.replace('notification', 'request'), params: { [UNKNOWN_FIELD]: UNKNOWN_VALUE } } as unknown as CodexAppServerInboundMessage;
    const at = Math.min(1, turn.beforeApproval.length);
    const inserted = (extra: CodexAppServerInboundMessage) => ({ ...turn, beforeApproval: [...turn.beforeApproval.slice(0, at), extra, ...turn.beforeApproval.slice(at)] });
    return [
      { name: `${recording} unknown notification ${method}`, kind: 'unknown notification', recording, turn: inserted(notification), method },
      { name: `${recording} unknown request ${methodOf(request)}`, kind: 'unknown request', recording, turn: inserted(request), method: methodOf(request), unknownRequestId: requestId },
    ];
  });
}

/** Each recorded turn, changed at every schema position of every message and of every item, plus unknown methods. */
export function matrixCases(recordings: Readonly<Record<string, CodexRecordedTurn>>): readonly MatrixCase[] {
  return Object.entries(recordings).flatMap(([recording, turn]) => {
    const messages: readonly Located[] = [
      ...turn.beforeApproval.map((message, index) => ['beforeApproval', index, message] as const),
      ...(turn.approval ? [['approval', undefined, turn.approval as CodexAppServerInboundMessage] as const] : []),
      ...turn.afterApproval.map((message, index) => ['afterApproval', index, message] as const),
    ];
    const changed = messages.flatMap(([segment, index, message]) => schemaPositions(message).map((position): MatrixCase => ({
      name: `${recording} ${segment}[${index ?? ''}] ${methodOf(message)} ${position.kind} ${position.path.join('.') || '(envelope)'}`,
      kind: position.path.length === 0 ? 'envelope' : position.kind,
      recording,
      turn: withMessage(turn, segment, index, changedMessage(message, position)),
      position,
      messages: [message],
      method: methodOf(message),
      originals: [originalAt(message, position)],
    })));
    return [...changed, ...itemWideCases(recording, turn, messages), ...unknownMethodCases(recording, turn)];
  });
}

/**
 * Each answer Codex gave the provider's own requests in a played session, changed at each position of its
 * JSON-RPC envelope: the answer, its result, and an error answer's error.
 */
export function answerCases(
  recording: string,
  turn: CodexRecordedTurn,
  received: readonly CodexAppServerInboundMessage[],
  requestMethods: ReadonlyMap<string, string>,
  refused: boolean,
): MatrixCase[] {
  return received.flatMap((answer) => {
    if (!('id' in answer) || 'method' in answer || refused !== 'error' in answer) return [];
    const method = requestMethods.get(String(answer.id)) ?? 'an unknown request';
    return envelopePositions(answer).map((position): MatrixCase => ({
      name: `${recording} ${'error' in answer ? 'error answer' : 'answer'} to ${method} #${String(answer.id)} ${position.path.join('.') || '(envelope)'}`,
      kind: 'error' in answer ? 'error envelope' : 'response envelope',
      recording,
      turn,
      position,
      method,
      answer: { id: answer.id, framing: (message) => 'id' in message && !('method' in message) && message.id === answer.id ? changedMessage(message, position) : message },
      ...refused ? { refused } : {},
    }));
  });
}
