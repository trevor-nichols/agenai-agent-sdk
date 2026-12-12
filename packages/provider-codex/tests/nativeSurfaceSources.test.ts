// ------------------------------------------------------------------------------------------------
//                nativeSurfaceSources.test.ts - Every name of Codex's surface, from every source, has one disposition, and none can go missing - Dependencies: nativeSurfaceNames
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { CODEX_RECORDED_RELEASES, codexInstalledRecord } from './support/codexReleases.js';
import { installedCodexVersion } from './support/installedCodex.js';
import { CODEX_NATIVE_SURFACE_INVENTORY, recordedCodexNativeSurface, recordedCodexNativeSurfaces } from './support/nativeSurfaceInventory.js';
import {
  advertisedByInstalledCodex,
  codexAdvertisedRequests,
  codexInventoryProblems,
  codexSurfaceNames,
  providerSourceNames,
  recordedCodexAdvertisement,
  recordedCodexAdvertisements,
  recordedTrafficNames,
} from './support/nativeSurfaceNames.js';

const ADVERTISED = recordedCodexAdvertisements();
const NAMES = codexSurfaceNames(recordedCodexNativeSurfaces(), ADVERTISED);
const OPT_IN = process.env.AGEN_AI_CODEX_SCHEMA === '1';

test('every schema, advertised, recorded and provider-source name has exactly one disposition, and every disposition is named', () => {
  assert.deepEqual(codexInventoryProblems(CODEX_NATIVE_SURFACE_INVENTORY, NAMES), []);
});

test('deleting any single disposition fails the inventory check, naming what it disposed of', (t) => {
  assert.equal(CODEX_NATIVE_SURFACE_INVENTORY.length, 298);
  const unnoticed = CODEX_NATIVE_SURFACE_INVENTORY.flatMap((entry, index) => {
    const problems = codexInventoryProblems(CODEX_NATIVE_SURFACE_INVENTORY.toSpliced(index, 1), NAMES);
    return problems.some((problem) => problem.includes(` ${entry.kind} ${entry.name}: 0 dispositions`)) ? [] : [`${entry.kind} ${entry.name}`];
  });
  t.diagnostic(`${CODEX_NATIVE_SURFACE_INVENTORY.length} deletions, each one failing the check`);
  assert.deepEqual(unnoticed, []);
});

test('each source contributes the names it should: the handshake, the legacy requests, the recorded traffic and what the provider sends', () => {
  const named = (source: string, kind: string, name: string) => NAMES.some((entry) => entry.source === source && entry.kind === kind && entry.name === name);
  assert.ok(named('schema', 'client_request', 'initialize') && named('schema', 'client_notification', 'initialized'));
  for (const release of CODEX_RECORDED_RELEASES) {
    const { surface } = recordedCodexNativeSurface(release);
    assert.deepEqual(recordedCodexAdvertisement(release).client_request.filter((name) => !surface.client_request.includes(name)),
      ['getAuthStatus', 'getConversationSummary', 'gitDiffToRemote'], release);
  }
  // The recorded sessions and the schema-shaped fixtures each add names of their own.
  assert.ok(recordedTrafficNames().length >= 29 && named('recorded', 'server_request', 'item/commandExecution/requestApproval')
    && named('recorded', 'server_request', 'item/fileChange/requestApproval') && named('recorded', 'server_notification', 'thread/goal/updated'));
  const provider = providerSourceNames();
  assert.ok(['thread/start', 'turn/start', 'collaborationMode/list', 'permissionProfile/list'].every((name) =>
    provider.some((entry) => entry.kind === 'client_request' && entry.name === name)));
  assert.ok(provider.some((entry) => entry.kind === 'client_notification' && entry.name === 'initialized'));
  assert.ok(provider.filter((entry) => entry.kind === 'server_notification').length >= 80);
});

test("Codex's answer to an unknown method lists the request methods its decoder accepts", () => {
  const answer = 'Invalid request: unknown variant `agenAiInventory/notAMethod`, expected one of `initialize`, `thread/start`, `getAuthStatus`';
  assert.deepEqual(codexAdvertisedRequests(answer), ['getAuthStatus', 'initialize', 'thread/start']);
});

test('the installed Codex advertises its release\'s recorded request methods (AGEN_AI_CODEX_SCHEMA=1)', { skip: OPT_IN ? false : 'Set AGEN_AI_CODEX_SCHEMA=1 to ask the installed Codex.' }, async () => {
  const release = codexInstalledRecord(await installedCodexVersion());
  const recorded = recordedCodexAdvertisement(release.compared).client_request;
  const installed = await advertisedByInstalledCodex();
  const added = installed.filter((name) => !recorded.includes(name)).map((name) => `client_request added: ${name}`);
  const removed = recorded.filter((name) => !installed.includes(name)).map((name) => `client_request removed: ${name}`);
  assert.deepEqual([...added, ...removed], [], release.drift);
  assert.ok(release.recorded, release.drift);
});
