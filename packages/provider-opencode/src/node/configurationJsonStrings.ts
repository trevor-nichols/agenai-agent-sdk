import { OPENCODE_CONFIGURATION_DEPTH } from './configurationDocuments.js';
import type { OpenCodeConfigurationPath } from './configurationFieldMapping.js';
import { OPENCODE_MIXED_MAPS, type OpenCodeMixedMap, type OpenCodeReferencePosition } from './configurationWalk.js';

type Literal = Readonly<{ offset: number; raw: string }>;
type PlacedString = Literal & Readonly<{ position: OpenCodeReferencePosition }>;
const maps: Readonly<Record<string, OpenCodeMixedMap>> = OPENCODE_MIXED_MAPS;

/** Keep the exact text and position of each string token in validated JSONC, including member names. */
export function openCodeConfigurationStrings(text: string) {
  const tokens = text.matchAll(/\/\/[^\n\r]*|\/\*[\s\S]*?\*\/|"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]|[^\s{}\[\]:,"/]+/gu);
  const literals: Literal[] = [];
  const next = () => {
    for (const token of tokens) {
      if (token[0].startsWith('"')) literals.push({ offset: token.index, raw: token[0].slice(1, -1) });
      if (!token[0].startsWith('/')) return token;
    }
    return undefined;
  };
  let token = next();
  const take = () => {
    const current = token;
    token = next();
    return current;
  };
  const strings: (PlacedString | undefined)[] = [];
  let skipped = 0;
  const record = (match: RegExpMatchArray, position: OpenCodeReferencePosition) => {
    strings.push({ offset: match.index!, raw: match[0].slice(1, -1), position });
  };
  const walk = (path: OpenCodeConfigurationPath, key: string, kind?: OpenCodeMixedMap) => {
    const match = take();
    const start = match?.[0];
    if (start?.startsWith('"')) {
      if (path.length > OPENCODE_CONFIGURATION_DEPTH) skipped += 1;
      else record(match!, { path, key, ...(kind && { map: { kind, entry: key } }) });
      return;
    }
    if (start !== '{' && start !== '[') return;
    if (path.length > OPENCODE_CONFIGURATION_DEPTH) {
      skipped += 1;
      let depth = 1;
      while (token && depth > 0) {
        const delimiter = take()?.[0];
        if (delimiter === '{' || delimiter === '[') depth += 1;
        if (delimiter === '}' || delimiter === ']') depth -= 1;
      }
      return;
    }
    let index = 0;
    const members = new Map<string, { from: number; to: number; skipped: number }>();
    while (token && token[0] !== '}' && token[0] !== ']') {
      if (token[0] === ',') {
        take();
        continue;
      }
      if (start === '[') walk([...path, index++], key);
      else {
        const member = take()!;
        const name = JSON.parse(member[0]) as string;
        const child = [...path, name];
        // The parser keeps the last property, including when it replaces a whole object.
        const previous = members.get(name);
        if (previous) {
          strings.fill(undefined, previous.from, previous.to);
          skipped -= previous.skipped;
        }
        const from = strings.length;
        const skippedBefore = skipped;
        record(member, { path: child, key: name, site: 'key' });
        take(); // Colon.
        walk(child, name, Object.hasOwn(maps, key) ? maps[key] : undefined);
        members.set(name, { from, to: strings.length, skipped: skipped - skippedBefore });
      }
    }
    take();
  };
  walk([], '');
  return { strings: strings.filter((token) => token !== undefined), literals, skipped };
}
