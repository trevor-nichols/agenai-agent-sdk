// ------------------------------------------------------------------------------------------------
//                questions.ts - AskUserQuestion as one structured elicitation (D2 of MS011)
// ------------------------------------------------------------------------------------------------
// Each question becomes a select field with Claude's option labels, or a text field when it has no
// options (Claude's form variant asks "text" and "number" questions that way). Claude's interface adds
// "Other", so free text is accepted on every select. An option's documented `preview` rides in its
// choice description after Claude's description: the protocol has no preview field. The reply carries
// Claude's questions unchanged and `answers` keyed by Claude's exact question text (Object.fromEntries,
// so texts such as `__proto__` stay own keys). A multi-select answer is joined exactly as Claude joins
// one, and a selected option's preview is reported in `annotations`, as Claude's own form does. Claude's
// form keys its answer state by question text, so questions sharing a text share one answer: each still
// reaches the application, and the last answered one in Claude's order supplies it. No prompt is denied.

import {
  AGENT_ELICITATION_TEXT_VALUE_MAX_LENGTH, AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, parseAgentRequestFieldId,
  type AgentElicitationAnswer, type AgentElicitationField, type AgentRequest,
} from '@agen-ai/agent-protocol';

import type { ClaudeCodeDraft } from '../credentials.js';
import { claudeCodeError } from '../errors.js';
import { nativeArray, nativeRecord, nativeString, type ClaudeCodePermissionResult } from '../sdk/contracts.js';
import { claudeCodeChoiceValues, type ClaudeCodeRequestBuilder, type ClaudeCodeRequestDisplay } from './contracts.js';
import { claudeCodeNonEmpty, claudeCodeProviderFitted, type ClaudeCodeFitted } from '../fit.js';

export const CLAUDE_CODE_QUESTION_DECLINED_TEXT = 'The user declined to answer these questions in the application.';

const LABEL_MAX_LENGTH = 200;

interface Option {
  readonly label: string;
  readonly description: string | undefined;
  readonly preview: string | undefined;
}

interface Question {
  readonly text: string | undefined;
  readonly header: string | undefined;
  readonly multiSelect: boolean;
  readonly options: readonly Option[];
}

function readQuestions(input: Record<string, unknown>): readonly Question[] {
  return nativeArray(input.questions).map((entry) => {
    const record = nativeRecord(entry);
    return {
      text: nativeString(record.question), header: nativeString(record.header), multiSelect: record.multiSelect === true,
      options: nativeArray(record.options).map(nativeRecord).flatMap((choice) => {
        const label = nativeString(choice.label);
        return label === undefined ? [] : [{ label, description: nativeString(choice.description), preview: nativeString(choice.preview) }];
      }),
    };
  });
}

/** Claude's own join for a multi-select answer: entries holding ", " or a quote are JSON-quoted. */
export function claudeCodeJoinAnswers(values: readonly string[]): string {
  return values.map((value) => (value.includes(', ') || value.includes('"') ? JSON.stringify(value) : value)).join(', ');
}

function choiceDescription(option: Option, display: ClaudeCodeRequestDisplay, path: string): ClaudeCodeFitted | undefined {
  return claudeCodeNonEmpty(display.compose([[{ raw: option.description, role: 'elicitation.description' }],
    [{ raw: option.preview, role: 'elicitation.description' }]], '\n\n', AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, path));
}

export function claudeCodeQuestionsBuilder(input: Record<string, unknown>): ClaudeCodeRequestBuilder<ClaudeCodePermissionResult> {
  return (context) => {
    const { display } = context;
    const questions = readQuestions(input);
    const values = questions.map((question) => claudeCodeChoiceValues(question.options.map((option) => option.label)));
    const shownTexts = questions.map((question, index) => display.text(question.text, 'elicitation.question', `fields[${index}].label`));
    const fields: ClaudeCodeDraft<AgentElicitationField>[] = questions.map((question, index) => {
      const path = `fields[${index}]`;
      const shown = shownTexts[index];
      // The question is shown once: its label is cut within the label bound, and a longer question is also the description's.
      const asked = { raw: question.text, role: 'elicitation.question', shown } as const;
      const description = claudeCodeNonEmpty(display.compose([[{ raw: question.header, role: 'elicitation.description' }],
        shown && shown.text.length > LABEL_MAX_LENGTH ? [asked] : []], '\n\n', AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, `${path}.description`));
      const base = {
        fieldId: parseAgentRequestFieldId(`question-${index + 1}`),
        label: (shown && claudeCodeNonEmpty(display.compose([[asked]], '', LABEL_MAX_LENGTH, `${path}.label`))) || claudeCodeProviderFitted(`Question ${index + 1}`),
        ...(description ? { description } : {}),
        required: false, sensitivity: 'ordinary' as const,
      };
      if (question.options.length === 0) return { ...base, kind: 'text', multiline: true, maxLength: AGENT_ELICITATION_TEXT_VALUE_MAX_LENGTH };
      const choices = question.options.map((option, position) => {
        const optionDescription = choiceDescription(option, display, `${path}.options[].description`);
        return {
          value: values[index]![position]!,
          label: display.text(option.label, 'elicitation.option', `${path}.options[].label`) ?? claudeCodeProviderFitted(`Option ${position + 1}`),
          ...(optionDescription ? { description: optionDescription } : {}),
        };
      });
      return question.multiSelect
        ? { ...base, kind: 'multi_select', options: choices, allowOther: true, maxSelections: choices.length + 1 }
        : { ...base, kind: 'single_select', options: choices, allowOther: true };
    });
    const request: ClaudeCodeDraft<AgentRequest> = {
      requestKind: 'elicitation',
      requestId: context.requestId,
      prompt: questions.length === 1 ? shownTexts[0] || claudeCodeProviderFitted('Claude Code has a question.') : claudeCodeProviderFitted('Claude Code has questions for you.'),
      fields: fields.length > 0 ? fields : [{
        fieldId: parseAgentRequestFieldId('continue'), kind: 'confirmation', label: claudeCodeProviderFitted('Continue'), confirmLabel: claudeCodeProviderFitted('Continue'),
        required: false, sensitivity: 'ordinary',
      }],
    };
    const unansweredSupported = context.capabilities.has('ask_user_question_unanswered_v1');
    return {
      request,
      before: [],
      reply(resolution) {
        if (resolution.requestKind !== 'elicitation') {
          return { refused: claudeCodeError('claude_code_resolution_kind_mismatch', 'This Claude Code request is a question.', 'invalid_request') };
        }
        if (resolution.disposition === 'canceled') return { behavior: 'deny', message: CLAUDE_CODE_QUESTION_DECLINED_TEXT };
        const byField = new Map<string, AgentElicitationAnswer>(resolution.answers.map((answer) => [answer.fieldId, answer]));
        const chosen = new Map<string, Readonly<{ answer: string; preview: string | undefined }>>();
        questions.forEach((question, index) => {
          if (question.text === undefined) return;
          const answer = byField.get(`question-${index + 1}`);
          const native = (value: string) => question.options[values[index]!.indexOf(value)];
          const picked = answer?.kind === 'single_select' ? (answer.value === undefined ? [] : [answer.value])
            : answer?.kind === 'multi_select' ? [...answer.values] : [];
          const options = picked.map(native).filter((option): option is Option => option !== undefined);
          const other = answer?.kind === 'single_select' || answer?.kind === 'multi_select' ? answer.other || undefined : undefined;
          const text = answer?.kind === 'text' ? answer.value || undefined
            : answer?.kind === 'multi_select' ? claudeCodeJoinAnswers([...options.map((option) => option.label), ...(other ? [other] : [])]) || undefined
              : options[0]?.label ?? other;
          if (text !== undefined) chosen.set(question.text, { answer: text, preview: options.length === 1 && answer?.kind === 'single_select' ? options[0]!.preview : undefined });
        });
        const skipped = unansweredSupported
          ? [...new Set(questions.flatMap((question) => (question.text === undefined || chosen.has(question.text) ? [] : [question.text])))] : [];
        const annotations = [
          ...[...chosen].flatMap(([text, entry]) => (entry.preview === undefined ? [] : [[text, { preview: entry.preview }] as const])),
          ...skipped.map((text) => [text, { unanswered: 'skipped' }] as const),
        ];
        const updated = Object.fromEntries([
          ...Object.entries(input).filter(([key]) => key !== 'answers' && key !== 'annotations'),
          ['answers', Object.fromEntries([...chosen].map(([text, entry]) => [text, entry.answer]))],
          ...(annotations.length > 0 ? [['annotations', Object.fromEntries(annotations)]] : []),
        ]);
        return { behavior: 'allow', updatedInput: updated };
      },
    };
  };
}
