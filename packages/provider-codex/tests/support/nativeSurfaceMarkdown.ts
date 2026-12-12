// ------------------------------------------------------------------------------------------------
//                nativeSurfaceMarkdown.ts - The native surface inventory and its protocol gaps as Markdown for the milestone - Dependencies: nativeSurfaceInventory, nativeSurfaceGapQuestions
// ------------------------------------------------------------------------------------------------

import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { CODEX_PROTOCOL_GAP_QUESTIONS, codexProtocolGapEntry } from './nativeSurfaceGapQuestions.js';
import { CODEX_RECORDED_RELEASES } from './codexReleases.js';
import {
  CODEX_NATIVE_SURFACE_INVENTORY,
  CODEX_NATIVE_SURFACE_STATUSES,
  recordedCodexNativeSurfaces,
  type CodexNativeSurfaceEntry,
  type CodexRecordedSurfaces,
} from './nativeSurfaceInventory.js';
import { CODEX_NATIVE_SURFACE_KINDS, type CodexNativeSurfaceKind } from './nativeSurfaceSchema.js';

const KIND_TITLES: Readonly<Record<CodexNativeSurfaceKind, string>> = {
  client_request: 'Client requests',
  server_request: 'Server requests',
  server_notification: 'Server notifications',
  client_notification: 'Client notifications',
  client_capability: 'Client capabilities',
};

const cell = (text: string) => text.replaceAll('|', '\\|');
const code = (text: string) => `\`${text}\``;

function noteOf(entry: CodexNativeSurfaceEntry): string {
  return entry.gap === undefined ? entry.note : `${entry.note} Gap: ${entry.gap}`;
}

// ------------------------------------------------------------------------------------------------
//                Inventory
// ------------------------------------------------------------------------------------------------

/** A count per kind and status, then one table per kind ordered by status and name. */
export function renderCodexNativeSurfaceMarkdown(inventory: readonly CodexNativeSurfaceEntry[], recorded: CodexRecordedSurfaces): string {
  const experimental = new Set(recorded.experimental.client_request);
  const lines = [
    '### Codex native surface inventory (D29)', '',
    `${recorded.source} Each element is \`supported\` (the named test drives it through the public driver or the scripted Codex), `
      + '`not_applicable` (the Agent SDK has no use for it), or `protocol_gap` (the Agent Protocol or runtime cannot express it, for MS012 '
      + 'Workstream F). '
      + '`tests/nativeSurfaceInventory.test.ts` fails when an element lacks a disposition.', '',
    `| Kind | Elements | ${CODEX_NATIVE_SURFACE_STATUSES.join(' | ')} |`,
    `| --- | ---: | ${CODEX_NATIVE_SURFACE_STATUSES.map(() => '---:').join(' | ')} |`,
  ];
  for (const kind of CODEX_NATIVE_SURFACE_KINDS) {
    const entries = inventory.filter((entry) => entry.kind === kind);
    const counts = CODEX_NATIVE_SURFACE_STATUSES.map((status) => entries.filter((entry) => entry.status === status).length);
    lines.push(`| ${KIND_TITLES[kind]} | ${entries.length} | ${counts.join(' | ')} |`);
  }
  for (const kind of CODEX_NATIVE_SURFACE_KINDS) {
    const order = (entry: CodexNativeSurfaceEntry) => CODEX_NATIVE_SURFACE_STATUSES.indexOf(entry.status);
    const entries = inventory.filter((entry) => entry.kind === kind)
      .toSorted((a, b) => order(a) - order(b) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    lines.push('', `#### ${KIND_TITLES[kind]}`, '', '| Name | Status | Test | Note |', '| --- | --- | --- | --- |');
    for (const entry of entries) {
      // An advertised method outside every schema has no releases to name.
      const releases = recorded.releasesOf(kind, entry.name);
      const only = releases.length > 0 && releases.length < CODEX_RECORDED_RELEASES.length ? ` (${releases.join(', ')} only)` : '';
      const name = code(entry.name) + (kind === 'client_request' && experimental.has(entry.name) ? ' (experimental)' : '') + only;
      lines.push(`| ${cell(name)} | ${entry.status} | ${entry.test === undefined ? '' : code(entry.test)} | ${cell(noteOf(entry))} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

// ------------------------------------------------------------------------------------------------
//                Protocol Gaps
// ------------------------------------------------------------------------------------------------

/** Every protocol gap, partial ones included, under the one question it raises for MS012 Workstream F. */
export function renderCodexProtocolGapQuestions(inventory: readonly CodexNativeSurfaceEntry[]): string {
  const gaps = inventory.filter(codexProtocolGapEntry);
  const lines = [
    '### Agent Protocol questions from the Codex native surface (MS012 Workstream F)', '',
    `Each question names the recorded Codex elements (codex-cli ${CODEX_RECORDED_RELEASES.join(', ')}) the Agent Protocol cannot carry today and the evidence recorded in the provider's `
      + 'native surface inventory (`packages/ai/provider-codex/tests/support/nativeSurface*.ts`).',
  ];
  CODEX_PROTOCOL_GAP_QUESTIONS.forEach(({ question, covers }, index) => {
    const covered = gaps.filter(covers);
    const elements = CODEX_NATIVE_SURFACE_KINDS.flatMap((kind) => {
      const names = covered.filter((entry) => entry.kind === kind).map((entry) => code(entry.name));
      return names.length ? [`${KIND_TITLES[kind].toLowerCase()} ${names.join(', ')}`] : [];
    });
    const evidence = [...new Set(covered.map((entry) => entry.status === 'protocol_gap' ? entry.note : entry.gap!))];
    const marker = `${index + 1}. `;
    const indent = ' '.repeat(marker.length);
    lines.push('', `${marker}${question}`, `${indent}- Elements: ${elements.join('; ')}.`, ...evidence.map((text) => `${indent}- Evidence: ${text}`));
  });
  return `${lines.join('\n')}\n`;
}

// ------------------------------------------------------------------------------------------------
//                Script
// ------------------------------------------------------------------------------------------------

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [inventoryPath, gapsPath] = process.argv.slice(2);
  if (inventoryPath === undefined || gapsPath === undefined) {
    throw new Error('Usage: node --import tsx tests/support/nativeSurfaceMarkdown.ts <inventory.md> <gaps.md>');
  }
  writeFileSync(inventoryPath, renderCodexNativeSurfaceMarkdown(CODEX_NATIVE_SURFACE_INVENTORY, recordedCodexNativeSurfaces()));
  writeFileSync(gapsPath, renderCodexProtocolGapQuestions(CODEX_NATIVE_SURFACE_INVENTORY));
}
