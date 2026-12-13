// ------------------------------------------------------------------------------------------------
//                fittedText.test.ts - Every published text came from the fitter (checklist 6)
// ------------------------------------------------------------------------------------------------
// Fitted text is a type (fit.ts), carried to the public boundary, so a published string cannot be judged
// after the fact by its content. The boundary itself knows: any string it meets in a text-bearing field
// is raw, and it reports the field (`claude_code_text_unfitted`, by name only). This replays every
// recording and reads the instance's own surfaces (readiness, sign-in state and flows, catalogs, quota,
// environment), asserts text was published, and asserts the boundary never met raw text.

import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { parseAgentEnvironmentId } from '@agen-ai/agent-protocol';
import { listClaudeCodeFixtures, loadClaudeCodeFixture, writeScriptedClaude, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { CLAUDE_CODE_REPORT_VALUES } from '../src/node/credentialData.js';
import { CLAUDE_CODE_TEXT_FIELDS, claudeCodePublication, createClaudeCodeCredentialGuard, withClaudeCodeCredentials } from '../src/node/credentials.js';
import { claudeCodeDeclaredSecret } from '../src/node/credentialVariables.js';
import { createAuthenticationFixture, readOutput, startLogin } from './support/authenticationFixture.js';
import { pool } from './support/credentialRuns.js';
import { protocolTextFields } from './support/protocolText.js';
import { openTestInstance, openTestSession, sessionConfiguration, temporaryDirectory } from './support/harness.js';
import { producible, replayProgram } from './support/program.js';
import { REPLAY_SUITE_MS, replayFixture, timerFailures } from './support/replay.js';

const KEY = 'sk-ant-api03-FAKE-fitted-text-key-0000';
const UNFITTED = 'claude_code_text_unfitted';

/** Fields the boundary reported as raw text. */
export const unfitted = (diagnostics: readonly unknown[]) => diagnostics
  .flatMap((diagnostic) => ((diagnostic as { reasonCode?: string }).reasonCode === UNFITTED ? [(diagnostic as { fieldPath?: string }).fieldPath ?? '?'] : []));

/** The protocol's text-bearing fields, from its own schemas, and those the boundary checks. */
const PROTOCOL_TEXT = protocolTextFields();
/** Schema text fields this provider fills only with protocol values, never native text. */
const PROTOCOL_VALUES = new Map([['currentValue', 'a configuration option id: Claude\'s own value, verbatim'],
  ['reason', 'a structured-output reason code'], ['value', 'a digest, or a form option\'s machine value, echoed to Claude verbatim'],
  ['version', 'the harness and SDK versions the provider detects'],
  ...[...CLAUDE_CODE_REPORT_VALUES].map((key) => [key, 'a reason, status or kind code'] as const)]);

/** How many text-bearing fields hold text, outside stream deltas; `unchecked` collects schema text fields the boundary never checks. */
function textFields(value: unknown, field?: string, unchecked?: Set<string>): number {
  if (typeof value === 'string') {
    if (field === undefined || value === '') return 0;
    if (PROTOCOL_TEXT.has(field) && !CLAUDE_CODE_TEXT_FIELDS.has(field) && !PROTOCOL_VALUES.has(field)) unchecked?.add(field);
    return CLAUDE_CODE_TEXT_FIELDS.has(field) || PROTOCOL_TEXT.has(field) ? 1 : 0;
  }
  if (Array.isArray(value)) return value.reduce<number>((sum, entry) => sum + textFields(entry, field, unchecked), 0);
  if (value === null || typeof value !== 'object' || (value as { type?: unknown }).type === 'content.delta') return 0;
  return Object.entries(value).reduce((sum, [key, entry]) => sum + textFields(entry, key, unchecked), 0);
}

test('every text-bearing field of every recording\'s public outputs came from the fitter', { timeout: REPLAY_SUITE_MS }, async () => {
  const names = listClaudeCodeFixtures();
  const found = new Set<string>();
  const unchecked = new Set<string>();
  let published = 0;
  await pool(names, 6, async (name) => {
    const fixture = producible(loadClaudeCodeFixture(name));
    const result = await replayFixture(structuredClone(fixture), { credentials: { apiKey: KEY } }, { program: replayProgram(fixture), raw: true });
    for (const timer of timerFailures(name, { replay: result })) found.add(timer);
    for (const field of unfitted(result.diagnostics)) found.add(`${name} ${field}`);
    published += textFields([result.outputs, result.requests, result.returned], undefined, unchecked);
  });
  assert.ok(published > 500, `${published} text fields published`);
  assert.deepEqual([...found].sort(), []);
  assert.deepEqual([...unchecked].sort(), [], 'every field the protocol\'s schema makes text-bearing is one the boundary checks');
});

const config = loadClaudeCodeFixture('config');
const recorded = (action: string) => config.events.find((event) => event.kind === 'client_result' && event.action === action)!;
const usage: ClaudeCodeSdkFixture = { scenario: 'usage', events: [{ kind: 'client_result', action: 'usage', result: {
  session: { total_cost_usd: 0, total_api_duration_ms: 0, total_duration_ms: 1, total_lines_added: 0, total_lines_removed: 0, model_usage: {} },
  subscription_type: 'max', rate_limits_available: true, behaviors: null,
  rate_limits: { five_hour: { utilization: 42, resets_at: '2026-11-20T18:00:00.000Z' }, seven_day: null, seven_day_opus: null, seven_day_sonnet: null,
    model_scoped: [{ display_name: 'Fable', utilization: 7, resets_at: '2026-11-25T09:00:00.000Z' }], extra_usage: null },
} }] };
const reads: ClaudeCodeSdkFixture = { scenario: 'environment-reads', events: [recorded('supportedCommands'), recorded('supportedAgents'), recorded('mcpServerStatus')] };

test('readiness, sign-in state and flows, catalogs, quota, environment and diagnostics: every text-bearing field came from the fitter', { timeout: 120_000 }, async (t) => {
  const published: unknown[] = [];
  const diagnostics: unknown[] = [];
  const directory = await temporaryDirectory(t);
  const claude = await writeScriptedClaude(join(directory, 'bin'), { home: join(directory, '.claude'), account: 'subscription' });
  const signedIn = { pathToClaudeCodeExecutable: claude.path, env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude') } };
  const { instance, directory: workspace } = await openTestInstance(t, ['config', usage, reads, 'structured-output'],
    { ...signedIn, extraSecretValues: [KEY], onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) });
  published.push(await instance.checkReadiness(), await instance.authenticationState?.read(), await instance.configuration?.listConfiguration());
  if (instance.accountQuota.kind === 'query_and_observe') published.push(await instance.accountQuota.query({ signal: new AbortController().signal }));
  if (instance.environment.kind === 'read') published.push(await instance.environment.readEnvironment({ signal: new AbortController().signal,
    environmentId: parseAgentEnvironmentId('claude-environment:fitted'), workingDirectory: workspace, configuration: sessionConfiguration }));
  const { session } = await openTestSession(instance, workspace);
  if (session.configuration.kind === 'selectable') published.push(await session.configuration.listConfiguration());
  if (session.operations.kind === 'supported') published.push(await session.operations.listOperations());
  await session.close({ reason: 'shutdown' });
  // Claude Code's own terminal login, a flow it refuses, its status and its sign-out, through the same boundary as the instance's ports.
  const reported: string[] = [];
  const guard = createClaudeCodeCredentialGuard([claudeCodeDeclaredSecret(KEY)], { onUnfitted: (field) => reported.push(field) })!;
  const fixture = await createAuthenticationFixture(t, { input: { guard } });
  // Whole outputs, as the boundary sees them.
  const flows: unknown[] = [await fixture.readStatus()];
  const login = startLogin(fixture, 'fitted-login');
  flows.push(await readOutput(login));
  await fixture.runInUserTerminal(fixture.claude.path, ['auth', 'login', '--claudeai']);
  flows.push(await readOutput(login));
  flows.push(await readOutput(fixture.authentication.start({ attemptId: 'fitted-browser', flow: 'browser' } as never)[Symbol.asyncIterator]()));
  if (fixture.authentication.signOut) flows.push(await fixture.authentication.signOut());
  published.push(withClaudeCodeCredentials(guard, () => claudeCodePublication<unknown>(flows)));
  assert.ok(published.filter((entry) => entry !== undefined).length >= 7, `${published.length} surfaces read`);
  assert.ok(textFields(published) >= 20, `${textFields(published)} text fields published`);
  assert.deepEqual([...unfitted(diagnostics), ...reported, ...unfitted(fixture.diagnostics)].sort(), []);
});
