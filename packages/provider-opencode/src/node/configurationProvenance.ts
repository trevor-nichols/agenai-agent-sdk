import { OPENCODE_REFERENCE, type OpenCodeConfigurationJson as Json } from './configurationDocuments.js';
import { openCodeOccurrenceKeys, type OpenCodeConfigurationAlignment } from './configurationFieldMapping.js';
import type { OpenCodeCredentialDocument } from './configurationLearning.js';
import type { OpenCodeValueOrigin, OpenCodeWrittenRange } from './credentialValue.js';

export type OpenCodeOccurrenceOrigin = Readonly<{ raw?: true; origin?: OpenCodeValueOrigin | 'ambiguous';
  written?: Readonly<{ template: string; ranges: readonly OpenCodeWrittenRange[] }> }>;
type AlignmentAt = (position: string, template: string, value: string) => OpenCodeConfigurationAlignment | undefined;

/** Align the value with its authored occurrence or carry ambiguity to the admission rules. */
export function openCodeOccurrenceOrigins(document: OpenCodeCredentialDocument, templates: ReadonlyMap<string, string>,
  alignmentAt: AlignmentAt, effective: Json | undefined, pending: boolean) {
  const writtenKey = openCodeOccurrenceKeys(document.evaluated?.resolved ?? document.written, !document.evaluated?.resolved);
  const effectiveKey = openCodeOccurrenceKeys(effective);
  const aliases = new Map<string, string[]>();
  const unparsed = document.sourceText !== undefined && !document.written;
  for (const position of templates.keys()) {
    const key = writtenKey(position);
    const positions = aliases.get(key) ?? [];
    positions.push(position);
    aliases.set(key, positions);
  }
  return (position: string, value: string, endpoint = false): OpenCodeOccurrenceOrigin => {
    const candidates = aliases.get(effectiveKey(position));
    if (!candidates) return pending || document.unread || unparsed || (endpoint && document.written) ? { origin: 'ambiguous' } : {};
    const matching = candidates.flatMap((authored) => {
      const template = templates.get(authored)!;
      const alignment = alignmentAt(authored, template, value);
      if (alignment) return [{ origin: alignment.origin, written: { template, ranges: alignment.ranges }, raw: alignment.raw }];
      return template === value ? [{}] : [];
    });
    if (matching.length === 1) return matching[0]!;
    const unresolved = !document.evaluated?.resolved && candidates.some((key) => templates.get(key)!.match(OPENCODE_REFERENCE));
    if (matching.length > 1 || document.unread || unresolved || endpoint) {
      return { origin: 'ambiguous' };
    }
    return {};
  };
}
