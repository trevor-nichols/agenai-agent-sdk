// ------------------------------------------------------------------------------------------------
//                collaborationMode.ts - Codex's plan mode: its own preset for plan turns, the mode found for default ones - Dependencies: unoffered
// ------------------------------------------------------------------------------------------------

import type { AgentTurnInteractionMode } from '@agen-ai/agent-protocol';

import { codexMethodUnoffered, CodexUnsupportedError } from '../client/unoffered.js';
import { codexObject } from '../nativeTolerance.js';
import {
  codexRecord,
  codexString,
  isCodexAppServerNotification,
  type CodexAppServerInboundMessage,
  type CodexJsonObject,
  type CodexJsonValue,
} from '../protocol.js';
import type { CodexSettingsOutcome, CodexSettingsProposal } from './nativeSettings.js';

const LIST_METHOD = 'collaborationMode/list';
const SETTINGS_UPDATED_METHOD = 'thread/settings/updated';
const PLAN_MODE_UNSUPPORTED = 'codex_plan_mode_unsupported';

// ------------------------------------------------------------------------------------------------
//                Codex's Presets
// ------------------------------------------------------------------------------------------------

/** A `CollaborationModeMask`: a field Codex leaves null keeps the turn's own value. */
interface CodexPreset {
  readonly mode: string;
  readonly model: string | undefined;
  readonly effort: string | undefined;
}

function listedPresets(result: CodexJsonValue): readonly CodexPreset[] {
  const data = codexRecord(result).data;
  if (!Array.isArray(data)) throw new Error('codex_collaboration_mode_list_malformed');
  return data.flatMap((entry) => {
    const preset = codexRecord(entry);
    const mode = codexString(preset.mode);
    return mode === undefined ? [] : [{ mode, model: codexString(preset.model), effort: codexString(preset.reasoning_effort) }];
  });
}

// ------------------------------------------------------------------------------------------------
//                The Thread's Mode
// ------------------------------------------------------------------------------------------------

/** What Codex reports the thread runs with; a field it has not reported is undefined. */
interface CodexThreadMode {
  readonly mode?: string;
  readonly instructions?: CodexJsonValue;
  readonly model?: string;
  readonly effort?: CodexJsonValue;
}

/** The thread's mode before a plan this session sent; its mode is known before plan is sent. */
type CodexFoundMode = CodexThreadMode & { readonly mode: string };

/** The interaction mode a turn runs in; plan carries Codex's preset and the mode a later default turn returns to. */
export type CodexPreparedInteractionMode =
  | { readonly kind: 'default' }
  | { readonly kind: 'plan'; readonly preset: CodexPreset; readonly found: CodexFoundMode };

function sentMode(mode: string, model: string, effort: CodexJsonValue | undefined, instructions: CodexJsonValue): CodexJsonObject {
  return { mode, settings: { model, ...(effort === undefined ? {} : { reasoning_effort: effort }), developer_instructions: instructions } };
}

function reportedMode(report: CodexJsonObject, effortKey: 'effort' | 'reasoningEffort'): CodexThreadMode {
  const collaboration = codexObject(report.collaborationMode);
  const mode = codexString(collaboration?.mode);
  const model = codexString(report.model);
  return {
    ...(mode === undefined ? {} : { mode, instructions: codexRecord(collaboration?.settings).developer_instructions ?? null }),
    ...(model === undefined ? {} : { model }),
    ...(Object.hasOwn(report, effortKey) ? { effort: report[effortKey] ?? null } : {}),
  };
}

// ------------------------------------------------------------------------------------------------
//                Session Collaboration Modes
// ------------------------------------------------------------------------------------------------

export interface CodexCollaborationModes {
  /** The thread an opening (`thread/start`, `thread/resume` or `thread/fork`) bound, and what its response reports. */
  readonly observeOpening: (threadId: string, result: CodexJsonValue) => void;
  /** Codex's `thread/settings/updated` for the session's own thread. */
  readonly observe: (message: CodexAppServerInboundMessage) => void;
  /** Plan needs a plan preset from the running Codex; without one, the refusal is definitive for its process. */
  readonly prepare: (
    interactionMode: AgentTurnInteractionMode,
    list: (signal: AbortSignal | undefined) => Promise<CodexJsonValue>,
    signal: AbortSignal | undefined,
  ) => Promise<CodexPreparedInteractionMode>;
  /** `collaborationMode` for a turn whose other parameters are `params`. */
  readonly turn: (prepared: CodexPreparedInteractionMode, params: CodexJsonObject) => CodexSettingsProposal;
  /** `collaborationMode` for `thread/settings/update` once Codex acknowledged a plan; empty otherwise. */
  readonly restoration: () => CodexSettingsProposal;
  /** Whether a plan this session sent may still be on the thread. */
  readonly keepsPlan: () => boolean;
}

interface CodexReturnedMode {
  readonly sent: CodexJsonObject;
  readonly mode: CodexThreadMode;
}

/** The mode found, with the model and effort the turn carried, else the ones found. */
function returnedMode(found: CodexFoundMode, params: CodexJsonObject): CodexReturnedMode | undefined {
  const model = codexString(params.model) ?? found.model;
  if (model === undefined) return undefined;
  const effort = Object.hasOwn(params, 'effort') ? params.effort : found.effort;
  const instructions = found.instructions ?? null;
  return {
    sent: sentMode(found.mode, model, effort, instructions),
    mode: { mode: found.mode, instructions, model, ...(effort === undefined ? {} : { effort }) },
  };
}

/** The mode found before a plan this session sent, and what returns to it once Codex acknowledged the plan. */
interface CodexHeldPlan {
  readonly found: CodexFoundMode;
  readonly back: CodexReturnedMode | undefined;
}

/**
 * A plan turn sends Codex's plan preset, which Codex keeps on the thread for later turns and resumes. Once
 * Codex acknowledged it, the plan turn's end, or the session's close at the latest, sends back the mode found
 * before it with `thread/settings/update`; a default turn while a plan may still be on the thread sends it
 * back on its `turn/start`, once. A mode Codex has not reported is Codex's default preset (a started or
 * forked thread opens in it), which plan then requires.
 */
export function createCodexCollaborationModes(): CodexCollaborationModes {
  let threadId: string | undefined;
  let reported: CodexThreadMode = {};
  /** Listed by the Codex process of the current opening. */
  let presets: readonly CodexPreset[] | 'unoffered' | undefined;
  let held: CodexHeldPlan | undefined;

  const proposal = (sent: CodexJsonObject | undefined, record: (outcome: CodexSettingsOutcome) => void): CodexSettingsProposal => {
    let settled = false;
    return {
      params: sent === undefined ? {} : { collaborationMode: sent },
      settle(outcome) {
        if (settled) return;
        settled = true;
        record(outcome);
      },
    };
  };
  const returned = (entry: CodexHeldPlan, back: CodexReturnedMode) => (outcome: CodexSettingsOutcome) => {
    if (outcome !== 'accepted' || held !== entry) return;
    held = undefined;
    // Codex reports the change once it applies it, which a later turn may read only after preparing its own mode.
    reported = { ...reported, ...back.mode };
  };

  return Object.freeze<CodexCollaborationModes>({
    observeOpening(openedThreadId, result) {
      threadId = openedThreadId;
      presets = undefined;
      reported = { ...reported, ...reportedMode(codexRecord(result), 'reasoningEffort') };
    },
    observe(message) {
      if (!isCodexAppServerNotification(message) || message.method !== SETTINGS_UPDATED_METHOD) return;
      if (threadId === undefined || message.params?.threadId !== threadId) return;
      const settings = codexObject(message.params.threadSettings);
      if (settings) reported = { ...reported, ...reportedMode(settings, 'effort') };
    },
    async prepare(interactionMode, list, signal) {
      if (interactionMode === 'default') return { kind: 'default' };
      if (presets === undefined) {
        try {
          presets = listedPresets(await list(signal));
        } catch (error) {
          if (!codexMethodUnoffered(error, LIST_METHOD)) throw error;
          presets = 'unoffered';
        }
      }
      if (presets === 'unoffered') {
        throw new CodexUnsupportedError(PLAN_MODE_UNSUPPORTED, 'The running Codex does not list collaboration modes.');
      }
      const preset = presets.find((listed) => listed.mode === 'plan');
      if (!preset) throw new CodexUnsupportedError(PLAN_MODE_UNSUPPORTED, 'The running Codex offers no plan collaboration mode.');
      if (held) return { kind: 'plan', preset, found: held.found };
      if (reported.mode !== undefined) return { kind: 'plan', preset, found: { ...reported, mode: reported.mode } };
      const defaultMode = presets.find((listed) => listed.mode === 'default')?.mode;
      if (defaultMode === undefined) {
        throw new CodexUnsupportedError(PLAN_MODE_UNSUPPORTED, 'The running Codex offers no default collaboration mode to return to.');
      }
      return { kind: 'plan', preset, found: { ...reported, mode: defaultMode, instructions: null } };
    },
    turn(prepared, params) {
      if (prepared.kind === 'plan') {
        const effort = Object.hasOwn(params, 'effort') ? params.effort : undefined;
        const planModel = prepared.preset.model ?? codexString(params.model) ?? reported.model;
        if (planModel === undefined) throw new Error('codex_collaboration_mode_model_unknown');
        const sent = sentMode(prepared.preset.mode, planModel, prepared.preset.effort ?? effort ?? reported.effort, null);
        const back = returnedMode(prepared.found, params);
        return proposal(sent, (outcome) => {
          if (outcome === 'refused' || outcome === 'unsent') return;
          // A plan Codex acknowledged earlier is still on the thread whatever this one's lost answer hides.
          const acknowledged = outcome === 'accepted' || held?.back !== undefined;
          held = { found: prepared.found, back: acknowledged ? back ?? held?.back : undefined };
        });
      }
      const entry = held;
      if (entry === undefined) return proposal(undefined, () => {});
      const back = returnedMode(entry.found, params);
      if (back === undefined) throw new Error('codex_collaboration_mode_model_unknown');
      return proposal(back.sent, returned(entry, back));
    },
    restoration() {
      const entry = held;
      return entry?.back === undefined ? proposal(undefined, () => {}) : proposal(entry.back.sent, returned(entry, entry.back));
    },
    keepsPlan: () => held !== undefined,
  });
}
