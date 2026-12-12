// ------------------------------------------------------------------------------------------------
//                sessionState.ts - Native ACP configuration state reported for one Grok session
// ------------------------------------------------------------------------------------------------

import { grokBuildOptionId } from './effectiveSettings.js';
import { grokBuildConfigurationOptions } from './nativeShape.js';

export { recordGrokBuildValue } from './nativeShape.js';

export interface GrokBuildSessionState {
  readonly model?: string;
  readonly modelConfigId?: string;
  readonly effort?: string;
  readonly effortConfigId?: string;
  readonly permissionMode?: string;
}

export interface GrokBuildConfigurationReport extends GrokBuildSessionState {
  readonly mode?: string;
}

export interface GrokBuildModeObservation {
  readonly mode?: string;
}

/** All state is observed at frame intake. A list replaces earlier options, while dedicated reports patch their value. */
export function createGrokBuildSessionState() {
  let state: GrokBuildSessionState = {};
  let modelFromConfiguration = false;
  let effortFromConfiguration = false;
  let mode: GrokBuildModeObservation = Object.freeze({});
  let modeFromConfiguration = false;

  const recordMode = (value: string) => {
    modeFromConfiguration = false;
    if (mode.mode !== value) mode = Object.freeze({ mode: value });
    return mode;
  };

  return Object.freeze({
    sessionState: () => state,
    modeObservation: () => mode,
    recordMode,
    recordConfiguration({ mode: reportedMode, ...next }: GrokBuildConfigurationReport, replace = false) {
      if (replace) {
        const { model, effort } = state;
        // Dedicated reports have independent authority from the config option list.
        state = Object.freeze({
          ...(!modelFromConfiguration && model !== undefined ? { model } : {}),
          ...(!effortFromConfiguration && effort !== undefined ? { effort } : {}),
          ...next,
        });
        modelFromConfiguration = next.model !== undefined;
        effortFromConfiguration = next.effort !== undefined;
      } else {
        if (next.model !== undefined) modelFromConfiguration = false;
        if (next.effort !== undefined) effortFromConfiguration = false;
        state = Object.freeze({ ...state, ...next });
      }
      if (reportedMode !== undefined) {
        recordMode(reportedMode);
        modeFromConfiguration = replace;
      } else if (replace && modeFromConfiguration) {
        mode = Object.freeze({});
        modeFromConfiguration = false;
      }
    },
  });
}

export function grokBuildConfigurationReport(options: unknown): GrokBuildConfigurationReport {
  const values = grokBuildConfigurationOptions(options);
  const select = (id: string, category?: string) => values.find((option) => option.id === id)
    ?? (category === undefined ? undefined : values.find((option) => option.category === category
      && option.id !== 'permission_mode' && option.id !== 'permissionMode'));
  const modelSelector = select('model', 'model');
  const effortSelector = select('reasoning_effort', 'thought_level');
  const model = grokBuildOptionId(modelSelector?.currentValue);
  const modelConfigId = typeof modelSelector?.id === 'string' ? modelSelector.id : undefined;
  const effort = grokBuildOptionId(effortSelector?.currentValue);
  const effortConfigId = typeof effortSelector?.id === 'string' ? effortSelector.id : undefined;
  const permissionMode = grokBuildOptionId((select('permission_mode') ?? select('permissionMode'))?.currentValue);
  const mode = grokBuildOptionId(select('mode', 'mode')?.currentValue);
  return { ...(model === undefined ? {} : { model }), ...(modelConfigId === undefined ? {} : { modelConfigId }),
    ...(effort === undefined ? {} : { effort }), ...(effortConfigId === undefined ? {} : { effortConfigId }),
    ...(permissionMode === undefined ? {} : { permissionMode }), ...(mode === undefined ? {} : { mode }) };
}
