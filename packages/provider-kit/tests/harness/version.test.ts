// ------------------------------------------------------------------------------------------------
//                version.test.ts - Version parsing, SemVer ordering and advisory behavior
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { compareHarnessVersions, harnessCompatibilityAdvisory, parseHarnessVersion } from '../../src/index.js';

test('extracts release and prerelease versions from harness output', () => {
  assert.equal(parseHarnessVersion('grok 1.0.88 (2fe3608f7398) [stable]\n'), '1.0.88');
  assert.equal(parseHarnessVersion('opencode v9.10.2-rc.10+native.1\n'), '9.10.2-rc.10+native.1');
  assert.equal(parseHarnessVersion('old shape 01.0.2'), undefined);
  assert.equal(parseHarnessVersion('codex_cli_rs/0.167.2 (Darwin)'), '0.167.2');
  assert.equal(parseHarnessVersion('codex_cli_rs%2f0.167.2'), '0.167.2');
  assert.equal(parseHarnessVersion(null), undefined);
});

test('version ordering handles numeric identifiers, prereleases and build labels', () => {
  assert.equal(compareHarnessVersions('2.10.0', '2.9.9'), 1);
  assert.equal(compareHarnessVersions('9.0.0-rc.9', '9.0.0-rc.10'), -1);
  assert.equal(compareHarnessVersions('9.0.0-rc.1', '9.0.0'), -1);
  assert.equal(compareHarnessVersions('9.0.0+mac', '9.0.0+linux'), 0);
  assert.equal(compareHarnessVersions('9.0.0-01', '9.0.0'), undefined);
});

test('unknown and newer versions produce advisories while recorded and older versions run quietly', () => {
  assert.equal(harnessCompatibilityAdvisory('unrecognized output', '1.2.3')?.code, 'harness_version_unknown');
  assert.equal(harnessCompatibilityAdvisory('9.9.9', '1.2.3')?.code, 'harness_version_newer_than_recorded');
  assert.equal(harnessCompatibilityAdvisory('1.2.3', '1.2.3'), undefined);
  assert.equal(harnessCompatibilityAdvisory('1.1.9', '1.2.3'), undefined);
});
