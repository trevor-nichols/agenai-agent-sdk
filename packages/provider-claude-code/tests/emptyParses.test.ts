// ------------------------------------------------------------------------------------------------
//                emptyParses.test.ts - A trace or census parse that reads nothing fails (checklist 6, Codex's review 38 B)
// ------------------------------------------------------------------------------------------------
// Codex's parser read nothing because strace pads the PID column inside a PID namespace and the binary ran through a launch link,
// and its census passed empty. Here the trace's line pattern reads a padded PID column, and the binary sweep, the source reader and
// the SDK surface parse each throw on input they read nothing from. Only successful opens count as file access for a program.

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { readClaudeCodeSource } from './support/claudeBinary.js';
import { sweepClaudeCode } from './support/claudeSweep.js';
import { CLAUDE_CODE_VARIABLE_RULES } from './support/claudeSweepRules.js';
import { CLAUDE_TRACE_SYSCALL, parseClaudeTrace } from './support/claudeTrace.js';
import { sdkSurface } from './support/sdkSurface.js';

const syntheticModule = (body: string) => `\u0000// @bun\n// (c) Anthropic PBC\n${body}`;
const authenticationGroup = 'var a={};define(a,{ANTHROPIC_API_KEY:()=>key,TYPED_ONLY:()=>get});';

const parse = (...lines: string[]) => parseClaudeTrace(['1 execve("<claude>", [], 0x0) = 0', ...lines], (path) => path);

test('the trace reads a call whatever the padding of its PID column', () => {
  for (const line of ['12 openat(AT_FDCWD, "/etc/hosts", O_RDONLY) = 3', '    12 openat(AT_FDCWD, "/etc/hosts", O_RDONLY) = 3',
    '1234  execve("/usr/bin/env", ["env"], 0x0) = 0']) {
    const match = CLAUDE_TRACE_SYSCALL.exec(line);
    assert.ok(match, line);
    assert.match(match[1]!, /^\d+$/u);
  }
  assert.throws(() => parseClaudeTrace([], (path) => path), /read no call/u);
  assert.throws(() => parseClaudeTrace(['1 execve("<claude>", [], 0x0) = -1 EACCES'], (path) => path), /never saw Claude Code start/u);
  const first = '  4 execve("/bin/node", ["node"], 0x0 <unfinished ...>';
  const second = '5 execve("/bin/missing", ["node"], 0x0 <unfinished ...>';
  const success = '  4 <... execve resumed>) = 0';
  const failure = '5 <... execve resumed>) = -1 ENOENT (No such file or directory)';
  const lines = [first, second, '7 execve("/bin/other", [], 0x0) = 0', failure, success,
    '8 execve("/bin/denied", [") = 0"], 0x0) = -1 EACCES (Permission denied)'];
  const trace = parse(...lines, '4 open("a", O_RDONLY) = 3', '5 open("b", O_RDONLY) = 4',
    '7 open("c", O_RDONLY) = 5', '8 open("d", O_RDONLY) = 6');
  assert.deepEqual(trace.programs, { '/bin/node': ['a'], '<claude>': ['b', 'd'], '/bin/other': ['c'] });
  assert.throws(() => parse(first, failure), /unmatched resumed execve/u);
  assert.throws(() => parse(first, first, success), /overlapping execve/u);
  assert.throws(() => parse(first), /incomplete execve/u);
});

test('the trace distinguishes successful file opens from attempts across interleaved threads', () => {
  const first = '   4 openat(AT_FDCWD, "credentials", O_RDONLY <unfinished ...>';
  const second = '5 open("denied", O_RDONLY <unfinished ...>';
  const trace = parse(first, second,
    '6 open("key", O_RDONLY) = 0',
    '7 openat(4, "missing", O_RDONLY) = -1 ENOENT (No such file or directory)',
    '5 <... open resumed>) = -1 EACCES (Permission denied)',
    '4 <... openat resumed>) = 37',
    '5 open("retry", O_RDONLY) = -1 EACCES (Permission denied)',
    '5 open("retry", O_RDONLY) = 6',
    '8 openat(AT_FDCWD, "unfinished", O_RDONLY <unfinished ...>');
  assert.deepEqual(trace.paths, {
    '<claude>': ['exec'], credentials: ['open'], denied: ['open-attempt'], key: ['open'], missing: ['open-attempt'],
    retry: ['open', 'open-attempt'], unfinished: ['open-attempt'],
  });
  assert.deepEqual(trace.programs, { '<claude>': ['credentials', 'key', 'retry'] });
  assert.throws(() => parse(first, '4 <... open resumed>) = 3'), /unmatched resumed open/u);
  assert.throws(() => parse(first, '9 <... openat resumed>) = 3'), /unmatched resumed openat/u);
  assert.throws(() => parse(first, first), /overlapping openat/u);
});

test('a binary sweep, a source read and an SDK surface parse that read nothing fail rather than passing empty', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agen-ai-claude-empty-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const empty = join(directory, 'claude');
  await writeFile(empty, 'not a Claude Code binary');
  assert.throws(() => readClaudeCodeSource(empty), /no Claude Code module/u);
  assert.throws(() => sweepClaudeCode(empty, 'anchor'), /no Claude Code module/u);
  assert.throws(() => sdkSurface('', ''), /the SDK surface parse read no message/u);
});

test('a partial environment sweep fails even when other modules still provide variables and paths', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agen-ai-claude-sweep-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = join(directory, 'claude');
  const ordinary = syntheticModule('read(process.env.VISIBLE, ".config");');
  const anchor = 'syntheticGetters';
  const getters = syntheticModule(`const syntheticGetters = true;${authenticationGroup}`);
  await writeFile(executable, ordinary + getters);
  const { variables, paths, authentication } = sweepClaudeCode(executable, anchor);
  assert.deepEqual([...authentication].sort(), ['ANTHROPIC_API_KEY', 'TYPED_ONLY']);
  assert.deepEqual([...variables].sort(), ['ANTHROPIC_API_KEY', 'TYPED_ONLY', 'VISIBLE']);
  assert.deepEqual([...paths], ['.config']);
  assert.throws(() => sweepClaudeCode(executable, 'absent'), /0 typed environment modules/u);
  assert.throws(() => sweepClaudeCode(executable, ''), /missing typed environment anchor/u);
  await writeFile(executable, ordinary + getters + syntheticModule('const syntheticGetters = {SECOND:()=>get};'));
  assert.throws(() => sweepClaudeCode(executable, anchor), /2 typed environment modules/u);
  await writeFile(executable, ordinary + syntheticModule('const syntheticGetters = {};'));
  assert.throws(() => sweepClaudeCode(executable, anchor), /no typed environment getters/u);
});

const otherGroup = 'var b={};define(b,{ANTHROPIC_API_KEY:()=>key,NEW_VENDOR_VALUE:()=>value});';
for (const [scenario, inside, outside, expected] of [
  ['missing authentication group', '', '', /0 authentication groups/u],
  ['two authentication groups in one module', authenticationGroup + otherGroup, '', /2 authentication groups/u],
  ['authentication group only in an unrelated module', '', otherGroup, /outside the typed environment module/u],
  ['authentication groups in separate modules', authenticationGroup, otherGroup, /2 authentication groups/u],
  ['duplicate name in the authentication group', otherGroup.replace('NEW_VENDOR_VALUE', 'ANTHROPIC_API_KEY'), '', /duplicate name/u],
  ['unreadable member of the authentication group', otherGroup.replace('()=>value', 'null'), '', /invalid authentication getter/u],
] as const) {
  test(`the sweep rejects a partial typed environment with ${scenario}`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'agen-ai-claude-auth-group-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const executable = join(directory, 'claude');
    // A name from a missed group would otherwise pass as ordinary configuration.
    assert.ok(CLAUDE_CODE_VARIABLE_RULES.some((rule) => rule.id === 'plain' && rule.test('NEW_VENDOR_VALUE')));
    const typed = syntheticModule(`var g={};define(g,{TYPED_SETTING:()=>get});${inside}`);
    const ordinary = syntheticModule(`read(process.env.ANTHROPIC_API_KEY, ".config");${outside}`);
    await writeFile(executable, typed + ordinary);
    assert.throws(() => sweepClaudeCode(executable, 'TYPED_SETTING:()=>'), expected);
  });
}
