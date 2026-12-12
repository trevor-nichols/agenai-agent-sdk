// ------------------------------------------------------------------------------------------------
//                mapperRequestQuestions.ts - Codex's user-input questions as elicitation fields - Dependencies: event, payloads
// ------------------------------------------------------------------------------------------------

import {
  AGENT_ELICITATION_FIELDS_MAX_LENGTH,
  AGENT_ELICITATION_OPTIONS_MAX_LENGTH,
  AGENT_PROTOCOL_SUMMARY_MAX_LENGTH,
} from '@agen-ai/agent-protocol';

import { codexLiteralText, codexPublishedText, type CodexPublishedText } from './displayText.js';
import { codexUnlabeledChoice } from './mapperElicitation.js';
import { codexLocalId } from './mapperEvent.js';
import type { CodexProviderRequestContext } from './mapperTypes.js';
import { codexRecord, type CodexJsonObject } from './protocol.js';
import { codexChoiceRequestField, codexTextRequestField, type CodexChoiceDraft, type CodexFieldDraft } from './requestDisplay.js';

// ------------------------------------------------------------------------------------------------
//                Question Fields
// ------------------------------------------------------------------------------------------------

const QUESTION_LABEL_MAX_LENGTH = 200;

export interface CodexQuestionDetails {
  readonly fields: readonly CodexFieldDraft[];
  readonly providerRequestContext: Pick<
    CodexProviderRequestContext,
    'fieldResponseIds' | 'fieldChoiceResponses' | 'freeformFieldIds' | 'questionFields'
  >;
  /** Codex asked more questions, or more choices, than one request carries. */
  readonly omitted?: number;
  /** Codex asked questions that share an id. */
  readonly sharedIds?: true;
}

/** A question's text, else its header, as the policy shows it; every question Codex asks is shown. */
function questionLabel(question: CodexJsonObject): CodexPublishedText {
  for (const text of [question.question, question.header, question.label]) {
    const label = codexPublishedText(text, { role: 'label', maxLength: QUESTION_LABEL_MAX_LENGTH, canonical: false });
    if (label?.text) return label;
  }
  return codexLiteralText('Codex question');
}

/**
 * Every question Codex asks, in Codex's order, as an optional field: Codex's own client lets the person
 * submit with questions unanswered and sends each as an empty answer. Questions beyond the protocol's field
 * limit and choices beyond its option limit are not offered (`omitted`); such a question is sent unanswered.
 * Questions that share an id are each asked (`sharedIds`); Codex's client keys its answers by id, so the
 * answer to the last asked of them is the one Codex receives.
 */
export function userInputDetails(params: CodexJsonObject, requestKey: string): CodexQuestionDetails {
  if (!Array.isArray(params.questions) || params.questions.length === 0) {
    throw new Error('Codex user-input request is missing its questions.');
  }
  const fieldResponseIds: Record<string, string> = {};
  const fieldChoiceResponses: Record<string, Record<string, string>> = {};
  const freeformFieldIds: string[] = [];
  const questionFields: (readonly [string, string | null])[] = [];
  const asked = new Set<string>();
  const fields: CodexFieldDraft[] = [];
  let omitted = Math.max(0, params.questions.length - AGENT_ELICITATION_FIELDS_MAX_LENGTH);
  let sharedIds = false;
  params.questions.forEach((value, index) => {
    const question = codexRecord(value);
    const providerFieldIdentity = question.id;
    if (typeof providerFieldIdentity !== 'string') {
      throw new Error('Codex user-input question is missing its provider field id.');
    }
    if (index >= AGENT_ELICITATION_FIELDS_MAX_LENGTH) {
      questionFields.push([providerFieldIdentity, null]);
      return;
    }
    const repeated = asked.has(providerFieldIdentity);
    sharedIds ||= repeated;
    asked.add(providerFieldIdentity);
    const fieldId = repeated
      ? codexLocalId('request-field-repeat', `${requestKey}:${index}`)
      : codexLocalId('request-field', `${requestKey}:${providerFieldIdentity}`);
    fieldResponseIds[fieldId] = providerFieldIdentity;
    questionFields.push([providerFieldIdentity, fieldId]);
    const optionResponses: Record<string, string> = {};
    const nativeOptions = Array.isArray(question.options) ? question.options : [];
    omitted += Math.max(0, nativeOptions.length - AGENT_ELICITATION_OPTIONS_MAX_LENGTH);
    const choices = nativeOptions.slice(0, AGENT_ELICITATION_OPTIONS_MAX_LENGTH).flatMap((option, optionIndex) => {
      const native = codexRecord(option);
      const providerAnswer = typeof option === 'string' ? option : native.label;
      if (typeof providerAnswer !== 'string') return [];
      const label = codexPublishedText(providerAnswer, { role: 'label', maxLength: QUESTION_LABEL_MAX_LENGTH, canonical: false });
      const description = codexPublishedText(native.description, { role: 'description', maxLength: AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, canonical: false });
      const optionValue = codexLocalId('request-option', `${requestKey}:${providerFieldIdentity}:${optionIndex + 1}:${providerAnswer}`);
      optionResponses[optionValue] = providerAnswer;
      const choice: CodexChoiceDraft = { value: optionValue, label: label?.text ? label : codexUnlabeledChoice(optionIndex),
        ...(description?.text ? { description } : {}) };
      return [choice];
    });
    if (choices.length > 0) fieldChoiceResponses[fieldId] = optionResponses;
    const allowOther = question.isOther === true && choices.length > 0;
    if (allowOther) freeformFieldIds.push(fieldId);
    const label = questionLabel(question);
    const base = {
      fieldId, label, required: false,
      sensitivity: question.isSecret === true ? 'sensitive' as const : 'ordinary' as const,
    };
    fields.push(choices.length > 0
      ? codexChoiceRequestField({ ...base, allowOther, multiple: false, options: choices })
      : codexTextRequestField(base));
  });
  return {
    fields,
    providerRequestContext: {
      fieldResponseIds,
      questionFields,
      ...(Object.keys(fieldChoiceResponses).length > 0 ? { fieldChoiceResponses } : {}),
      ...(freeformFieldIds.length > 0 ? { freeformFieldIds } : {}),
    },
    ...(omitted ? { omitted } : {}),
    ...(sharedIds ? { sharedIds: true as const } : {}),
  };
}
