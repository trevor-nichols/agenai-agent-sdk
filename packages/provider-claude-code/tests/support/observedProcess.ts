// ------------------------------------------------------------------------------------------------
//                observedProcess.ts - One process's configuration inputs as the driver builds them, every pass and classification traced
// ------------------------------------------------------------------------------------------------
// A process's record and inputs over a real guard, with the instance's parsed documents (parsedJson.ts) the driver gives every
// read, and the managed directory inside the test's root so the reads stay there. Each pass the record starts, each classification
// (one replay per reply set) and each learn that adds a test value is noted in the observed trace (observedReads.ts) as it happens;
// `passes` are the record's runs, which a test joins instead of waiting for quiet.

import { join } from 'node:path';

import type { ClaudeCodeConfigurationReport } from '../../src/node/configurationReport.js';
import { claudeCodeReportedCredentials, type ClaudeCodeConfigurationContext } from '../../src/node/configuredCredentials.js';
import { createClaudeCodeCredentialGuard } from '../../src/node/credentials.js';
import { claudeCodeLearnedText, type ClaudeCodeLearnedValue } from '../../src/node/credentialVariables.js';
import { claudeCodeFileRecord, type ClaudeCodeFileRecord } from '../../src/node/fileAccess.js';
import { ClaudeCodeParsedJson } from '../../src/node/parsedJson.js';
import { createClaudeCodeProcessInputs } from '../../src/node/processInputs.js';
import { PLACEHOLDER } from './ambientTurns.js';
import type { observeReads } from './observedReads.js';

type Observed = Awaited<ReturnType<typeof observeReads>>;

/** The place a test's reads run in under `root`: its home and Claude's directory there, `work` the session's folder. */
export const observedPlace = (root: string) => ({
  env: { HOME: root, CLAUDE_CONFIG_DIR: join(root, '.claude'), CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(root, 'managed') },
  cwd: join(root, 'work'), parsed: new ClaudeCodeParsedJson(),
});

export function observedProcess(observe: Observed, root: string, extra: Partial<ClaudeCodeConfigurationContext> = {}) {
  const guard = createClaudeCodeCredentialGuard([], { always: true })!;
  const learned = new Set<string>();
  const learn = (values: readonly ClaudeCodeLearnedValue[]) => {
    guard.learn(values);
    const added = values.map(claudeCodeLearnedText).filter((text) => text.startsWith('test-value-') && !learned.has(text));
    for (const text of added) learned.add(text);
    if (added.length > 0) observe.note(`learn ${[...new Set(added)].sort().join(' ')}`);
  };
  const record = claudeCodeFileRecord();
  const passes: Promise<unknown>[] = [];
  const noted: ClaudeCodeFileRecord = {
    ...record,
    record: (read) => {
      observe.note(`pass ${passes.length + 1}`);
      const pass = record.record(read);
      passes.push(pass);
      return pass;
    },
    replay: (read) => {
      observe.note('classify');
      return record.replay(read);
    },
  };
  const context = { ...observedPlace(root), ...extra };
  const inputs = createClaudeCodeProcessInputs(context, learn, noted);
  /** One file pass as the read before Claude starts makes it, joined. */
  const readFiles = (report: ClaudeCodeConfigurationReport = {}) =>
    noted.record(() => claudeCodeReportedCredentials(report, { ...context, beforeStart: true })).then((values) => { learn(values); return values; });
  return { guard, learned, learn, inputs, passes: passes as readonly Promise<unknown>[], readFiles };
}

/** For one read on its own: whether each of `expected` is a text it learned, exactly, and whether a guard that learned only it masks it. */
export function judged(values: readonly ClaudeCodeLearnedValue[], expected: readonly string[]): readonly string[] {
  const texts = new Set(values.map(claudeCodeLearnedText));
  const guard = createClaudeCodeCredentialGuard([], { always: true })!;
  guard.learn(values);
  return expected.map((text) => `${text}: ${texts.has(text) ? 'learned' : 'not learned'}, ${guard.redact(`said ${text} and westward`)
    === `said ${PLACEHOLDER} and westward` ? 'masked' : 'shown'}`);
}

/** What `judged` gives when a read learned and masks every one of `expected`. */
export const learnedAll = (expected: readonly string[]) => expected.map((text) => `${text}: learned, masked`);

/** A report read's two replies, each given when the test says. */
export function replies(servers: unknown = []) {
  let status!: (value: unknown) => void;
  let settings!: (value: unknown) => void;
  const statusAsked = new Promise<unknown>((resolve) => { status = resolve; });
  const settingsAsked = new Promise<unknown>((resolve) => { settings = resolve; });
  const query = { mcpServerStatus: () => statusAsked, getSettings: () => settingsAsked };
  return {
    query,
    status: () => { status(servers); },
    settings: () => { settings({ effective: {}, sources: [] }); },
  };
}
