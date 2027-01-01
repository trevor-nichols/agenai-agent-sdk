// ------------------------------------------------------------------------------------------------
//                controlReceipt.ts - Portable Claude Code observations and native launch chronology
// ------------------------------------------------------------------------------------------------

import { parseControlReceipt, type ControlFieldSpec, type ControlReceiptSchema } from '@agen-ai/provider-kit';

import {
  claudeCodeControlFields, claudeCodeObservationFields, conflictsWithClaudeCodeFastMode, isClaudeCodeControlEffort, isClaudeCodeControlMode,
  isClaudeCodeControlModel, isClaudeCodeControlTool, isClaudeCodeSelector, isClaudeCodeTerminalReason,
  isClaudeCodeTerminalSubtype, type ClaudeCodeControlField, type ClaudeCodeControlReceipt, type ClaudeCodeControlSelection,
} from './controlTypes.js';

type Accept = ControlFieldSpec['accepts'];
const bool: Accept = value => typeof value === 'boolean';
const positive: Accept = value => Number.isSafeInteger(value) && Number(value) > 0;
const oneOf = (...items: string[]): Accept => value => typeof value === 'string' && items.includes(value);

function record(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => keys.includes(key));
}

function names(value: unknown, accepts: Accept): boolean {
  return Array.isArray(value) && new Set(value).size === value.length && value.every(item => accepts(item));
}

function limits(value: unknown): boolean {
  return record(value, ['maxTurns', 'maxBudgetUsd', 'taskBudget']) && Object.keys(value).length > 0
    && (!('maxTurns' in value) || positive(value.maxTurns))
    && (!('maxBudgetUsd' in value) || (typeof value.maxBudgetUsd === 'number' && Number.isFinite(value.maxBudgetUsd)
      && value.maxBudgetUsd > 0))
    && (!('taskBudget' in value) || (record(value.taskBudget, ['total']) && positive(value.taskBudget.total)));
}

function thinking(value: unknown): boolean {
  if (!record(value, ['type', 'display', 'budgetTokens'])) return false;
  if (value.type === 'disabled') return Object.keys(value).length === 1;
  if ('display' in value && value.display !== 'summarized' && value.display !== 'omitted') return false;
  if (value.type === 'adaptive') return !('budgetTokens' in value);
  return value.type === 'enabled' && positive(value.budgetTokens);
}

const count: Accept = value => record(value, ['count']) && Number.isSafeInteger(value.count) && Number(value.count) >= 0;
const status = oneOf('connected', 'failed', 'needs-auth', 'pending', 'disabled');
const toolNames: Accept = value => names(value, isClaudeCodeControlTool);
const deny: Accept = item => isClaudeCodeControlTool(item) || item === 'Agent(fork)' || item === 'mcp__*';

function launch(key: keyof ClaudeCodeControlSelection, accepts: Accept, ...sources: string[]): ControlFieldSpec {
  return { ...claudeCodeControlFields[key], destinations: ['queryOptions.' + key], sources, accepts };
}

function report(key: keyof typeof claudeCodeObservationFields, accepts: Accept, ...sources: string[]): ControlFieldSpec {
  return { ...claudeCodeObservationFields[key], destinations: [], sources, accepts };
}

const init = 'system/init';
const fields = {
  model: launch('model', isClaudeCodeControlModel, init, 'assistant', 'stream_event/message_start',
    'system/model_refusal_fallback', 'system/model_refusal_no_fallback'),
  effort: launch('effort', value => value === null || isClaudeCodeControlEffort(value), 'settings'),
  permissionMode: launch('permissionMode', isClaudeCodeControlMode, 'initialize', init, 'system/status'),
  tools: launch('tools', value => value === 'preset' || toolNames(value)),
  disallowedTools: launch('disallowedTools', value => names(value, deny)),
  allowedTools: launch('allowedTools', toolNames),
  settingSources: launch('settingSources', value => Array.isArray(value) && value.length === 0),
  strictMcpConfig: launch('strictMcpConfig', value => value === true),
  mcpServers: launch('mcpServers', value => value === 'empty'),
  persistSession: launch('persistSession', bool),
  autoMemoryEnabled: launch('autoMemoryEnabled', bool),
  compaction: launch('compaction', oneOf('auto', 'manual', 'disabled')),
  executionLimits: launch('executionLimits', limits),
  thinking: launch('thinking', thinking),
  fastMode: launch('fastMode', bool),
  hooks: report('hooks', count, 'getHooksListing'),
  permissionRules: report('permissionRules', count, 'listPermissionRules'),
  hooksApplied: report('hooksApplied', bool, 'initialize'),
  autoCompactEnabled: report('autoCompactEnabled', bool, 'context'),
  autoCompactThreshold: report('autoCompactThreshold', value => Number.isSafeInteger(value) && Number(value) >= 0, 'context'),
  activeModel: report('activeModel', isClaudeCodeControlModel, init, 'assistant'),
  currentMode: report('currentMode', isClaudeCodeControlMode, init, 'system/status'),
  nextMessageEffort: report('nextMessageEffort', value => value === null || isClaudeCodeControlEffort(value), init),
  toolInventory: report('toolInventory', value => record(value, ['names', 'partial'])
    && bool(value.partial) && toolNames(value.names), init),
  mcpStatus: report('mcpStatus', value => record(value, ['statuses', 'partial']) && bool(value.partial)
    && Array.isArray(value.statuses) && value.statuses.every(status), init),
  fastModeState: report('fastModeState', oneOf('off', 'on', 'cooldown'), 'initialize', init, 'result'),
  terminalReason: report('terminalReason', isClaudeCodeTerminalReason, 'result'),
  terminalSubtype: report('terminalSubtype', isClaudeCodeTerminalSubtype, 'result'),
} satisfies Record<ClaudeCodeControlField, ControlFieldSpec>;

// ------------------------------------------------------------------------------------------------
//                The SDK reports startup settings before the prompt and active state on the primary stream
// ------------------------------------------------------------------------------------------------

const startup = new Set(['initialize', 'settings', 'context', 'getHooksListing', 'listPermissionRules']);
const successReason = oneOf('completed', 'stop_hook_prevented', 'hook_stopped', 'background_requested');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function valid(receipt: ClaudeCodeControlReceipt): boolean {
  if (!receipt.launchId) return receipt.send === 'refused';
  if (receipt.runtime?.route !== 'harness-login' && receipt.runtime?.route !== 'api-key') return false;
  const { requestId, sessionId, turnId, runId } = receipt.ids;
  if (turnId || runId || (requestId && !uuid.test(requestId)) || (sessionId && !uuid.test(sessionId))
    || (requestId && requestId === sessionId)) return false;
  const selected = new Map<ClaudeCodeControlField, unknown>();
  for (const entry of receipt.fields) {
    if (!('selected' in entry)) continue;
    if (!Object.hasOwn(claudeCodeControlFields, entry.field)) return false;
    if (entry.selected === null) return false;
    if (entry.field === 'model' && !isClaudeCodeSelector(entry.selected)) return false;
    selected.set(entry.field, entry.selected);
  }
  if (!selected.has('model') || !selected.has('settingSources') || !selected.has('strictMcpConfig')
    || !selected.has('mcpServers')) return false;

  const sent = new Set<ClaudeCodeControlField>();
  const read = new Set<ClaudeCodeControlField>();
  let startupConflict = false;
  let dispatched = false;
  let refused = false;
  let prompt = false;
  let confirmed = false;
  let closed = false;
  let uncertain = false;
  let failedResult = false;
  let withheldResult = false;
  let resultCount = 0;
  let settled = false;
  for (const [index, fact] of receipt.observations.entries()) {
    // The original output reader may drain its buffered terminal after disposal. No more native facts can arrive.
    if (closed && fact.kind !== 'settle' && fact.kind !== 'uncertain' && fact.kind !== 'invalidate') return false;
    if (refused && fact.kind !== 'cleanup') return false;
    // Only a failed queue push can split the reservation from its prompt identity.
    if (dispatched && !prompt && !uncertain && fact.kind !== 'bind' && fact.kind !== 'uncertain') return false;
    switch (fact.kind) {
      case 'sent':
        if (dispatched || !selected.has(fact.field) || fact.value === undefined) return false;
        sent.add(fact.field);
        break;
      case 'dispatch':
        if (sent.size !== selected.size || startupConflict || (selected.has('permissionMode') && !read.has('permissionMode'))) {
          return false;
        }
        dispatched = true;
        break;
      case 'uncertain': uncertain = true; break;
      case 'bind':
        if (!dispatched || settled || (!prompt && uncertain) || Object.keys(fact.ids).length !== 1) return false;
        if (fact.ids.requestId) prompt = true;
        else if (prompt && fact.ids.sessionId) confirmed = true;
        else return false;
        break;
      case 'used':
      case 'conflict':
      case 'reported':
        if (startup.has(fact.source)) {
          if (dispatched || fact.timing !== 'before_input' || fact.kind === 'used' || read.has(fact.field)
            || (sent.size !== selected.size && !receipt.overflow)) return false;
          read.add(fact.field);
          if (fact.kind === 'conflict' || (fact.field === 'autoCompactEnabled' && selected.has('compaction')
            && fact.value !== (selected.get('compaction') === 'auto'))) startupConflict = true;
        } else if (!confirmed) return false;
        if (fact.kind === 'reported' && fact.field === 'fastModeState' && conflictsWithClaudeCodeFastMode(selected.get('fastMode'), fact.value)) {
          // A refusal retains the startup state that caused it. After dispatch the
          // reader invalidates the evidence before recording a contradictory state.
          if (!dispatched) startupConflict = true;
          else if (!receipt.invalidation) return false;
        }
        if ((resultCount > 0 || settled) && fact.kind !== 'conflict' && (fact.field === 'model' || fact.field === 'activeModel')) return false;
        if (fact.kind === 'used' && (fact.field !== 'activeModel' || fact.source !== 'assistant')) return false;
        if (fact.kind === 'reported' && (fact.source === 'assistant' || (fact.field === 'permissionMode' && fact.source === 'system/status'))) return false;
        if (fact.kind === 'reported' && fact.field === 'model') {
          const active = receipt.observations[index - 1];
          if (fact.source !== init || active?.kind !== 'reported' || active.field !== 'activeModel' || active.source !== init
            || fact.value !== selected.get('model')) return false;
        }
        // The reader can receive another (late) result before the original terminal is drained.
        if (fact.field === 'terminalSubtype') resultCount++;
        if (fact.field === 'terminalReason' && !resultCount && !receipt.overflow) return false;
        if (resultCount === 1 && (fact.field === 'terminalSubtype' || fact.field === 'terminalReason')) {
          // Masking withholds evidence. Only a reported value can contradict native completion.
          if (fact.kind === 'conflict') withheldResult = true;
          else if (fact.field === 'terminalSubtype' && fact.value !== 'success') failedResult = true;
          else if (fact.field === 'terminalReason' && !successReason(fact.value)) failedResult = true;
        }
        break;
      case 'settle':
        if (fact.outcome === 'completed') {
          if (!prompt || failedResult) return false;
          // Missing native identity or a withheld result must leave the proof explicitly incomplete.
          // Overflow can drop a result detail, but the kit reserves capacity for session binding.
          if (receipt.invalidation?.phase !== 'observe' && (!confirmed || withheldResult || (!resultCount && !receipt.overflow))) return false;
        }
        settled = true;
        break;
      case 'refuse': refused = true; break;
      case 'cleanup': closed = fact.status === 'confirmed'; break;
      case 'child':
      case 'retry':
      case 'reroute':
        if (!confirmed) return false;
        break;
    }
  }
  // The shared engine compares sent values structurally on each individual transition.
  const last = receipt.observations.at(-1);
  return last?.kind !== 'sent' || !receipt.fields.some(row => row.field === last.field && row.outcome === 'mismatch');
}

export const claudeCodeControlSchema: ControlReceiptSchema<'claude_code', ClaudeCodeControlField> = {
  provider: 'claude_code', fields, validate: valid,
};

/** Replay checks internal consistency. Authenticate storage and compare the approved launch independently. */
export function parseClaudeCodeControlReceipt(value: unknown): ClaudeCodeControlReceipt {
  const receipt = parseControlReceipt(claudeCodeControlSchema, value);
  // The observer needs a dispatch draft. The queue write synchronously binds the prompt ID or records uncertainty.
  if (receipt.send === 'dispatched' && !receipt.ids.requestId) throw new TypeError('Invalid native control receipt.');
  return receipt;
}
