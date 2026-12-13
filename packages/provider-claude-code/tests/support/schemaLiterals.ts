// ------------------------------------------------------------------------------------------------
//                schemaLiterals.ts - Every enum and discriminator the installed SDKs declare (checklist 10)
// ------------------------------------------------------------------------------------------------
// Read from the Claude Agent SDK's sdk.d.ts and the Anthropic SDK's message types (stream events,
// content blocks, deltas, stop reasons) that its messages embed: every property typed as one string
// literal or a union of them, directly or through a literal-union alias, keyed by property name.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);

export function claudeAgentSdkDirectory(): string {
  return dirname(require.resolve('@anthropic-ai/claude-agent-sdk'));
}

function anthropicSdkDirectory(): string {
  let directory = dirname(createRequire(join(claudeAgentSdkDirectory(), 'sdk.mjs')).resolve('@anthropic-ai/sdk'));
  while (!directory.endsWith('/sdk')) directory = dirname(directory);
  return directory;
}

export function schemaSources(): readonly string[] {
  const anthropic = anthropicSdkDirectory();
  return [
    join(claudeAgentSdkDirectory(), 'sdk.d.ts'),
    join(anthropic, 'resources/messages/messages.d.ts'),
    join(anthropic, 'resources/beta/messages/messages.d.ts'),
  ].map((file) => readFileSync(file, 'utf8'));
}

const LITERAL = /^'([^']*)'$/u;

function tokens(expression: string): string[] {
  return expression.split('|').map((part) => part.trim().replace(/^\(|\)$/gu, '').trim()).filter(Boolean);
}

export interface SchemaContainers {
  /** Every declaration is `unknown`, `any` or a record of unknown values: the whole value is content. */
  readonly opaque: ReadonlySet<string>;
  /** Every declaration is a record or index signature: its keys are content, its values are typed. */
  readonly maps: ReadonlySet<string>;
  /** Some declaration is opaque or a record: an object here may carry content keys (tool inputs, for example). */
  readonly keyed: ReadonlySet<string>;
}

/** Which property names hold content (opaque values, or maps keyed by content) rather than declared members. */
export function schemaContainers(sources: readonly string[] = schemaSources()): SchemaContainers {
  const kinds = new Map<string, Set<'opaque' | 'map' | 'structured'>>();
  for (const source of sources) {
    for (const match of source.matchAll(/^\s*(?:readonly\s+)?(\w+)\??\s*:\s*([^;\n]+);/gmu)) {
      const type = match[2]!.replace(/\s*\|\s*(?:null|undefined)/gu, '').trim();
      const kind = /^(?:unknown|any|Record<string,\s*(?:unknown|any)>|\{\s*\[\w+:\s*string\]:\s*(?:unknown|any);?\s*\})$/u.test(type) ? 'opaque'
        : /^(?:Record<string,|\{\s*\[\w+:\s*string\]:)/u.test(type) ? 'map' : 'structured';
      kinds.set(match[1]!, (kinds.get(match[1]!) ?? new Set()).add(kind));
    }
  }
  const opaque = new Set<string>();
  const maps = new Set<string>();
  const keyed = new Set<string>();
  for (const [key, declared] of kinds) {
    if (declared.has('opaque') || declared.has('map')) keyed.add(key);
    if (declared.has('structured')) continue;
    (declared.has('map') ? maps : opaque).add(key);
  }
  return { opaque, maps, keyed };
}

/** Property name -> every string literal any declaration of that property admits. */
export function schemaLiterals(sources: readonly string[] = schemaSources()): ReadonlyMap<string, ReadonlySet<string>> {
  const aliases = new Map<string, string[]>();
  for (const source of sources) {
    for (const match of source.matchAll(/(?:export\s+)?(?:declare\s+)?type\s+(\w+)\s*=\s*([^;{}=<>]+);/gu)) {
      aliases.set(match[1]!, tokens(match[2]!));
    }
  }
  const resolve = (token: string, seen = new Set<string>()): string[] => {
    const literal = LITERAL.exec(token)?.[1];
    if (literal !== undefined) return [literal];
    const name = token.split('.').at(-1)!;
    if (seen.has(name) || !aliases.has(name)) return [];
    seen.add(name);
    return aliases.get(name)!.flatMap((part) => resolve(part, seen));
  };
  const keys = new Map<string, Set<string>>();
  for (const source of sources) {
    for (const match of source.matchAll(/^\s*(?:readonly\s+)?(\w+)\??\s*:\s*([^;{}()=<>\n]+);/gmu)) {
      const values = tokens(match[2]!).flatMap((token) => resolve(token));
      if (values.length === 0) continue;
      const known = keys.get(match[1]!) ?? new Set<string>();
      for (const value of values) known.add(value);
      keys.set(match[1]!, known);
    }
  }
  return keys;
}
