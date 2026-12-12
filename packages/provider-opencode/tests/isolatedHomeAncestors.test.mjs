// ------------------------------------------------------------------------------------------------
//                isolatedHomeAncestors.test.mjs - With the checkout under /home, as on GitHub's runners, the directories above it are the machine's to describe, never to list (item 12)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { machineAnswers } from './support/isolatedHome.mjs';

/** GitHub's runner: the account's home is `/home/runner`, and the checkout lies in it. */
const RUNNER = { homes: ['/home/runner'], executables: new Set(), repositories: ['/home/runner/work/agenai-agent-sdk/agenai-agent-sdk'],
  ancestorModules: ['/home/runner/work/agenai-agent-sdk/node_modules', '/home/runner/work/node_modules', '/home/node_modules'], discovered: () => false };
/** A checkout under `/home` outside the account's home. */
const SHARED = { ...RUNNER, repositories: ['/home/ci/work/agenai-agent-sdk'], ancestorModules: [] };
const METADATA = ['statSync', 'lstatSync', 'existsSync', 'accessSync', 'realpathSync', 'native', 'stat'];
const CONTENTS = ['readdirSync', 'opendirSync', 'readFileSync', 'openSync', 'readdir'];

test('a directory the checkout lies under answers its metadata from the machine; its listing, another user\'s home and a sibling '
  + 'stay the throwaway root\'s', () => {
  for (const call of METADATA) assert.equal(machineAnswers('/home', call, RUNNER), true, `${call} /home`);
  for (const call of CONTENTS) assert.equal(machineAnswers('/home', call, RUNNER), false, `${call} /home`);
  for (const path of ['/home/someone', '/home/someone/.config/gcloud/key.json']) {
    for (const call of [...METADATA, ...CONTENTS]) assert.equal(machineAnswers(path, call, RUNNER), false, `${call} ${path}`);
  }
  for (const path of ['/home', '/home/ci', '/home/ci/work']) {
    assert.equal(machineAnswers(path, 'statSync', SHARED), true, `statSync ${path}`);
    assert.equal(machineAnswers(path, 'readdirSync', SHARED), false, `readdirSync ${path}`);
  }
  for (const sibling of ['/home/ci/work/other', '/home/ci/workspace', '/home/cid']) {
    assert.equal(machineAnswers(sibling, 'statSync', SHARED), false, `statSync ${sibling}`);
  }
  assert.equal(machineAnswers('/home/ci/work/agenai-agent-sdk/package.json', 'readFileSync', SHARED), true);
  assert.equal(machineAnswers('/etc', 'statSync', SHARED), false);
});
