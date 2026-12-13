import { openCodeJsonEscaped } from './credentialForms.js';
import type { OpenCodeConfigurationSpellings } from './configurationSpellings.js';
import type { OpenCodeCredentialSpelling, OpenCodeTokenRange } from './credentialNames.js';

/** A missing range is opaque. A null range permits whole matches only. */
export type OpenCodeSpellingProtection = OpenCodeTokenRange | undefined | null;

/** Preserve the same claim when a document is learned before or after the credential itself. */
export function createOpenCodeProtectedSpellings() {
  const values = new Set<string>();
  const tokenPositions = new Map<string, OpenCodeTokenRange[]>();
  const written = new Map<string, Map<string, OpenCodeCredentialSpelling>>();
  let revision = 0;
  const remember = (form: string, tokenRange: OpenCodeSpellingProtection) => {
    const added = !values.has(form);
    const ranges = tokenPositions.get(form) ?? [];
    if (tokenRange === null) {
      if (!added) return false;
    } else {
      const [start, end] = tokenRange ?? [0, form.length];
      if (ranges.some(([first, last]) => start === first && end === last)) return false;
      ranges.push([start, end]);
    }
    tokenPositions.set(form, ranges);
    values.add(form);
    revision += 1;
    return added;
  };
  const rememberJson = (form: string, tokenRange: OpenCodeSpellingProtection) => {
    const grew = remember(form, tokenRange);
    const escaped = openCodeJsonEscaped(form);
    if (escaped === form) return grew;
    const escapedOffset = (offset: number) => openCodeJsonEscaped(form.slice(0, offset)).length;
    const range: OpenCodeSpellingProtection = tokenRange && [escapedOffset(tokenRange[0]), escapedOffset(tokenRange[1])];
    return remember(escaped, range) || grew;
  };
  const project = ({ text, offsets }: OpenCodeCredentialSpelling, range?: OpenCodeSpellingProtection) =>
    rememberJson(text, range && [offsets[range[0]]!, offsets[range[1]]!]);

  return {
    values,
    revision: () => revision,
    tokenRanges: (value: string) => tokenPositions.get(value),
    protect(form: string, range?: OpenCodeSpellingProtection) {
      let grew = rememberJson(form, range);
      for (const spelling of written.get(form)?.values() ?? []) grew = project(spelling, range) || grew;
      return grew;
    },
    register(spellings: readonly OpenCodeConfigurationSpellings[]) {
      let grew = false;
      for (const index of spellings) {
        for (const [value, forms] of index) {
          const known = written.get(value) ?? new Map<string, OpenCodeCredentialSpelling>();
          written.set(value, known);
          const ranges = tokenPositions.get(value);
          for (const form of forms) {
            if (known.has(form.text)) continue;
            known.set(form.text, form);
            if (ranges) for (const range of ranges.length ? ranges : [null]) grew = project(form, range) || grew;
          }
        }
      }
      return grew;
    },
  };
}
