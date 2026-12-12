// ------------------------------------------------------------------------------------------------
//                installedCodexTraceParse.test.ts - The trace parsers read a confined launch's strace: padded PIDs, the launch's PATH link, unfinished calls - Dependencies: installedCodexTrace, traceConnects
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import * as generate from './support/ambientTraceGenerate.js';
import * as installed from './support/installedCodexTrace.js';
import { traceConnects } from './support/traceConnects.js';

const BINARY = '/opt/codex/vendor/x86_64-unknown-linux-musl/bin/codex';
const LINK = '/tmp/.codex-launch-bin/codex';
const BASE = '/tmp/codex-trace-fixture';

/** As `strace -f -y -o` writes inside the launch's PID namespace: small PIDs, padded, and Codex run as its PATH link. */
const TRACE = [
  `1     execve("${LINK}", ["codex", "app-server"], 0x7ffd2a4c /* 9 vars */) = 0`,
  `1     openat(AT_FDCWD</work>, "${BASE}/home/.codex/config.toml", O_RDONLY|O_CLOEXEC) = 3<${BASE}/home/.codex/config.toml>`,
  `1     clone3({flags=CLONE_VM|CLONE_FS|CLONE_FILES|CLONE_SIGHAND|CLONE_THREAD, child_tid=0x7f01, parent_tid=0x7f01, exit_signal=0, stack=0x7f00, stack_size=0x200000, tls=0x7f02} => {parent_tid=[12]}, 88) = 12`,
  `12    connect(5<socket:[100]>, {sa_family=AF_INET, sin_port=htons(9), sin_addr=inet_addr("127.0.0.1")}, 16) = -1 ECONNREFUSED (Connection refused)`,
  `12    sendto(6<socket:[101]>, "x", 1, MSG_NOSIGNAL, NULL, 0 <unfinished ...>`,
  `1     <... clone3 resumed> => {parent_tid=[12]}, 88) = 12`,
  `12    <... sendto resumed>) = 1`,
].join('\n');

test("a confined launch's trace is read: its padded PIDs and a send another thread interrupted", () => {
  const parsed = installed.parseCodexTrace(TRACE, new Set([BINARY, LINK]));
  assert.deepEqual(parsed, { files: [`${BASE}/home/.codex/config.toml`], programs: [LINK] });
  assert.deepEqual(traceConnects(TRACE, [BASE]).map((entry) => [entry.call, entry.class]), [['connect', 'loopback'], ['sendto', 'connected']]);
});

test('a trace the parsers read no file or program of Codex from fails, and a read one passes', () => {
  const scenario = { name: 'startup' };
  assert.throws(() => generate.requireTraceRead(scenario, installed.parseCodexTrace('codex: no such trace line\n', new Set([BINARY, LINK]))),
    /The trace of "startup" parsed no file or program of Codex/u);
  assert.throws(() => generate.requireTraceRead(scenario, { files: [`${BASE}/home/.codex/config.toml`], programs: [] }), /parsed no file or program/u);
  generate.requireTraceRead(scenario, installed.parseCodexTrace(TRACE, new Set([BINARY, LINK])));
});

test("Codex run as the launch's PATH link is Codex, so what it touches is read", () => {
  assert.ok(installed.codexTracePrograms(BINARY).has(LINK));
  assert.deepEqual(installed.parseCodexTrace(TRACE, installed.codexTracePrograms(BINARY)).files, [`${BASE}/home/.codex/config.toml`]);
});
