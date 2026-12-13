// ------------------------------------------------------------------------------------------------
//                mcpToolApproval.ts - Codex's MCP tool-call approvals as approval requests - Dependencies: approvalOptions
// ------------------------------------------------------------------------------------------------

import {
  AGENT_APPROVAL_DESCRIPTION_MAX_LENGTH,
  AGENT_APPROVAL_LABEL_MAX_LENGTH,
  AGENT_APPROVAL_OPTIONS_MAX_LENGTH,
} from '@agen-ai/agent-protocol';

import {
  codexDistinctOptionIds,
  codexOnceOption,
  codexOptionId,
  codexRememberedOption,
  type CodexApprovalChoices,
} from './approvalOptions.js';
import { codexDisplaySensitiveKey, codexGuardedText, codexJoinPublishedText, codexJsonText, codexLiteralText, codexPublishedComposition,
  type CodexPublishedText, type CodexTextFragment } from './displayText.js';
import { safeCodexBoundedText } from './mapperPayloads.js';
import { codexRecord, codexString, type CodexJsonObject } from './protocol.js';

// ------------------------------------------------------------------------------------------------
//                Detection
// ------------------------------------------------------------------------------------------------

/**
 * Codex asks before an MCP tool runs with a form elicitation whose `_meta` declares the `mcp_tool_call`
 * approval kind and whose schema asks for nothing; `_meta.persist` names the remembered answers it accepts.
 */
export function codexMcpToolApproval(params: CodexJsonObject): boolean {
  return codexRecord(params._meta).codex_approval_kind === 'mcp_tool_call'
    && (params.mode === undefined || params.mode === 'form')
    && Object.keys(codexRecord(codexRecord(params.requestedSchema).properties)).length === 0;
}

/** The tool's own title as Codex names it, for the approval's subject. */
export function codexMcpToolApprovalTitle(params: CodexJsonObject): CodexPublishedText {
  const meta = codexRecord(params._meta);
  const title = codexString(meta.tool_title);
  return (title !== undefined && title !== meta.tool_name
    ? safeCodexBoundedText(title, AGENT_APPROVAL_LABEL_MAX_LENGTH, 'title')
    : codexGuardedText(meta.tool_name, { role: 'title', maxLength: AGENT_APPROVAL_LABEL_MAX_LENGTH, canonical: true }))
    ?? codexLiteralText('Codex MCP tool');
}

const sensitiveKey = (key: string): boolean => key !== '' && codexDisplaySensitiveKey(key);

/** The arguments Codex's own client shows with the prompt (`_meta.tool_params`), one per line; a sensitive key's value is hidden. */
export function codexMcpToolApprovalDescription(params: CodexJsonObject): CodexPublishedText | undefined {
  const parts = Object.entries(codexRecord(codexRecord(params._meta).tool_params)).flatMap(([key, value], index): CodexTextFragment[] => {
    const shown = sensitiveKey(key) ? '[REDACTED]' : value;
    return [...(index === 0 ? [] : [{ literal: '\n' }]), key, { literal: ': ' },
      ...(typeof shown === 'string' ? [shown] : codexJsonText(shown, sensitiveKey))];
  });
  const description = parts.length === 0 ? undefined : codexPublishedComposition(parts, {
    role: 'description', maxLength: AGENT_APPROVAL_DESCRIPTION_MAX_LENGTH, canonical: false,
  });
  return description?.text ? description : undefined;
}

// ------------------------------------------------------------------------------------------------
//                Options
// ------------------------------------------------------------------------------------------------

/** Codex's own labels and descriptions for the remembered answers it defines, for a tool call or another request. */
const PERSISTENCE: ReadonlyMap<string, Readonly<Record<'label' | 'tool' | 'request', CodexPublishedText>>> = new Map([
  ['session', {
    label: codexLiteralText('Allow for this session'),
    tool: codexLiteralText('Run the tool and remember this choice for this session.'),
    request: codexLiteralText('Allow this request and remember this choice for this session.'),
  }],
  ['always', {
    label: codexLiteralText('Always allow'),
    tool: codexLiteralText('Run the tool and remember this choice for future tool calls.'),
    request: codexLiteralText('Allow this request and remember this choice for future requests.'),
  }],
]);
const UNKNOWN_PERSISTENCE_EXPLANATION = { tool: 'Run the tool', request: 'Allow this request' } as const;
/** Codex's client marks a cancel the person chose, so Codex can tell it from an interruption. */
const userCancel = (): CodexJsonObject => ({ action: 'cancel', _meta: { codex_approval_cancellation_reason: 'user' } });

/** Each remembered answer `_meta.persist` lists, as Codex wrote it, once. */
export function codexMcpOfferedPersistence(meta: CodexJsonObject): readonly string[] {
  const offered = Array.isArray(meta.persist) ? meta.persist : [meta.persist];
  return [...new Set(offered.filter((value): value is string => typeof value === 'string'))];
}

/** The label and description for one remembered answer; one Codex defines later is shown under its own name. */
export function codexMcpPersistenceText(persist: string, subject: 'tool' | 'request'): Readonly<{ label: CodexPublishedText; explanation: CodexPublishedText }> {
  const known = PERSISTENCE.get(persist);
  if (known) return { label: known.label, explanation: known[subject] };
  const prefix = `${UNKNOWN_PERSISTENCE_EXPLANATION[subject]}; Codex remembers this choice as: ` as const;
  const lead = 'Allow and remember: ';
  const name = codexGuardedText(persist, { role: 'label', maxLength: AGENT_APPROVAL_LABEL_MAX_LENGTH - lead.length, canonical: true });
  return {
    label: name === undefined ? codexLiteralText('Allow and remember:') : codexJoinPublishedText(lead, name),
    explanation: codexJoinPublishedText(prefix,
      codexGuardedText(persist, { role: 'persist', maxLength: AGENT_APPROVAL_DESCRIPTION_MAX_LENGTH - prefix.length, canonical: true }) ?? 'its own value'),
  };
}

/**
 * Allow, each remembered answer `_meta.persist` offers (one Codex defines later is offered under its own
 * name) and Cancel, as Codex's client offers them; each answer is the reply body Codex reads, `_meta`
 * included. Codex's client offers no Decline for a tool call.
 */
export function codexMcpToolApprovalChoices(params: CodexJsonObject): CodexApprovalChoices {
  const distinct = codexDistinctOptionIds();
  const allow = { option: codexOnceOption(distinct('accept'), codexLiteralText('Allow'), 'approved',
    codexLiteralText('Run the tool and continue.')), decision: { action: 'accept' } };
  const persistence = codexMcpOfferedPersistence(codexRecord(params._meta));
  const remembered = persistence.slice(0, AGENT_APPROVAL_OPTIONS_MAX_LENGTH - 2).map((persist) => {
    const { label, explanation } = codexMcpPersistenceText(persist, 'tool');
    return {
      option: codexRememberedOption(distinct(codexOptionId(persist, 'persist')), label, 'approved', explanation),
      decision: { action: 'accept', _meta: { persist } },
    };
  });
  return {
    options: [
      allow,
      ...remembered,
      { option: codexOnceOption(distinct('cancel'), codexLiteralText('Cancel'), 'denied', codexLiteralText('Cancel this tool call.')), decision: userCancel() },
    ],
    cancel: { action: 'cancel' },
    userCancel: userCancel(),
    withheld: persistence.length - remembered.length,
  };
}

/** The cancel Codex's client sends when the person cancels a tool-call prompt, whether or not it asks for values. */
export function codexMcpUserCancel(params: CodexJsonObject): CodexJsonObject | undefined {
  return codexRecord(params._meta).codex_approval_kind === 'mcp_tool_call' ? userCancel() : undefined;
}
