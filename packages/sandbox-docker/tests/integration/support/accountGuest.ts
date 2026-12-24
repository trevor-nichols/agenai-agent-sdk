// ------------------------------------------------------------------------------------------------
//                accountGuest.ts - Synthetic account state and controlled guest progress
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type { Sandbox } from '@agen-ai/sandbox';
import { collectBytes } from './common.js';

export const identity = 'opaque-test-identity';
export const login = `
  test -z "$(ls -A /account)"
  printf '%s' "fixture-marker-$1" > /account/auth.json
  : > /account/auth.json.lock
`;
export const verify = `
  test "$(ls -A /account)" = "$(printf 'auth.json\\nauth.json.lock')"
  test "$(stat -c '%a:%h' /account/auth.json)" = '600:1'
  test "$(stat -c '%a:%h:%s' /account/auth.json.lock)" = '600:1:0'
  test "$(cat /account/auth.json)" = "fixture-marker-$1"
`;
export const rotate = `
  printf '%s' "fixture-marker-$2" > /account/next
  mv /account/next /account/auth.json
`;

// A second guest and all concurrent peers must have private, fresh workspaces and homes.
const prepare = `
  umask 077
  test "$(id -u)" != 0
  test "$(stat -c '%a:%u:%g' /account)" = "700:$(id -u):$(id -g)"
  test ! -e "$HOME/.session"
  test ! -e ./workspace-marker
  printf '%s' "$1" > "$HOME/.session"
  printf '%s' "$1" > ./workspace-marker
`;

function start(sandbox: Sandbox, script: string, markers: string[]) {
  return sandbox.reserveProcess({ executable: '/bin/sh', args: ['-eu', '-c', prepare + script, 'fixture', ...markers],
    cwd: sandbox.workspace, env: {} }).start();
}

export async function runGuest(sandbox: Sandbox, script: string, ...markers: string[]) {
  const streams = await start(sandbox, script, markers);
  streams.stdin.end();
  const [stdout, stderr, exit] = await Promise.all([collectBytes(streams.stdout), collectBytes(streams.stderr), streams.exit]);
  assert.equal(stdout.length + stderr.length, 0);
  assert.deepEqual(exit, { kind: 'exited', code: 0 });
}

// The crash fixture keeps running even if the controller's input pipe disappears.
export async function holdGuest(sandbox: Sandbox, marker: string, crash = false) {
  const script = crash ? `${verify}${rotate}
    echo READY
    exec sleep 300
  ` : `${verify}
    echo READY
    read -r command
    test "$command" = continue
    test "$(cat "$HOME/.session")" = "$1"
    test "$(cat ./workspace-marker)" = "$1"
    ${verify}${rotate}
  `;
  const streams = await start(sandbox, script, [marker, `${marker}-updated`]);
  const ready = Promise.withResolvers<void>();
  const drain = async () => {
    let output = '';
    for await (const chunk of streams.stdout) {
      output += chunk.toString('utf8');
      assert(output.length <= 6);
      if (output === 'READY\n') ready.resolve();
    }
    assert.equal(output, 'READY\n');
  };
  const done = Promise.all([drain(), collectBytes(streams.stderr), streams.exit]);
  void done.catch(ready.reject);
  await ready.promise;
  return async () => {
    streams.stdin.end(Buffer.from('continue\n'));
    const [, stderr, exit] = await done;
    assert.equal(stderr.length, 0);
    assert.deepEqual(exit, { kind: 'exited', code: 0 });
  };
}
