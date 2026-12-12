// ------------------------------------------------------------------------------------------------
//                inputCapability.ts - OpenCode run input: declared by the provider, narrowed by OpenCode's models
// ------------------------------------------------------------------------------------------------

import type { AgentOperationInputCapability } from '@agen-ai/agent-protocol';

import type { OpenCodeEffectiveSettings } from './effectiveSettings.js';
import type { OpenCodeMaterialization } from './materializationRuntime.js';
import { OPENCODE_UNREADABLE } from './settingOwnership.js';
import { parseOpenCodeSessionState } from './settingReports.js';
import { OpenCodeTurnError } from './turnErrors.js';

/** No images only when OpenCode's own default model is known not to accept image input; one the provider could not read is left to OpenCode. */
export function opencodeInstanceInputCapability(
  declared: AgentOperationInputCapability,
  imageInput: boolean | undefined,
): AgentOperationInputCapability {
  return imageInput !== false ? declared : Object.freeze({ ...declared, images: Object.freeze({ kind: 'unsupported' as const }) });
}

/**
 * A turn and a steer refuse images only when the session's current model is known and lists no image input. What the
 * provider could not read (the session, OpenCode's default model, its model list) is left to OpenCode, which decides.
 */
export async function assertOpenCodeSessionTakesImages(materialization: Pick<OpenCodeMaterialization, 'client'>, nativeSessionId: string,
  effective: OpenCodeEffectiveSettings, signal?: AbortSignal): Promise<void> {
  const read = await materialization.client.request({ operation: 'session.get', method: 'GET',
    path: `/api/session/${encodeURIComponent(nativeSessionId)}`, ...(signal ? { signal } : {}) }).then((value) => ({ value }), () => undefined);
  signal?.throwIfAborted();
  if (!read) return;
  const session = parseOpenCodeSessionState(read.value);
  // A model OpenCode reported in no readable form is left to OpenCode, never taken for its default.
  if (session.model === OPENCODE_UNREADABLE) return;
  const ref = session.model ? `${session.model.providerID}/${session.model.id}` : effective.defaultModel?.ref;
  if (ref === undefined) return;
  const model = effective.models.find((candidate) => candidate.ref === ref) ?? (effective.defaultModel?.ref === ref ? effective.defaultModel : undefined);
  if (!model && effective.unread?.some((catalog) => catalog === 'models' || catalog === 'defaultModel')) return;
  if (!model?.imageInput) throw new OpenCodeTurnError('opencode_image_input_unadvertised');
}
