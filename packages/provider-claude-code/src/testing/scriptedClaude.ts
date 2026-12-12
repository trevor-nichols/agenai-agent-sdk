// ------------------------------------------------------------------------------------------------
//                scriptedClaude.ts - A scripted `claude` CLI for probe and authentication tests
// ------------------------------------------------------------------------------------------------
// Canned texts follow fixtures/claude-code-2.1.328/cli/probes.json. The executable starts with
// `#!/usr/bin/env node`, so the environment it runs under needs `node` on its PATH.

import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export type ScriptedClaudeAccount = 'loggedOut' | 'apiKey' | 'subscription';
export type ScriptedClaudeStatusFailure = 'malformed' | 'invalidUtf8' | 'oversized' | 'hang' | 'crash';
export type ScriptedClaudeOutcome = 'succeed' | 'fail' | 'hang';

/**
 * What the scripted CLI answers, read from the config home's state file on every invocation:
 * - `auth status --json` reports `account` (the recorded loggedOut, apiKey or subscription document, exit 1
 *   when signed out) with `statusFields` merged over it, unless `statusFailure` selects two JSON documents
 *   (`malformed`), invalid UTF-8, more than 128 KiB, a hang, or a SIGKILL crash after a stderr line.
 * - `auth login` (`login`, default succeed) stands in for the user finishing Claude's login in their own
 *   terminal: it stores a subscription with a new `loginExpiresAt`.
 * - `auth logout` (`logout`, default succeed) stores loggedOut; `fail` exits 1 after a stderr line.
 * A hang starts a grandchild in the same process group and appends its pid to the descendants file.
 */
export interface ScriptedClaudeState {
  readonly account?: ScriptedClaudeAccount;
  readonly statusFailure?: ScriptedClaudeStatusFailure | null;
  readonly loginExpiresAt?: string | null;
  readonly statusFields?: Readonly<Record<string, unknown>>;
  readonly login?: ScriptedClaudeOutcome;
  readonly logout?: ScriptedClaudeOutcome;
}

export interface ScriptedClaudeScript extends ScriptedClaudeState {
  /**
   * The Claude config home this state belongs to: CLAUDE_CONFIG_DIR when the invocation sets it, otherwise
   * `$HOME/.claude`. An invocation that resolves another home sees that home's own (initially signed-out) state.
   */
  readonly home: string;
  readonly version?: string;
  readonly help?: string;
  readonly loginHelp?: string;
}

export interface ScriptedClaude {
  /** The executable, named `claude`. */
  readonly path: string;
  /** One JSON line per invocation; see `ScriptedClaudeInvocation`. */
  readonly log: string;
  /** The script home's state file; change it with `updateScriptedClaude`. */
  readonly state: string;
  /** Pids of grandchildren that hanging commands started, one per line. */
  readonly descendants: string;
}

export interface ScriptedClaudeInvocation {
  readonly argv: readonly string[];
  readonly pid: number;
  /** Environment variable names only, sorted; values are never recorded. */
  readonly env: readonly string[];
  /** Whether the invocation resolved the script's own config home. */
  readonly scriptedHome: boolean;
}

export const SCRIPTED_CLAUDE_STATE_FILE = 'scripted-claude-state.json';

const HELP = `Usage: claude [options] [command] [prompt]

A synthetic stand-in for the Claude Code CLI help, for offline tests.

Arguments:
  prompt                                Text for the session

Options:
  -h, --help                            Print this help
  --permission-mode <mode>              Permission mode to use for the session
                                        (choices: "acceptEdits", "auto",
                                        "bypassPermissions", "manual",
                                        "dontAsk", "plan")
  -v, --version                         Print the version

Commands:
  auth                                  Sign-in commands
`;

const AUTH_HELP = {
  auth: 'Usage: claude auth [options] [command]\n\nSign-in commands of the synthetic CLI\n\nOptions:\n  -h, --help        Print this help\n\nCommands:\n  help [command]    Print help for a command\n  login [options]   Sign in\n  logout            Sign out\n  status [options]  Print the sign-in state\n',
  login: 'Usage: claude auth login [options]\n\nSign in with the synthetic CLI\n\nOptions:\n  --claudeai       Use Claude subscription (default)\n  --console        Use Anthropic Console (API usage billing) instead of Claude\n                   subscription\n  -h, --help       Print this help\n  --sso            Log in with SSO\n',
  status: 'Usage: claude auth status [options]\n\nPrint the synthetic sign-in state\n\nOptions:\n  -h, --help  Print this help\n  --json      Print JSON (default)\n  --text      Print text\n',
  logout: 'Usage: claude auth logout [options]\n\nSign out of the synthetic CLI\n\nOptions:\n  -h, --help  Print this help\n',
};

const PROGRAM = String.raw`
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const home = path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME || '/', '.claude'));
const statePath = path.join(home, SCRIPT.stateFile);
fs.appendFileSync(SCRIPT.log, JSON.stringify({ argv: args, pid: process.pid, env: Object.keys(process.env).sort(), scriptedHome: home === SCRIPT.home }) + '\n');
const readState = () => { try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return {}; } };
function writeState(change) {
  fs.mkdirSync(home, { recursive: true });
  const temporary = statePath + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify({ ...readState(), ...change }));
  fs.renameSync(temporary, statePath);
}
function hang() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.appendFileSync(SCRIPT.descendants, child.pid + '\n');
  setInterval(() => {}, 1000);
}
function fail(text) { process.stderr.write(text); process.exitCode = 1; }
function status() {
  const state = readState();
  switch (state.statusFailure) {
    case 'hang': return hang();
    case 'crash': fs.writeSync(2, 'scripted claude crashed\n'); return process.kill(process.pid, 'SIGKILL');
    case 'malformed': return process.stdout.write('{"loggedIn":true}\n{"loggedIn":false}\n');
    case 'invalidUtf8': return process.stdout.write(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]));
    case 'oversized': return process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', padding: 'x'.repeat(200 * 1024) }));
  }
  const account = state.account || 'loggedOut';
  const document = {
    loggedIn: account !== 'loggedOut',
    authMethod: { loggedOut: 'none', apiKey: 'api_key', subscription: 'claude.ai' }[account],
    apiProvider: 'firstParty', analyticsDisabled: false,
    projectsDirectory: path.join(home, 'projects'), configDirectory: home,
    loginExpiresAt: account === 'subscription' ? (state.loginExpiresAt || '2026-12-02T06:52:01.732Z') : null,
    consoleProfileSignInOffered: true,
  };
  if (account === 'apiKey') document.apiKeySource = 'ANTHROPIC_API_KEY';
  if (account === 'subscription') Object.assign(document, {
    email: 'user@example.com', orgId: '00000000-0000-4000-8000-0000000000aa', orgName: 'Example Org',
    subscriptionType: 'pro', storedClaudeAiLogin: true, planTier: 'pro',
  });
  Object.assign(document, state.statusFields || {});
  process.stdout.write(JSON.stringify(document, null, 2) + '\n');
  process.exitCode = document.loggedIn === true ? 0 : 1;
}
function login() {
  const state = readState();
  if (state.login === 'hang') return hang();
  if (state.login === 'fail') return fail("Couldn't log in: scripted failure\n");
  const previous = state.loginExpiresAt ? Date.parse(state.loginExpiresAt) : 0;
  writeState({ account: 'subscription', loginExpiresAt: new Date(Math.max(Date.now() + 14 * 86400000, previous + 1)).toISOString() });
  process.stdout.write('Login successful.\n');
}
function logout() {
  const state = readState();
  if (state.logout === 'hang') return hang();
  if (state.logout === 'fail') return fail("Couldn't log out: scripted failure\n");
  writeState({ account: 'loggedOut', loginExpiresAt: null });
  process.stdout.write('Successfully logged out from your Anthropic account.\n');
}
const [first, second, third] = args;
if (first === '--version' || first === '-v') process.stdout.write(SCRIPT.version + ' (Claude Code)\n');
else if (first === '--help' || first === '-h') process.stdout.write(SCRIPT.help);
else if (first === 'auth' && second === 'help') process.stdout.write(SCRIPT.authHelp[third || 'auth'] || SCRIPT.authHelp.auth);
else if (first === 'auth' && second === 'status' && (third === undefined || third === '--json')) status();
else if (first === 'auth' && second === 'login') login();
else if (first === 'auth' && second === 'logout' && third === undefined) logout();
else fail('error: unknown command ' + JSON.stringify(args) + '\n');
`;

async function writeJsonAtomically(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(value));
  await rename(temporary, file);
}

/** Writes a new scripted `claude` into `directory` and seeds the state of `script.home`. */
export async function writeScriptedClaude(directory: string, script: ScriptedClaudeScript): Promise<ScriptedClaude> {
  const { home: configuredHome, version = '2.1.328', help = HELP, loginHelp = AUTH_HELP.login, ...initial } = script;
  const home = resolve(configuredHome);
  const path = join(directory, 'claude');
  const log = join(directory, 'claude-invocations.jsonl');
  const descendants = join(directory, 'claude-descendants.txt');
  const state = join(home, SCRIPTED_CLAUDE_STATE_FILE);
  await mkdir(directory, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(log, '');
  await writeFile(descendants, '');
  await writeJsonAtomically(state, { account: 'loggedOut', ...initial });
  const config = { home, log, descendants, stateFile: SCRIPTED_CLAUDE_STATE_FILE, version, help, authHelp: { ...AUTH_HELP, login: loginHelp } };
  await writeFile(path, `#!/usr/bin/env node\n'use strict';\nconst SCRIPT = ${JSON.stringify(config)};\n${PROGRAM}`);
  await chmod(path, 0o755);
  return Object.freeze({ path, log, state, descendants });
}

/** Merges `change` into a state file, as a user's own terminal or another process would change it. */
export async function updateScriptedClaude(state: string, change: ScriptedClaudeState): Promise<void> {
  const current: unknown = JSON.parse(await readFile(state, 'utf8').catch(() => '{}'));
  await writeJsonAtomically(state, { ...(current as object), ...change });
}

export async function readScriptedClaudeLog(log: string): Promise<readonly ScriptedClaudeInvocation[]> {
  const text = await readFile(log, 'utf8');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as ScriptedClaudeInvocation);
}

export async function readScriptedClaudeDescendants(descendants: string): Promise<readonly number[]> {
  const text = await readFile(descendants, 'utf8');
  return text.split('\n').filter(Boolean).map(Number);
}
