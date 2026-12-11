// ------------------------------------------------------------------------------------------------
//                codexReleases.test.ts - Each recorded Codex release's record is whole, and the runtime knows every recorded release - Dependencies: codexReleases, nativeTolerance, version
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { codexMessageKindDeclared } from '../src/node/nativeTolerance.js';
import { CODEX_RECORDED_APP_SERVER_RELEASE } from '../src/recordedRelease.js';
import { CODEX_NEWEST_RECORDED_RELEASE, CODEX_RECORDED_RELEASES, codexReleaseFile } from './support/codexReleases.js';
import { recordedCodexNativeSurface } from './support/nativeSurfaceInventory.js';

/** What each release records: its surface, its advertisement, the schemas the runtime's shapes come from, its census structs, its sweeps and its trace. */
const RECORD = [
  'surface.json', 'advertised.json', 'ServerNotification.schema.json', 'ServerRequest.schema.json', 'ModelListResponse.schema.json',
  'JSONRPCMessage.schema.json', 'census.json', 'ambientSweep.json', 'ambientSweep.linux-x64.json', 'ambientTrace.json',
];

test('every recorded release has its whole record, and the runtime\'s newest recorded release is the newest record', () => {
  const directories = readdirSync(new URL('./support/releases/', import.meta.url)).sort((left, right) => left.localeCompare(right, 'en', { numeric: true }));
  assert.deepEqual(directories, [...CODEX_RECORDED_RELEASES]);
  assert.deepEqual(CODEX_RECORDED_RELEASES.flatMap((release) =>
    RECORD.filter((name) => !existsSync(codexReleaseFile(release, name))).map((name) => `${release}/${name}`)), []);
  assert.equal(CODEX_RECORDED_APP_SERVER_RELEASE, CODEX_NEWEST_RECORDED_RELEASE);
});

test('the runtime declares every notification and server request any recorded release declares', () => {
  assert.deepEqual(CODEX_RECORDED_RELEASES.flatMap((release) => {
    const { surface } = recordedCodexNativeSurface(release);
    return [...surface.server_notification, ...surface.server_request].filter((method) => !codexMessageKindDeclared({ method })).map((method) => `${release} ${method}`);
  }), []);
});

test('the generated field shapes and evidence identifiers are current with every recorded release\'s schema', async () => {
  await promisify(execFile)(process.execPath, [fileURLToPath(new URL('./support/generateNativeEvidenceIds.mjs', import.meta.url)), '--check']);
});
