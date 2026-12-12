// ------------------------------------------------------------------------------------------------
//                approvalOptions.ts - Codex's own approval decisions as request options (MS007-D4)
// ------------------------------------------------------------------------------------------------

import {
  AGENT_APPROVAL_DESCRIPTION_MAX_LENGTH,
  AGENT_APPROVAL_LABEL_MAX_LENGTH,
  AGENT_APPROVAL_OPTIONS_MAX_LENGTH,
  AGENT_PROTOCOL_ID_MAX_LENGTH,
  parseAgentApprovalOptionId,
  type AgentApprovalOption,
  type AgentJsonValue,
} from '@agen-ai/agent-protocol';

import { boundCodexText, codexDelimitedValues, codexGuardedText, codexJoinPublishedText, codexJsonText, codexLiteralText,
  codexPromptFieldEdited, codexPublishedComposition, codexWithoutComposedCredentials, type CodexPublishedText } from './displayText.js';
import { CODEX_MCP_ELICITATION_METHOD } from './mapperElicitation.js';
import { safeCodexBoundedText } from './mapperPayloads.js';
import { codexRecord, codexString, type CodexJsonObject, type CodexJsonValue } from './protocol.js';
import type { CodexRequestWording } from './requestDisplay.js';

type ApprovalOptionDraft = CodexRequestWording<AgentApprovalOption>;

/**
 * One option a request offers and Codex's own value for it: the decision Codex listed (amendment objects
 * included) for command and file-change prompts, the scope (`null` declines) for permissions prompts, the
 * whole reply body for MCP tool-call prompts.
 */
export interface CodexApprovalOption {
  readonly option: ApprovalOptionDraft;
  readonly decision: AgentJsonValue;
}

export interface CodexApprovalChoices {
  readonly options: readonly CodexApprovalOption[];
  /** Codex's own value for a canceled request and for requests a turn leaves open. */
  readonly cancel: AgentJsonValue;
  /** Codex's own value when the person cancels the prompt, where Codex's client sends a different one. */
  readonly userCancel?: AgentJsonValue;
  /** What a permissions prompt asked for, granted exactly when the user allows it. */
  readonly permissions?: AgentJsonValue;
  /** Decisions beyond the protocol's option limit; the request reports them once. */
  readonly withheld: number;
  /** Codex listed its decisions in a shape the provider cannot read; the request reports it once. */
  readonly unread?: true;
}

/**
 * The response body Codex expects for the chosen value, in the method's own shape. A permissions grant is
 * its scope, or the scope and review fields Codex's client sends with it (`null` declines).
 */
export function codexApprovalResponse(method: string, decision: AgentJsonValue, permissions: AgentJsonValue | undefined): AgentJsonValue {
  if (method === CODEX_MCP_ELICITATION_METHOD) return decision;
  if (method !== CODEX_PERMISSIONS_APPROVAL_METHOD) return { decision };
  if (decision === null) return { permissions: {} };
  return { permissions: permissions ?? {}, ...(typeof decision === 'string' ? { scope: decision } : codexRecord(decision)) } as AgentJsonValue;
}

export const CODEX_PERMISSIONS_APPROVAL_METHOD = 'item/permissions/requestApproval';

const EXECPOLICY_EXPLANATION = 'Codex adds an exec-policy rule that allows commands starting with: ';
const NETWORK_EXPLANATION = 'Codex records a network rule to allow .';
const PROPOSED_RULE_EXPLANATION = 'Codex records the rule it proposed: ';
const UNKNOWN_DECISION_EXPLANATION = 'Codex applies its own decision; the provider does not know whether Codex remembers it: ';
/** Codex's names for the decisions that refuse, as Codex spells them; any other decision Codex offers is a way to go ahead. */
const REFUSING_DECISION = /^(?:decline|deny|reject|cancel|abort)/u;
const CANONICAL_OPTION_ID = /^(?![\s\S]*[\u0000-\u001F\u007F-\u009F])\S(?:[\s\S]*\S)?$/u;

/**
 * The decisions Codex itself offers for a prompt that lists none (`availableDecisions` absent or `null`):
 * Codex 0.167.2's `default_available_decisions` for command prompts, the accept, decline and cancel core
 * lists for a `humanCommand` checkpoint, and the accept, accept for the session and cancel Codex's client
 * offers for every file-change prompt, which lists none.
 */
function documentedDecisions(params: CodexJsonObject, subject: 'command' | 'file_change'): readonly CodexJsonValue[] {
  if (subject === 'file_change') return ['accept', 'acceptForSession', 'cancel'];
  if (params.kind === 'humanCommand') return ['accept', 'decline', 'cancel'];
  if (params.networkApprovalContext != null) {
    const amendments = Array.isArray(params.proposedNetworkPolicyAmendments) ? params.proposedNetworkPolicyAmendments : [];
    const allow = amendments.find((amendment) => codexRecord(amendment).action === 'allow');
    return [
      'accept',
      'acceptForSession',
      ...(allow === undefined ? [] : [{ applyNetworkPolicyAmendment: { network_policy_amendment: allow } }]),
      'cancel',
    ];
  }
  if (params.additionalPermissions != null) return ['accept', 'cancel'];
  const execpolicy = params.proposedExecpolicyAmendment;
  return ['accept', ...(Array.isArray(execpolicy) ? [{ acceptWithExecpolicyAmendment: { execpolicy_amendment: execpolicy } }] : []), 'cancel'];
}

/** `prefix` and as much of `subject` as the label bound allows, both of its ends kept visible. */
function boundedLabel(prefix: 'Always allow ' | 'Always deny ', subject: CodexPublishedText): CodexPublishedText {
  const bounded = boundCodexText(subject, { maxLength: AGENT_APPROVAL_LABEL_MAX_LENGTH - prefix.length, canonical: false, preserveEnds: true });
  if (bounded?.truncated) codexPromptFieldEdited('label');
  return codexJoinPublishedText(prefix, bounded ?? '');
}

export function codexOnceOption(optionId: string, label: CodexPublishedText, decision: 'approved' | 'denied', description?: CodexPublishedText): ApprovalOptionDraft {
  return Object.freeze({
    optionId: parseAgentApprovalOptionId(optionId),
    label,
    ...(description === undefined ? {} : { description }),
    decision,
    consequence: Object.freeze({ kind: 'scoped', persistence: 'once', scope: Object.freeze({ kind: 'exact_action' }) }),
  });
}

export function codexRememberedOption(optionId: string, label: CodexPublishedText, decision: 'approved' | 'denied', explanation: CodexPublishedText): ApprovalOptionDraft {
  return Object.freeze({
    optionId: parseAgentApprovalOptionId(optionId),
    label,
    decision,
    consequence: Object.freeze({
      kind: 'provider_managed_remembrance',
      duration: Object.freeze({ kind: 'unknown' }),
      applicability: Object.freeze({ kind: 'unknown' }),
      explanation,
    }),
  });
}

/** Codex's own value as text, within what remains of the explanation bound after `prefix`. */
function nativeText(value: CodexJsonValue, prefix: string): CodexPublishedText {
  return codexPublishedComposition(typeof value === 'string' ? value : codexJsonText(value), {
    role: 'decision', maxLength: AGENT_APPROVAL_DESCRIPTION_MAX_LENGTH - prefix.length, canonical: true,
  }) ?? codexLiteralText('its value is not shown');
}

function amendmentCommand(value: unknown): CodexPublishedText | undefined {
  const parts = codexRecord(value).execpolicy_amendment;
  return Array.isArray(parts) && parts.every((part) => typeof part === 'string') && parts.some((part) => part.trim())
    ? codexPublishedComposition(codexDelimitedValues(parts, ' '), {
        role: 'command', maxLength: AGENT_APPROVAL_DESCRIPTION_MAX_LENGTH - EXECPOLICY_EXPLANATION.length, canonical: true,
      })
    : undefined;
}

type DecisionOption = Readonly<{ optionId: string; build: (optionId: string) => ApprovalOptionDraft }>;

/** Codex's name for a decision: the string itself, or the one key of an object decision. */
function decisionName(decision: CodexJsonValue): string {
  if (typeof decision === 'string') return decision;
  const keys = Object.keys(codexRecord(decision));
  return keys.length === 1 ? keys[0]! : JSON.stringify(decision);
}

/** Codex's own name as an option id when it fits the protocol, else `fallback`. */
export function codexOptionId(name: string, fallback: string): string {
  return name.length <= AGENT_PROTOCOL_ID_MAX_LENGTH && CANONICAL_OPTION_ID.test(name)
    ? name
    : fallback;
}

/** A decision kind the provider does not know, offered under Codex's own name with its value shown. */
function unknownDecisionOption(decision: CodexJsonValue): DecisionOption {
  const name = decisionName(decision);
  const labelValue = typeof decision === 'string' || Object.keys(codexRecord(decision)).length === 1 ? name : codexJsonText(decision);
  const guardedName = typeof labelValue === 'string' ? labelValue : codexWithoutComposedCredentials(labelValue);
  const wording = { role: 'label', maxLength: AGENT_APPROVAL_LABEL_MAX_LENGTH, canonical: true } as const;
  const label = (typeof labelValue === 'string' ? codexGuardedText(labelValue, wording) : codexPublishedComposition(labelValue, wording))
    ?? codexLiteralText('Codex decision');
  const explanation = (typeof decision === 'string'
    ? codexGuardedText(decision, { ...wording, role: 'decision', maxLength: AGENT_APPROVAL_DESCRIPTION_MAX_LENGTH - UNKNOWN_DECISION_EXPLANATION.length })
    : nativeText(decision, UNKNOWN_DECISION_EXPLANATION)) ?? codexLiteralText('its value is not shown');
  return {
    optionId: guardedName === name ? codexOptionId(name, 'decision') : 'decision',
    build: (id) => codexRememberedOption(id, label, REFUSING_DECISION.test(name) ? 'denied' : 'approved',
      codexJoinPublishedText(UNKNOWN_DECISION_EXPLANATION, explanation)),
  };
}

/** Every decision Codex lists becomes an option; its id is stable and its answer is Codex's own value. */
function decisionOption(decision: CodexJsonValue, subject: 'command' | 'file_change'): DecisionOption {
  switch (decision) {
    case 'accept': return { optionId: 'accept', build: (id) => codexOnceOption(id, codexLiteralText('Approve once'), 'approved') };
    case 'acceptForSession': return {
      optionId: 'acceptForSession',
      build: (id) => codexRememberedOption(id, codexLiteralText('Approve for this session'), 'approved', codexLiteralText(subject === 'command'
        ? 'Codex approves matching commands itself for the rest of this session.'
        : 'Codex approves further changes to these files itself for the rest of this session.')),
    };
    case 'decline': return { optionId: 'decline', build: (id) => codexOnceOption(id, codexLiteralText('Decline'), 'denied',
      codexLiteralText('Codex continues the turn without it.')) };
    case 'cancel': return { optionId: 'cancel', build: (id) => codexOnceOption(id, codexLiteralText('Decline and stop the turn'), 'denied') };
  }
  const record = codexRecord(decision);
  if (subject === 'command' && Object.hasOwn(record, 'acceptWithExecpolicyAmendment')) {
    const command = amendmentCommand(record.acceptWithExecpolicyAmendment);
    return {
      optionId: 'acceptWithExecpolicyAmendment',
      build: (id) => codexRememberedOption(id, codexLiteralText('Approve and allow similar commands'), 'approved', command === undefined
        ? codexJoinPublishedText(PROPOSED_RULE_EXPLANATION, nativeText(record.acceptWithExecpolicyAmendment ?? null, PROPOSED_RULE_EXPLANATION))
        : codexJoinPublishedText(EXECPOLICY_EXPLANATION, command)),
    };
  }
  if (subject === 'command' && Object.hasOwn(record, 'applyNetworkPolicyAmendment')) {
    const amendment = codexRecord(codexRecord(record.applyNetworkPolicyAmendment).network_policy_amendment);
    const action = codexString(amendment.action);
    const host = safeCodexBoundedText(amendment.host, AGENT_APPROVAL_DESCRIPTION_MAX_LENGTH - NETWORK_EXPLANATION.length, 'host');
    return {
      optionId: 'applyNetworkPolicyAmendment',
      build: (id) => (action === 'allow' || action === 'deny') && host !== undefined
        ? codexRememberedOption(id, boundedLabel(action === 'allow' ? 'Always allow ' : 'Always deny ', host),
          action === 'allow' ? 'approved' : 'denied', codexJoinPublishedText(`Codex records a network rule to ${action} `, host, '.'))
        : codexRememberedOption(id, codexLiteralText('Apply the network rule Codex proposed'), action === 'deny' ? 'denied' : 'approved',
          codexJoinPublishedText(PROPOSED_RULE_EXPLANATION, nativeText(record.applyNetworkPolicyAmendment ?? null, PROPOSED_RULE_EXPLANATION))),
    };
  }
  return unknownDecisionOption(decision);
}

/** Option ids in Codex's order, a repeated id numbered from `-2`. */
export function codexDistinctOptionIds(): (optionId: string) => string {
  const used = new Set<string>();
  return (base) => {
    let optionId = base;
    for (let index = 2; used.has(optionId); index += 1) optionId = `${base}-${index}`;
    used.add(optionId);
    return optionId;
  };
}

/**
 * Command prompts offer every decision Codex listed, known or not, in Codex's order;
 * file-change prompts have their documented decisions.
 * decisions beyond the protocol's option limit are reported. A prompt that lists an empty set offers
 * nothing to approve, so its one option is Codex's own decline. A list in a shape the provider cannot
 * read still shows the prompt, with the decisions Codex documents for it.
 */
export function codexDecisionChoices(params: CodexJsonObject, subject: 'command' | 'file_change'): CodexApprovalChoices {
  const advertised = subject === 'command' ? params.availableDecisions : undefined;
  const unread = advertised !== undefined && advertised !== null && !Array.isArray(advertised);
  const listed = Array.isArray(advertised) ? advertised : documentedDecisions(params, subject);
  const decisions = listed.length > 0 ? listed : ['decline'];
  const distinct = codexDistinctOptionIds();
  const options = decisions.slice(0, AGENT_APPROVAL_OPTIONS_MAX_LENGTH).map((decision): CodexApprovalOption => {
    const mapped = decisionOption(decision, subject);
    return { option: mapped.build(distinct(mapped.optionId)), decision: decision as AgentJsonValue };
  });
  return {
    options,
    cancel: decisions.includes('cancel') ? 'cancel' : 'decline',
    withheld: decisions.length - options.length,
    ...(unread ? { unread } : {}),
  };
}

/**
 * A permissions prompt grants exactly what Codex asked for, with the four answers Codex's client offers: for
 * the turn, for the turn with strict auto review (`strictAutoReview`, turn scope only), for the session, or not.
 * Codex keeps a turn grant for the rest of the turn, which no protocol persistence names.
 */
export function codexPermissionChoices(params: CodexJsonObject): CodexApprovalChoices {
  return {
    options: [
      {
        option: codexRememberedOption('turn', codexLiteralText('Allow for this turn'), 'approved', codexLiteralText('Codex keeps these permissions for the rest of this turn.')),
        decision: 'turn',
      },
      {
        option: codexRememberedOption('strictAutoReview', codexLiteralText('Allow for this turn with strict auto review'), 'approved',
          codexLiteralText('Codex keeps these permissions for the rest of this turn and reviews every later command in it before normal sandboxed execution.')),
        decision: { scope: 'turn', strictAutoReview: true },
      },
      {
        option: codexRememberedOption('session', codexLiteralText('Allow for this session'), 'approved', codexLiteralText('Codex keeps these permissions for the rest of this session.')),
        decision: 'session',
      },
      { option: codexOnceOption('decline', codexLiteralText('Decline'), 'denied'), decision: null },
    ],
    cancel: null,
    permissions: codexRecord(params.permissions) as AgentJsonValue,
    withheld: 0,
  };
}
