// ------------------------------------------------------------------------------------------------
//                plan.ts - ExitPlanMode as a plan artifact and Claude's own plan approval (D3 of MS011)
// ------------------------------------------------------------------------------------------------
// The artifact is Claude's plan text as displayText publishes it, cut at the artifact byte limit when
// longer (and marked, D55); its id, size and digest come from those published bytes, never from the raw
// text a credential may sit in. The options are the rows of Claude Code's own plan
// dialog ("Ready to code?", the same in 2.1.325 and 2.1.328), with Claude's option values as ids:
// unless the plan is longer than Claude's 200,000-character display limit (then only "No" is offered),
// one first row - "Yes, and switch to Bypass Permissions for this session" when bypass is available,
// else "Yes, and use auto mode" when auto mode is available and was the mode before planning, else
// "Yes, auto-accept edits" - then "Yes, manually approve edits"; and always "No, keep planning". Each
// yes row allows with Claude's own session setMode update (none for the auto row: Claude returns to its
// pre-plan mode itself). Claude's clear-context rows (behind its showClearContextOnPlanAccept setting)
// and its Ultraplan row act in Claude's terminal and have no SDK reply, so they are not offered. A plan
// the display policy hides still reaches the application, as an approval about the tool item.

import { createHash } from 'node:crypto';

import {
  parseAgentApprovalOptionId, parseAgentArtifactId,
  type AgentApprovalConsequence, type AgentApprovalOption, type AgentRequest,
} from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { createProviderPlanArtifactCandidate } from '@agen-ai/provider-kit/node';

import { claudeCodePublished, claudeCodePublishedField, type ClaudeCodeDraft } from '../credentials.js';
import { claudeCodeError } from '../errors.js';
import { claudeCodeProviderFitted, type ClaudeCodeFitted } from '../fit.js';
import { nativeString, type ClaudeCodePermissionResult } from '../sdk/contracts.js';
import type { ClaudeCodeEventInput } from '../turn/publication.js';
import type { ClaudeCodePlanGates, ClaudeCodeRequestBuilder, ClaudeCodeSyntheticSubject } from './contracts.js';

export const CLAUDE_CODE_KEEP_PLANNING_TEXT = 'The user chose to keep planning instead of starting.';

/** Claude withholds its approval rows for a plan longer than this (its plan dialog's display limit). */
export const CLAUDE_CODE_PLAN_APPROVAL_MAX_LENGTH = 200_000;

type Consequence = ClaudeCodeDraft<AgentApprovalConsequence>;

interface PlanRow {
  readonly optionId: string;
  readonly label: ClaudeCodeFitted;
  readonly mode?: 'acceptEdits' | 'default' | 'bypassPermissions';
  readonly consequence: Consequence;
}

const once = Object.freeze({ kind: 'scoped', persistence: 'once', scope: Object.freeze({ kind: 'exact_action' }) } as const);
const managed = (explanation: string): Consequence => ({
  kind: 'provider_managed_remembrance', duration: { kind: 'unknown' }, applicability: { kind: 'unknown' }, explanation: claudeCodeProviderFitted(explanation),
});

function planRows(gates: ClaudeCodePlanGates, plan: string | undefined): readonly PlanRow[] {
  if ((plan ?? '').length > CLAUDE_CODE_PLAN_APPROVAL_MAX_LENGTH) return [];
  const first: PlanRow = gates.bypassPermissions ? {
    optionId: 'yes-accept-edits-keep-context', label: claudeCodeProviderFitted('Yes, and switch to Bypass Permissions for this session'), mode: 'bypassPermissions',
    consequence: managed('Claude Code switches this session to Bypass Permissions mode.'),
  } : gates.autoMode ? {
    optionId: 'yes-resume-auto-mode', label: claudeCodeProviderFitted('Yes, and use auto mode'), consequence: managed('Claude Code returns this session to auto mode.'),
  } : {
    optionId: 'yes-accept-edits-keep-context', label: claudeCodeProviderFitted('Yes, auto-accept edits'), mode: 'acceptEdits',
    consequence: { kind: 'scoped', persistence: 'session', scope: { kind: 'all_edits' } },
  };
  return [first, { optionId: 'yes-default-keep-context', label: claudeCodeProviderFitted('Yes, manually approve edits'), mode: 'default', consequence: once }];
}

export function claudeCodePlanBuilder(native: Readonly<{
  input: Record<string, unknown>;
  options: Readonly<Record<string, unknown>>;
  sessionId: string;
}>): ClaudeCodeRequestBuilder<ClaudeCodePermissionResult> {
  return (context) => {
    const { display } = context;
    const raw = nativeString(native.input.plan);
    // The plan's byte limit is displayText's `plan.markdown` role: settled whole, then fitted by bytes.
    const markdown = display.text(raw, 'plan.markdown', 'artifact');
    const rows = planRows(context.planGates, raw);
    const options: ClaudeCodeDraft<AgentApprovalOption>[] = [
      ...rows.map((row) => ({ optionId: parseAgentApprovalOptionId(row.optionId), label: row.label, decision: 'approved' as const, consequence: row.consequence })),
      { optionId: parseAgentApprovalOptionId('no'), label: claudeCodeProviderFitted('No, keep planning'), decision: 'denied', consequence: once },
    ];
    const before: AgentProviderOutput[] = [];
    const events: ClaudeCodeEventInput[] = [];
    let subject: ClaudeCodeDraft<Extract<AgentRequest, { requestKind: 'approval' }>['subject']>;
    let synthetic: ClaudeCodeSyntheticSubject | undefined;
    if (markdown) {
      // The artifact's bytes, size and digest are the published text's, so it is built from converted text as published output.
      const digest = createHash('sha256').update(claudeCodePublishedField(markdown, 'markdown'), 'utf8').digest('hex').slice(0, 32);
      const artifactId = parseAgentArtifactId(`claude-plan:${context.syntheticItemId.split(':').slice(-2).join(':')}:${digest}`);
      before.push(claudeCodePublished(() => ({ kind: 'artifact' as const, candidate: createProviderPlanArtifactCandidate({
        artifactId, displayName: claudeCodePublishedField(claudeCodeProviderFitted('Claude Code plan'), 'displayName'),
        summary: claudeCodePublishedField(claudeCodeProviderFitted('Claude Code proposed a plan for approval.'), 'summary'),
        markdown: claudeCodePublishedField(markdown, 'markdown'),
      }) })));
      events.push({ type: 'turn.plan.proposed', payload: { artifactId, requestId: context.requestId } });
      subject = { kind: 'plan', title: claudeCodeProviderFitted('Claude Code plan'), artifactId };
    } else {
      if (!context.subjectItemId) {
        const toolName = display.text('ExitPlanMode', 'toolName', 'toolName');
        synthetic = { title: display.text('ExitPlanMode', 'title', 'subject.item.title') ?? claudeCodeProviderFitted('Claude Code plan'), ...(toolName ? { toolName } : {}) };
      }
      subject = { kind: 'tool', title: claudeCodeProviderFitted('Claude Code plan'), itemId: (context.subjectItemId ?? context.syntheticItemId) as never };
    }
    const request: ClaudeCodeDraft<AgentRequest> = {
      requestKind: 'approval', requestId: context.requestId,
      prompt: claudeCodeProviderFitted('Ready to code? Claude has written up a plan and is ready to execute. Would you like to proceed?'), subject, options,
    };
    return {
      request,
      before,
      events,
      ...(synthetic ? { synthetic } : {}),
      reply(resolution) {
        if (resolution.requestKind !== 'approval') {
          return { refused: claudeCodeError('claude_code_resolution_kind_mismatch', 'This Claude Code request is a plan approval.', 'invalid_request') };
        }
        if (resolution.disposition === 'canceled' || resolution.optionId === 'no') {
          return { behavior: 'deny', message: CLAUDE_CODE_KEEP_PLANNING_TEXT };
        }
        const row = rows.find((candidate) => candidate.optionId === resolution.optionId);
        if (row) {
          return { behavior: 'allow', updatedInput: native.input,
            updatedPermissions: row.mode ? [{ type: 'setMode', mode: row.mode, destination: 'session' }] : [] };
        }
        return { refused: claudeCodeError('claude_code_option_not_offered', 'Claude Code did not offer this option.', 'invalid_request') };
      },
    };
  };
}
