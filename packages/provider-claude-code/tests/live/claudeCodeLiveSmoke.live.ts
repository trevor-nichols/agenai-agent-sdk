// ------------------------------------------------------------------------------------------------
//                claudeCodeLiveSmoke.live.ts - Paid live turn through the API-key route, under the home guard (E7, D17)
// ------------------------------------------------------------------------------------------------
// AGEN_AI_LIVE_SMOKE=1 with ANTHROPIC_API_KEY opts in; `pnpm test:live` loads the home guard first.
// Claude gets the key as { apiKey } and a throwaway HOME and CLAUDE_CONFIG_DIR. The logged-in route is
// claudeCodeOwnerAccount.live.ts, outside the guard.

import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { cleanLiveSmoke, inheritedWithoutKey, runLiveSmoke, settings, skipped, type LiveCleanup } from './liveSmoke.js';

const skip = skipped('api-key');

test('live Claude Code turn through the api-key route', { skip: skip ?? false, timeout: settings.enabled ? settings.timeoutMs : 1_000 }, async (t) => {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return t.skip('ANTHROPIC_API_KEY is not set.');
  assert.notEqual(process.env.HOME, userInfo().homedir, 'the API-key route runs under the home guard: pnpm test:live');
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-claude-live-')));
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-claude-live-home-')));
  const cleanup: LiveCleanup[] = [() => rm(workspace, { recursive: true, force: true }), () => rm(home, { recursive: true, force: true })];
  t.after(() => cleanLiveSmoke(cleanup));
  const run = await runLiveSmoke({
    route: 'api-key', workspace, cleanup, diagnostic: (message) => t.diagnostic(message),
    options: { credentials: { apiKey: key }, env: { ...inheritedWithoutKey(), HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') } },
  });
  assert.ok(run);
});
