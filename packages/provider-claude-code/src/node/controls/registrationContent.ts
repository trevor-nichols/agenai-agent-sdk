// ------------------------------------------------------------------------------------------------
//                registrationContent.ts - Closed Claude settings and text-only plugin formats
// ------------------------------------------------------------------------------------------------

import { containsHostSensitiveMaterial, containsHostUrlCredentialMaterial } from '@agen-ai/provider-kit';
import { z } from 'zod/v4';

const text = z.string().min(1).max(4096).refine(value => value.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value)
  && value.trim() === value && !containsHostSensitiveMaterial(value) && !containsHostUrlCredentialMaterial(value));

export const passiveClaudeSettings = {
  language: text.max(128).optional(),
  outputStyle: z.enum(['default', 'Explanatory', 'Learning']).optional(),
  respectGitignore: z.boolean().optional(),
};
const fileSettings = z.strictObject({ ...passiveClaudeSettings, $schema: text.optional() });
const manifest = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u), version: text.max(128).optional(),
  description: text.max(1024).optional(), $schema: text.optional(), license: text.optional(),
  homepage: text.optional(), repository: text.optional(), keywords: z.array(text.max(128)).max(64).optional(),
});

/** Both supported JSON formats are flat. Count actual property tokens so escaped duplicate keys cannot disappear in JSON.parse. */
function flatDocument(body: string): unknown {
  const value: unknown = JSON.parse(body);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError();
  let keys = 0;
  for (const token of body.matchAll(/"(?:[^"\\]|\\.)*"/gu)) {
    let end = token.index + token[0].length;
    while (end < body.length && /\s/u.test(body[end]!)) end++;
    if (body[end] === ':') keys++;
  }
  if (keys !== Object.keys(value).length) throw new TypeError();
  return value;
}

export function registerClaudeCodeFileSettings(body: string, writers: Set<string>) {
  const settings = fileSettings.parse(flatDocument(body));
  for (const key of Object.keys(settings)) {
    if (key === '$schema') continue;
    if (writers.has(key)) throw new TypeError();
    writers.add(key);
  }
  return Object.freeze(settings);
}

/** Commands, skills and agents can declare hooks, tool permissions or inline shell expansion even in Markdown. */
export function registerClaudeCodePluginText(path: string, body: string): string | undefined {
  if (path === '.claude-plugin/plugin.json') return manifest.parse(flatDocument(body)).name;
  if (path !== 'README.md' && !/^(?:commands|agents|skills)\/(?:[\w.-]+\/)*[\w.-]+\.md$/u.test(path)) throw new TypeError();
  if (containsHostSensitiveMaterial(body) || /![ \t]*`|^[ \t]*![ \t]+\S/mu.test(body)) throw new TypeError();
  const lines = body.trimStart().split(/\r\n?|\n/u);
  if (lines[0]?.trim() !== '---') return;
  const fields = new Set<string>();
  for (const line of lines.slice(1, 65)) {
    if (line.trim() === '---') return;
    if (!line.trim()) continue;
    const field = /^(name|description|argument-hint):[ \t]+(.+)$/u.exec(line);
    if (!field || fields.has(field[1]!)) throw new TypeError();
    const value = field[2]!.trim();
    // Admit plain and JSON-quoted strings without interpreting arbitrary YAML tags, aliases or maps.
    if (value.startsWith('"')) text.parse(JSON.parse(value));
    else if (!/^[A-Za-z0-9][\w ,./()_-]*$/u.test(value)) throw new TypeError();
    fields.add(field[1]!);
  }
  throw new TypeError();
}
