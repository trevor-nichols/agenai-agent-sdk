// ------------------------------------------------------------------------------------------------
//                nativeShape.ts - Preserve recognized Grok observations across additive tags
// ------------------------------------------------------------------------------------------------

/** Nested session claims shared by ownership, permissions and selection. Option rows are separate payloads. */
export const GROK_BUILD_SESSION_HEADER_KEYS = ['_meta', 'x.ai/sessionDetail', 'sessionDetail', 'header', 'x.ai/sessionConfig'] as const;

export function recordGrokBuildValue(value: unknown): Readonly<Record<string, unknown>> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : {};
}

/** Routing keeps its original precedence. Controlled turns also check every explicit claim. */
export function grokBuildPromptIdentity(params: Readonly<Record<string, unknown>>, update: Readonly<Record<string, unknown>> = {}) {
  const envelope = recordGrokBuildValue(params._meta);
  const nested = recordGrokBuildValue(update._meta);
  const claims = [update.prompt_id, update.promptId, envelope.promptId, nested.promptId,
    params.prompt_id, params.promptId, envelope.prompt_id, nested.prompt_id];
  const first = claims.find(value => value != null);
  const id = typeof first === 'string' && first.length > 0 && first.length <= 256 ? first : undefined;
  return { id, conflict: claims.some(value => value != null && value !== id) };
}

export function grokBuildConfigurationOptions(value: unknown) {
  return Array.isArray(value) ? value.map(recordGrokBuildValue).filter((option) =>
    typeof option.id === 'string' && typeof option.currentValue === 'string') : [];
}

/** Text-bearing blocks retain their meaning when a newer peer uses a new tag. */
export function grokBuildBlockText(value: unknown): string | undefined {
  const { text } = recordGrokBuildValue(value);
  return typeof text === 'string' ? text : undefined;
}

export function grokBuildDiffBlock(value: unknown) {
  const block = recordGrokBuildValue(value);
  const path = block.path;
  return typeof path === 'string'
    && (block.type === 'diff' || 'oldText' in block || typeof block.newText === 'string') ? { ...block, path, oldText: block.oldText } : undefined;
}
