// ------------------------------------------------------------------------------------------------
//                claudeCodeOwnerAccount.live.ts - Paid live turn through the owner's own Claude Code login (E7, D17)
// ------------------------------------------------------------------------------------------------
// AGEN_AI_LIVE_SMOKE=1 with AGEN_AI_LIVE_SMOKE_CREDENTIALS=harness-login (or both) opts in, with the
// owner's approval; never the kit's default. `pnpm test:live:owner` runs it outside the home guard,
// against the owner's own login and home, with no ANTHROPIC_API_KEY in Claude's environment. It removes
// only what the run created there, named by its session ids or its throwaway workspace (claudeHome.ts),
// and fails if anything of the run is left.

import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { claudeHomeBefore, remainingTraces, removeRunTraces, sessionIdsIn } from './claudeHome.js';
import { cleanLiveSmoke, inheritedWithoutKey, runEvents, runLiveSmoke, settings, skipped, type LiveCleanup } from './liveSmoke.js';

const skip = skipped('harness-login');

test('live Claude Code turn through the harness-login route', { skip: skip ?? false, timeout: settings.enabled ? settings.timeoutMs : 1_000 }, async (t) => {
  assert.equal(process.env.HOME, userInfo().homedir, 'the owner\'s-login route runs outside the home guard: pnpm test:live:owner');
  const created = await mkdtemp(join(tmpdir(), 'agen-ai-claude-live-'));
  const workspace = await realpath(created);
  const transcripts = join(homedir(), '.claude', 'projects', workspace.replace(/[^A-Za-z0-9]/gu, '-'));
  const before = await claudeHomeBefore();
  let bindingOf: () => unknown = () => undefined;
  let cleaned = false;
  const cleanOwnerHome = async () => {
    if (cleaned) return;
    cleaned = true;
    await rm(transcripts, { recursive: true, force: true });
    const { removed, foreign } = await removeRunTraces(before, sessionIdsIn(bindingOf(), runEvents), [workspace, created]);
    process.stdout.write(`owner home harness-login: removed ${removed.length} entries the run created; ${foreign} other new entries left alone\n`);
  };
  const cleanup: LiveCleanup[] = [() => rm(workspace, { recursive: true, force: true }), cleanOwnerHome];
  // On every exit: Claude Code has ended before its traces are removed, and the test fails if any is left.
  t.after(async () => {
    await cleanLiveSmoke(cleanup);
    assert.deepEqual(await remainingTraces(sessionIdsIn(bindingOf(), runEvents), [workspace, created]), [], 'nothing of the run is left in ~/.claude');
  });
  const run = await runLiveSmoke({
    route: 'harness-login', workspace, cleanup, diagnostic: (message) => t.diagnostic(message),
    onOpened: (binding) => { bindingOf = binding; },
    options: { credentials: 'harness-login', env: inheritedWithoutKey() },
  });
  if (run === undefined) t.after(() => t.skip('Claude Code is not signed in on this machine.'));
});
