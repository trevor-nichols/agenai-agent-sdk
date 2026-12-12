// ------------------------------------------------------------------------------------------------
//                nativeShape.ts - Preserve recognized Grok observations across additive tags
// ------------------------------------------------------------------------------------------------

export function recordGrokBuildValue(value: unknown): Readonly<Record<string, unknown>> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : {};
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
