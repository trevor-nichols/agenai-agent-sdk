// ------------------------------------------------------------------------------------------------
//                mapperElicitation.ts - Codex MCP server elicitation requests - Dependencies: event
// ------------------------------------------------------------------------------------------------

import {
  AGENT_PROTOCOL_TEXT_MAX_LENGTH,
  type AgentAnsweredElicitationResolution,
} from '@agen-ai/agent-protocol';

import { codexLocalId } from './mapperEvent.js';
import { codexGuardedText, codexGuardedValue, codexJoinPublishedText, codexLiteralText, codexPublishedText, type CodexPublishedText } from './displayText.js';
import type { CodexMcpFieldResponse, CodexMcpOverflowProperty, CodexMcpProperty, CodexProviderRequestContext } from './mapperTypes.js';
import type { CodexJsonObject, CodexJsonRpcId, CodexJsonValue } from './protocol.js';
import { codexJsonRpcIdKey, codexString, codexTurnId } from './protocol.js';
import { codexReplyRecord } from './replyRecord.js';
import { assertCodexMcpAnswerBounds, CodexAnswerRejectedError } from './requestAnswers.js';

// ------------------------------------------------------------------------------------------------
//                Request Identity
// ------------------------------------------------------------------------------------------------

export const CODEX_MCP_ELICITATION_METHOD = 'mcpServer/elicitation/request';
const SERVER_NAME_MAX_LENGTH = 120;
/** JSON's own number grammar: the number the person typed is sent as written, never reinterpreted. */
const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;

/** MCP elicitations carry no item id and may lack a turn id, so the JSON-RPC id, with its type, keeps them distinct. */
export function codexMcpElicitationRequestKey(params: CodexJsonObject, jsonRpcId: CodexJsonRpcId): string {
  return codexLocalId('request', [
    CODEX_MCP_ELICITATION_METHOD,
    codexString(params.threadId) ?? '',
    codexTurnId(params) ?? '',
    codexString(params.serverName) ?? '',
    codexJsonRpcIdKey(jsonRpcId) ?? '',
  ].join('\u0000'));
}

function serverLabel(params: CodexJsonObject): CodexPublishedText | undefined {
  return codexGuardedText(params.serverName, { role: 'name', maxLength: SERVER_NAME_MAX_LENGTH, canonical: true });
}

export function codexMcpElicitationServerName(params: CodexJsonObject): string {
  return serverLabel(params)?.text ?? 'An MCP server';
}

export function codexMcpElicitationPrompt(params: CodexJsonObject): CodexPublishedText {
  const server = serverLabel(params) ?? codexLiteralText('An MCP server');
  const message = codexPublishedText(params.message, {
    role: 'prompt', maxLength: AGENT_PROTOCOL_TEXT_MAX_LENGTH - server.text.length - 2, canonical: false,
  });
  return message?.text ? codexJoinPublishedText(server, ': ', message) : codexJoinPublishedText(server, ' needs input to continue.');
}

// ------------------------------------------------------------------------------------------------
//                Choice Labels
// ------------------------------------------------------------------------------------------------

/** A choice whose label shows nothing is still offered and answered with Codex's value; the protocol requires a label. */
export function codexUnlabeledChoice(index: number): CodexPublishedText {
  return codexJoinPublishedText('Option ', codexGuardedValue(String(index + 1)));
}

// ------------------------------------------------------------------------------------------------
//                Response Codec
// ------------------------------------------------------------------------------------------------

function choiceValue(response: CodexMcpFieldResponse, selected: string): string {
  if (!response.choices || !Object.hasOwn(response.choices, selected)) {
    throw new Error('Codex MCP elicitation response contains an unknown choice.');
  }
  return response.choices[selected]!;
}

function numberValue(response: CodexMcpFieldResponse, text: string): number {
  const number = JSON_NUMBER.test(text) ? Number(text) : Number.NaN;
  if (!Number.isFinite(number) || (response.type === 'integer' && !Number.isInteger(number))) {
    throw new CodexAnswerRejectedError(response.type === 'integer'
      ? 'The MCP server accepts only a whole number for this field.'
      : 'The MCP server accepts only a number for this field.');
  }
  return number;
}

function contentValue(response: CodexMcpFieldResponse, answer: AgentAnsweredElicitationResolution['answers'][number]): CodexJsonValue {
  if (answer.kind === 'text' && response.type === 'string') return answer.value;
  if (answer.kind === 'text' && (response.type === 'number' || response.type === 'integer')) return numberValue(response, answer.value);
  if (answer.kind === 'boolean' && response.type === 'boolean') return answer.value;
  if (answer.kind === 'single_select' && answer.value !== undefined && response.type === 'choice') {
    return choiceValue(response, answer.value);
  }
  if (answer.kind === 'multi_select' && response.type === 'choices') {
    return answer.values.map((value) => choiceValue(response, value));
  }
  throw new Error('Codex MCP elicitation response has an invalid answer.');
}

/** The reply body for a chosen action: Codex's client's own body where it sends more than the action. */
function actionResponse(response: CodexMcpFieldResponse, selected: string): CodexJsonValue {
  const action = choiceValue(response, selected);
  return response.replies && Object.hasOwn(response.replies, selected) ? response.replies[selected] as CodexJsonValue : { action };
}

function validOverflowValue(field: CodexMcpProperty, value: unknown): value is CodexJsonValue {
  const enumValue = (candidate: unknown): candidate is string => typeof candidate === 'string' && field.values.includes(candidate);
  switch (field.type) {
    case 'choice': return enumValue(value);
    case 'choices': return Array.isArray(value) && value.every(enumValue);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'string': return typeof value === 'string';
    case 'boolean': return typeof value === 'boolean';
  }
}

function overflowAnswers(text: string, properties: Readonly<Record<string, CodexMcpOverflowProperty>>): (readonly [string, CodexJsonValue])[] {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new CodexAnswerRejectedError('Additional answers must be a JSON object.'); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new CodexAnswerRejectedError('Additional answers must be a JSON object.');
  }
  return Object.entries(value).map(([key, input]) => {
    const field = Object.hasOwn(properties, key) ? properties[key] : undefined;
    if (!field) throw new CodexAnswerRejectedError('An additional answer does not match its Codex field.');
    const nativeChoice = (candidate: unknown) => typeof candidate === 'string' && Object.hasOwn(field.choiceAliases, candidate)
      ? field.choiceAliases[candidate] : candidate;
    const answer = field.type === 'choice' ? nativeChoice(input)
      : field.type === 'choices' && Array.isArray(input) ? input.map(nativeChoice) : input;
    if (!validOverflowValue(field, answer)) {
      throw new CodexAnswerRejectedError('An additional answer does not match its Codex field.');
    }
    assertCodexMcpAnswerBounds(field.bounds, answer);
    return [field.name, answer];
  });
}

/** `null` is Codex's own cancel, for a request nobody answered. */
export function codexMcpElicitationResponse(
  context: CodexProviderRequestContext | undefined,
  resolution: AgentAnsweredElicitationResolution | null,
): CodexJsonValue {
  if (resolution === null) return { action: 'cancel' };
  const fields = context?.mcpFields;
  if (!context || !fields) throw new Error('Codex MCP elicitation response context is unavailable.');
  const content: (readonly [string, CodexJsonValue])[] = [];
  for (const answer of resolution.answers) {
    if (answer.kind === 'text' && answer.fieldId === context.mcpOverflow?.fieldId) {
      content.push(...overflowAnswers(answer.value, context.mcpOverflow.properties));
      continue;
    }
    if (!Object.hasOwn(fields, answer.fieldId)) {
      throw new Error('Codex MCP elicitation response does not match the pending fields.');
    }
    const response = fields[answer.fieldId]!;
    if (response.type === 'action') {
      if (answer.kind !== 'single_select' || answer.value === undefined) {
        throw new Error('Codex MCP elicitation response has an invalid action.');
      }
      return actionResponse(response, answer.value);
    }
    const value = contentValue(response, answer);
    assertCodexMcpAnswerBounds(response.bounds, value);
    content.push([response.property, value]);
  }
  const answered = new Set(content.map(([name]) => name));
  if (context.mcpProperties?.some((field) => field.required && !answered.has(field.name))) {
    throw new CodexAnswerRejectedError('An answer is required for each required MCP field.');
  }
  return { action: 'accept', content: codexReplyRecord(content) };
}
