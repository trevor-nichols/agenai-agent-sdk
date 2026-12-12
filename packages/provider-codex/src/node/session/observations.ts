// ------------------------------------------------------------------------------------------------
//                observations.ts - Codex state a session keeps across materializations of its thread
// ------------------------------------------------------------------------------------------------

import { createCodexCollaborationGraph } from '../collaboration.js';
import { createCodexContextUsage } from '../contextUsage.js';
import { CODEX_RAW_DISPLAY, type CodexDisplay } from '../displayText.js';
import type { CodexEffectiveSettings } from '../effectiveSettings.js';
import { createCodexGeneratedImages } from '../generatedImages.js';
import type { CodexSessionObservations } from '../mapperTypes.js';
import { createCodexSessionThreads } from '../sessionThreads.js';
import { createCodexSessionNativeSettings } from './nativeSettings.js';
import { createCodexSessionOwner } from './sessionOwner.js';

export function createCodexSessionObservations(
  effective: () => CodexEffectiveSettings | undefined = () => undefined,
  display: CodexDisplay = CODEX_RAW_DISPLAY,
): CodexSessionObservations {
  let childAggregate = 0;
  return Object.freeze({
    collaboration: createCodexCollaborationGraph(),
    contextUsage: createCodexContextUsage(),
    generatedImages: createCodexGeneratedImages(),
    filePreviewEdits: new Map<string, Set<string>>(),
    hookNames: new Map<string, string>(),
    itemTypes: new Map<string, string>(),
    nextChildAggregate: () => ++childAggregate,
    threads: createCodexSessionThreads(),
    settings: createCodexSessionNativeSettings(effective),
    owner: createCodexSessionOwner(),
    display: display.session(),
  });
}
