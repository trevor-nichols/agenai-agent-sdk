// ------------------------------------------------------------------------------------------------
//                approvals.ts - canUseTool prompts as approvals with Claude's own options (D1, D6, D21)
// ------------------------------------------------------------------------------------------------
// Claude's interface offers: allow once, one "don't ask again" choice that applies the full set of
// suggestions Claude made (the SDK documents returning that whole set), and deny. No remembered
// choice exists when Claude suggests nothing or sets `suppressAlwaysAllowRule`; `defaultToNo` puts
// deny first. Decisions compare Claude's raw values; nothing is trimmed or folded. Each native display
// string passes the request's display once, on its own; enums, rule identities and paths are verbatim.

import {
  AGENT_APPROVAL_DESCRIPTION_MAX_LENGTH, parseAgentApprovalOptionId, type AgentApprovalOption, type AgentRequest,
} from '@agen-ai/agent-protocol';

import type { ClaudeCodeDraft } from '../credentials.js';
import { claudeCodeError } from '../errors.js';
import { classifyClaudeCodeTool } from '../mapping/tools.js';
import { nativeArray, nativeRecord, nativeString, nativeStrings, type ClaudeCodePermissionResult, type ClaudeCodePermissionUpdate, type NativeRecord } from '../sdk/contracts.js';
import {
  CLAUDE_CODE_NATIVE_CANCEL_TEXT, claudeCodeJoinedParts, type ClaudeCodeFieldPart, type ClaudeCodeRequestBuilder, type ClaudeCodeRequestDisplay, type ClaudeCodeSyntheticSubject,
} from './contracts.js';
import { claudeCodeJoinFitted, claudeCodeNonEmpty, claudeCodeProviderFitted, type ClaudeCodeFitted } from '../fit.js';

type Option = ClaudeCodeDraft<AgentApprovalOption>;

export const CLAUDE_CODE_DENY_TEXT = 'The user declined this action in the application.';

const DESTINATIONS: Readonly<Record<string, string>> = Object.freeze({
  session: 'for the rest of this Claude Code session',
  localSettings: "saved in this project's .claude/settings.local.json",
  projectSettings: "saved in this project's .claude/settings.json",
  userSettings: 'saved in your Claude Code user settings',
  cliArg: 'for this Claude Code process',
});

const EXPLANATION = 'options[].consequence.explanation';

type Parts = readonly ClaudeCodeFieldPart[];

const joined = claudeCodeJoinedParts;
const phrase = (...groups: readonly Parts[]) => joined(groups, ' ');
/** Claude's identifier, enum or path, when it sent one. */
const verbatim = (raw: unknown): Parts => (nativeString(raw) ? [{ verbatim: raw }] : []);
/** The SDK's declared `PermissionBehavior` and `PermissionMode` members (sdk.d.ts). */
const BEHAVIORS: ReadonlySet<string> = new Set(['allow', 'deny', 'ask']);
const MODES: ReadonlySet<string> = new Set(['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto']);
/** A declared enum member is structural, byte for byte; any other value is Claude's text. */
const member = (raw: unknown, members: ReadonlySet<string>): Parts => {
  const value = nativeString(raw);
  return value === undefined ? [] : members.has(value) ? [{ structural: value }] : [{ verbatim: value }];
};

/** A rule's tool name and content identify what it allows: shown verbatim, never through the display policy. */
function describeRules(rules: unknown): Parts {
  return joined(nativeArray(rules).map((rule) => {
    const entry = nativeRecord(rule);
    const [tool, content] = [verbatim(entry.toolName), verbatim(entry.ruleContent)];
    return tool.length > 0 && content.length > 0 ? [...tool, '(', ...content, ')'] : [...tool, ...content];
  }), ', ');
}

/** A suggestion's behavior and mode are Claude's enum members when declared (structural); its destination, directories and anything undeclared are text. */
function describeSuggestion(suggestion: NativeRecord): Parts {
  const destination = nativeString(suggestion.destination);
  const where: Parts = destination !== undefined && Object.hasOwn(DESTINATIONS, destination) ? [DESTINATIONS[destination]!]
    : destination ? ['saved by Claude Code (', { verbatim: destination }, ')'] : ['saved by Claude Code'];
  const behavior = member(suggestion.behavior, BEHAVIORS);
  const rules = describeRules(suggestion.rules);
  const directories = joined(nativeStrings(suggestion.directories).map(verbatim), ', ');
  const mode = member(suggestion.mode, MODES);
  const fallback: Parts = ["apply Claude Code's suggested permission change ", ...where];
  switch (suggestion.type) {
    case 'addRules': return rules.length > 0 ? [...phrase(behavior, rules), ', ', ...where] : fallback;
    case 'replaceRules': return rules.length > 0 ? ['replace ', ...phrase(behavior, ['rules with'], rules), ', ', ...where] : fallback;
    case 'removeRules': return rules.length > 0 ? ['remove ', ...phrase(behavior, ['rules'], rules), ', ', ...where] : fallback;
    case 'setMode': return mode.length > 0 ? ['switch to ', ...mode, ' mode ', ...where] : ["switch Claude Code's permission mode ", ...where];
    case 'addDirectories': return directories.length > 0 ? ['allow access to ', ...directories, ' ', ...where] : fallback;
    case 'removeDirectories': return directories.length > 0 ? ['remove access to ', ...directories, ' ', ...where] : fallback;
    default: {
      const shown = phrase(behavior, rules, directories, mode);
      return shown.length > 0 ? ["apply Claude Code's suggested permission change: ", ...shown, ', ', ...where] : fallback;
    }
  }
}

const once = Object.freeze({ kind: 'scoped', persistence: 'once', scope: Object.freeze({ kind: 'exact_action' }) } as const);

function approvalOptions(options: NativeRecord, display: ClaudeCodeRequestDisplay): readonly Option[] {
  const suggestions = nativeArray(options.suggestions).map(nativeRecord);
  const allow: Option = {
    optionId: parseAgentApprovalOptionId('allow-once'), label: claudeCodeProviderFitted('Yes'), decision: 'approved', consequence: once,
  };
  const deny: Option = {
    optionId: parseAgentApprovalOptionId('deny'), label: claudeCodeProviderFitted('No'), decision: 'denied', consequence: once,
  };
  const remembered: Option[] = suggestions.length > 0 && options.suppressAlwaysAllowRule !== true ? [{
    optionId: parseAgentApprovalOptionId('allow-remember'),
    label: claudeCodeProviderFitted("Yes, and don't ask again"),
    decision: 'approved',
    consequence: {
      kind: 'provider_managed_remembrance', duration: { kind: 'unknown' }, applicability: { kind: 'unknown' },
      explanation: display.compose([['Claude Code will ', ...joined(suggestions.map(describeSuggestion), '; '), '.']], '',
        AGENT_APPROVAL_DESCRIPTION_MAX_LENGTH, EXPLANATION),
    },
  }] : [];
  return options.defaultToNo === true ? [deny, allow, ...remembered] : [allow, ...remembered, deny];
}

export function claudeCodeApprovalCancel(interrupt: boolean): ClaudeCodePermissionResult {
  return { behavior: 'deny', message: CLAUDE_CODE_NATIVE_CANCEL_TEXT, ...(interrupt ? { interrupt: true } : {}) };
}

/** The subject item a prompt opens on when its tool item is not live: a Bash call's shows Claude's exact command, as its tool item would. */
function syntheticSubject(native: Readonly<{ toolName: string; input: Record<string, unknown> }>, command: boolean,
  display: ClaudeCodeRequestDisplay, toolName: ClaudeCodeFitted | undefined): ClaudeCodeSyntheticSubject {
  const text = command ? nativeString(native.input.command) : undefined;
  const exact = text !== undefined && text === text.trim();
  const summary = exact ? display.text(text, 'commandSummary', 'subject.item.commandSummary') : undefined;
  const commandTitle = text !== undefined && !exact ? display.text(text, 'title', 'subject.item.title') : undefined;
  return {
    title: commandTitle ?? display.text(native.toolName, 'title', 'subject.item.title') ?? claudeCodeProviderFitted('Claude Code tool'), ...(toolName ? { toolName } : {}),
    ...(command ? { command: summary ? { summary } : {} } : {}),
  };
}

export function claudeCodeApprovalBuilder(native: Readonly<{
  toolName: string;
  input: Record<string, unknown>;
  options: NativeRecord;
}>): ClaudeCodeRequestBuilder<ClaudeCodePermissionResult> {
  return (context) => {
    const { options } = native;
    const { display } = context;
    const kind = classifyClaudeCodeTool(native.toolName);
    const toolName = display.text(native.toolName, 'toolName', 'toolName');
    const synthetic = context.subjectItemId ? undefined : syntheticSubject(native, kind === 'command', display, toolName);
    const details: Parts[] = [options.description, options.decisionReason, options.blockedPath, nativeRecord(options.mcpServer).name]
      .map((raw) => [{ raw: nativeString(raw), role: 'request.description' as const }]);
    if (context.requester) details.push(['Requested by Claude Code subagent ', { fitted: context.requester }]);
    const description = claudeCodeNonEmpty(display.compose(details, '\n', AGENT_APPROVAL_DESCRIPTION_MAX_LENGTH, 'subject.description'));
    const offered = approvalOptions(options, display);
    const request: ClaudeCodeDraft<AgentRequest> = {
      requestKind: 'approval',
      requestId: context.requestId,
      prompt: display.text(nativeString(options.title), 'request.prompt', 'prompt')
        ?? (toolName ? claudeCodeJoinFitted('Claude wants to use ', toolName, '.') : undefined)
        ?? claudeCodeProviderFitted('Claude Code asks for permission.'),
      subject: {
        kind: kind === 'command' ? 'command' : kind === 'file' ? 'file_change' : 'tool',
        itemId: (context.subjectItemId ?? context.syntheticItemId) as never,
        title: display.text(nativeString(options.displayName) ?? native.toolName, 'request.subject', 'subject.title') ?? claudeCodeProviderFitted('Claude Code tool'),
        ...(description ? { description } : {}),
      },
      options: offered,
    };
    const suggestions = nativeArray(options.suggestions) as ClaudeCodePermissionUpdate[];
    return {
      request,
      before: [],
      ...(synthetic ? { synthetic } : {}),
      reply(resolution) {
        if (resolution.requestKind !== 'approval') {
          return { refused: claudeCodeError('claude_code_resolution_kind_mismatch', 'This Claude Code request is an approval.', 'invalid_request') };
        }
        if (resolution.disposition === 'canceled') return claudeCodeApprovalCancel(false);
        if (resolution.optionId === 'allow-once') return { behavior: 'allow', updatedInput: native.input };
        if (resolution.optionId === 'allow-remember' && offered.some((option) => option.optionId === 'allow-remember')) {
          return { behavior: 'allow', updatedInput: native.input, updatedPermissions: suggestions };
        }
        if (resolution.optionId === 'deny') return { behavior: 'deny', message: CLAUDE_CODE_DENY_TEXT };
        return { refused: claudeCodeError('claude_code_option_not_offered', 'Claude Code did not offer this option.', 'invalid_request') };
      },
    };
  };
}
