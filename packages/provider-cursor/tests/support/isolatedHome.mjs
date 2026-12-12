// @ts-check
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { assertFixtureEnvironment, fixtureScratchRoot, fixtureEnvironment,
  installFixtureEnvironment, protectFixtureHome } from './fixtureEnvironment.mjs';
import './fixtureNetwork.mjs';
import { mapRecordedWorkspace } from './fixtureWorkspace.mjs';

const scratch = mkdtempSync(join(fixtureScratchRoot, 'cursor-fixture-'));
process.once('exit', () => rmSync(scratch, { recursive: true, force: true }));

if (!process.env.AGEN_AI_CURSOR_FIXTURE_HOME || (process.env.AGEN_AI_CHECK_CURSOR_FIXTURE_ENV !== '1'
  && process.env.AGEN_AI_CURSOR_FIXTURE_PID !== String(process.pid))) {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('CURSOR_')) delete process.env[name];
  }
  installFixtureEnvironment(fixtureEnvironment(join(scratch, 'home'), scratch));
  process.env.AGEN_AI_CURSOR_FIXTURE_PID = String(process.pid);
}
assertFixtureEnvironment();
protectFixtureHome();
// The host's git reads its system config and walks every directory above the workspace
// looking for a repository. A replay fixes both: no system config, and no walk past the
// fixture's scratch root.
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CEILING_DIRECTORIES = fixtureScratchRoot;
mapRecordedWorkspace(join(scratch, 'recorded-workspace'));

/** @param {NodeJS.ProcessEnv} inherited @param {string} [home] @param {string} [temporary] */
export function childFixtureEnvironment(inherited = {}, home = /** @type {string} */ (process.env.HOME),
  temporary = mkdtempSync(join(scratch, 'node-'))) {
  return fixtureEnvironment(home, temporary, { ...inherited, AGEN_AI_CHECK_CURSOR_FIXTURE_ENV: '1' });
}
