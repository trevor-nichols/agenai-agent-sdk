#!/usr/bin/env node
// ------------------------------------------------------------------------------------------------
//                sanitize-fixtures.mjs - Raw spike recordings to committed fixtures - Dependencies: Node.js
// ------------------------------------------------------------------------------------------------
// Usage: node scripts/sanitize-fixtures.mjs <raw dir> <fixtures dir>. Replaces machine paths with
// placeholders, every UUID and native identifier with a stable fake, Claude Code's catalog text and
// built-in names with synthetic ones (fixture-text.mjs), and keeps only environment variable names
// Claude Code documents. Fails if a key prefix or an email address survives.
// `node scripts/sanitize-fixtures.mjs --rewrite <fixtures dir>` applies the path and text rules again to
// committed fixtures, in place; their identifiers are already fakes.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { rewriteStreamedInputs, streamedNameMismatches, subagentTypeSpans, synthesizeCatalogText } from './fixture-text.mjs';

const [rawDir, outDir] = process.argv.slice(2);
if (!rawDir || !outDir) throw new Error('usage: sanitize-fixtures.mjs <raw dir> <fixtures dir> | --rewrite <fixtures dir>');

const ENV_NAMES = /^(ANTHROPIC_API_KEY|HOME|PATH|TMPDIR|LANG|TERM|SHELL|USER|CLAUDE_[A-Z_]+|NODE_[A-Z_]+)$/u;
const PATHS = [
  [/\/opt\/homebrew\/Cellar\/node@24\/[^/"]+\/bin\/node/gu, '/usr/local/bin/node'],
  [/\/Users\/tan\/\.t3\/worktrees\/agenai\/[^/"]+\/packages\/ai\/provider-claude-code/gu, '/opt/claude-spike'],
  [/\/Users\/tan\/\.t3\/worktrees\/agenai\/[^/"]+\/node_modules\/[^"]*?\/claude(?=")/gu, '/opt/claude-spike/node_modules/claude'],
  [/\/(?:Users\/tan|home\/user)\/\.t3\/worktrees\/agenai\/[^/"\s]+\//gu, '/opt/claude-spike/'],
  [/(?:\/private)?\/tmp\/nhf-claude-spike\/workspaces\/[a-z-]+/gu, '/workspace/project'],
  [/-private-tmp-nhf-claude-spike-workspaces-[a-z-]+/gu, '-workspace-project'],
  [/(?:\/private)?\/tmp\/nhf-claude-spike\/home/gu, '/home/user'],
  [/(?:\/private)?\/tmp\/nhf-claude-spike\/cfg-empty/gu, '/home/user/.claude-empty'],
  [/(?:\/private)?\/tmp\/nhf-claude-spike/gu, '/workspace'],
  [/(?:\/private)?\/tmp\/claude-\d+\//gu, '/tmp/claude-1000/'],
  [/\/tmp\/cc-socks\/\d+\.sock/gu, '/tmp/cc-socks/1000.sock'],
  [/\/Users\/tan/gu, '/home/user'],
];
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gu;

function createIdentities() {
  const maps = new Map();
  const fake = (kind, native, format) => {
    if (!maps.has(kind)) maps.set(kind, new Map());
    const map = maps.get(kind);
    if (!map.has(native)) map.set(native, format(map.size + 1));
    return map.get(native);
  };
  return (text) => text
    .replace(UUID, (id) => fake('uuid', id, (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`))
    .replace(/\btoolu_[A-Za-z0-9]{20,}\b/gu, (id) => fake('tool', id, (n) => `toolu_fake${String(n).padStart(4, '0')}`))
    .replace(/\b(?:msg|req)_[A-Za-z0-9]{20,}\b/gu, (id) => fake('api', id, (n) => `msg_fake${String(n).padStart(4, '0')}`))
    .replace(/"(task_id|agentId|agent_id|parent_task_id|owner_task_id)":"([a-z0-9]{8,20})"/gu,
      (_match, key, id) => `"${key}":"${fake('task', id, (n) => `task${String(n).padStart(4, '0')}`)}"`)
    .replace(/\b(a[0-9a-f]{16}|b[a-z0-9]{8})\b/gu, (id) => maps.get('task')?.get(id) ?? id)
    .replace(/"run_id":"([a-z0-9-]{10,})"/gu, (_match, id) => `"run_id":"${fake('run', id, (n) => `run-${String(n).padStart(4, '0')}`)}"`)
    .replace(/"request_id":"([a-z0-9]{8,16})"/gu, (_match, id) => `"request_id":"${fake('control', id, (n) => `ctl${String(n).padStart(5, '0')}`)}"`)
    .replace(/"signature":"[A-Za-z0-9+/=]{20,}"/gu, '"signature":"fake-signature"')
    .replace(/"pid":\d+/gu, '"pid":1000')
    .replace(/"request_sent_wall_ms":\d+/gu, '"request_sent_wall_ms":0');
}

/** The spans of a streamed tool input that the path rules and built-in names replace. */
function streamedSpans(text) {
  const spans = [];
  for (const [pattern, replacement] of PATHS) {
    for (const match of text.matchAll(pattern)) {
      spans.push({ start: match.index, end: match.index + match[0].length, text: match[0].replace(new RegExp(pattern.source, 'u'), replacement) });
    }
  }
  spans.push(...subagentTypeSpans(text));
  spans.sort((a, b) => a.start - b.start);
  return spans.filter((span, index) => index === 0 || span.start >= spans[index - 1].end);
}

function synthesize(fixture) {
  const streamed = rewriteStreamedInputs(fixture, streamedSpans);
  synthesizeCatalogText(fixture);
  const mismatches = streamedNameMismatches(fixture, streamed);
  if (mismatches.length) throw new Error(`a streamed subagent_type disagrees with its final input: ${mismatches.join('; ')}`);
  return fixture;
}

function sanitize(text, identities = (value) => value) {
  let next = text;
  for (const [pattern, replacement] of PATHS) next = next.replace(pattern, replacement);
  next = identities(next);
  if (/sk-ant-(?!api03-FAKE)/u.test(next)) throw new Error('a key prefix survived sanitization');
  const emails = next.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu)?.filter((email) => !email.endsWith('@example.com'));
  if (emails?.length) throw new Error(`an email address survived sanitization: ${emails.length}`);
  return next;
}

if (rawDir === '--rewrite') {
  for (const dir of ['cli', 'sdk']) {
    for (const file of readdirSync(path.join(outDir, dir)).filter((name) => name.endsWith('.json') && name !== 'probes.json').sort()) {
      const target = path.join(outDir, dir, file);
      writeFileSync(target, `${sanitize(JSON.stringify(synthesize(JSON.parse(readFileSync(target, 'utf8'))), null, 1))}\n`);
    }
  }
  process.stdout.write(`rewrote the fixtures in ${outDir}\n`);
  process.exit(0);
}

mkdirSync(path.join(outDir, 'sdk'), { recursive: true });
mkdirSync(path.join(outDir, 'cli'), { recursive: true });
for (const file of readdirSync(rawDir).sort()) {
  const identities = createIdentities();
  const raw = readFileSync(path.join(rawDir, file), 'utf8');
  if (file.endsWith('.cli.jsonl')) {
    const lines = raw.trim().split('\n').map((line) => JSON.parse(line));
    const argv = lines.find((line) => line.kind === 'argv');
    const frames = lines.filter((line) => line.kind === 'stdin' || line.kind === 'stdout')
      .map((line) => ({ t: line.t, direction: line.kind, frame: JSON.parse(line.line) }));
    const exit = lines.find((line) => line.kind === 'exit');
    const fixture = {
      argv: argv.argv, envNames: argv.envNames.filter((name) => ENV_NAMES.test(name)), frames,
      ...(exit ? { exit: { code: exit.code, signal: exit.signal, stderrBytes: exit.stderrBytes } } : {}),
    };
    const name = file.replace(/\.cli\.jsonl$/u, '.json');
    writeFileSync(path.join(outDir, 'cli', name), `${sanitize(JSON.stringify(synthesize(fixture), null, 1), identities)}\n`);
    continue;
  }
  if (!file.endsWith('.json')) continue;
  const parsed = JSON.parse(raw);
  for (const event of parsed.events) {
    if (event.kind === 'options') event.envNames = event.envNames.filter((name) => ENV_NAMES.test(name));
  }
  const fixture = { scenario: parsed.scenario, recorded: { sdk: parsed.sdkVersion ?? '0.3.328' }, events: parsed.events };
  writeFileSync(path.join(outDir, 'sdk', file), `${sanitize(JSON.stringify(synthesize(fixture), null, 1), identities)}\n`);
}
process.stdout.write(`sanitized ${readdirSync(rawDir).length} recordings into ${outDir}\n`);
