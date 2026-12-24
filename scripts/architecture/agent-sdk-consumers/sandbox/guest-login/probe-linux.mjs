// ------------------------------------------------------------------------------------------------
//                probe-linux.mjs - Opt-in Linux Docker feasibility check with no network or real keys
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { withProbeVolume } from './probe-resources.mjs';
import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const [image, executable] = process.argv.slice(2);
assert.ok(/^sha256:[a-f0-9]{64}$/u.test(image) && isAbsolute(executable ?? ''),
  'Supply a local Ubuntu image ID and an absolute path to the Codex executable.');
const owner = randomUUID();
const volume = 'agenai-login-probe-' + owner;
const label = 'ai.agen.probe=' + owner;
const target = '/account';
const mount = 'type=volume,volume-nocopy,src=' + volume + ',dst=' + target;
const bind = (path, destination) => {
  const source = realpathSync(path);
  assert.ok(statSync(source).isFile(), 'Only individual fixture files may be mounted.');
  assert.doesNotMatch(source, /[,"\n\r]/u);
  return 'type=bind,src=' + source + ',dst=' + destination + ',readonly';
};

function docker(...args) {
  const child = spawnSync('docker', ['--host', 'unix:///var/run/docker.sock', ...args], {
    encoding: 'utf8', timeout: 45000, killSignal: 'SIGKILL', maxBuffer: 16384,
  });
  assert.equal(child.status, 0, 'Probe failed during ' + args[0] + '. Guest diagnostics withheld.');
  return child.stdout.trim();
}

function verifyVolume() {
  assert.equal(docker('volume', 'inspect', '--format', '{{index .Labels "ai.agen.probe"}}', volume), owner);
}

const run = ['run', '--pull=never', '--rm', '--network=none', '--read-only', '--cap-drop=ALL',
  '--security-opt=no-new-privileges', '--label', label, '--mount', mount];
const binary = bind(executable, '/usr/bin/codex');
const node = bind(process.execPath, '/usr/bin/node');
const observer = bind(fileURLToPath(new URL('./probe.mjs', import.meta.url)), '/probe.mjs');

function guest(phase) {
  verifyVolume();
  const ephemeral = ':rw,noexec,nosuid,nodev,uid=1000,gid=1000,mode=0700';
  const report = docker(...run, '--user=1000:1000', '--tmpfs', '/tmp' + ephemeral,
    '--tmpfs', '/home/sandbox' + ephemeral, '--env=HOME=/home/sandbox', '--env=CODEX_HOME=/home/sandbox/.codex',
    '--mount', binary, '--mount', node, '--mount', observer, image, 'node', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { spawnSync } from 'node:child_process';
      import { mkdir, symlink, writeFile, lstat } from 'node:fs/promises';
      import { isolatedStore, linkedStore } from '/probe.mjs';
      const home = process.env.CODEX_HOME;
      const store = '/account';
      const phase = process.argv[1];
      process.umask(0o077);
      await mkdir(home);
      await symlink('/account/auth.json', home + '/auth.json');
      const command = (args, input) => {
        const child = spawnSync('/usr/bin/codex', ['--no-daemon', '-c', 'cli_auth_credentials_store="file"', ...args],
          { input, timeout: 10000, stdio: ['pipe', 'ignore', 'ignore'] });
        assert.equal(child.status, 0);
      };
      const syntheticWrite = () => command(['login', '--with-api-key'], 'offline-fixture-only');
      if (phase === 'blocked') {
        const result = spawnSync('/usr/bin/codex', ['--no-daemon', 'login', '--device-auth'],
          { timeout: 20000, stdio: 'ignore' });
        assert.equal(result.status, 1);
        await assert.rejects(lstat(home + '/auth.json'), { code: 'ENOENT' });
        assert.equal(await isolatedStore(store, 'blocked'), true);
      } else {
        if (phase === 'create') {
          assert.equal(await isolatedStore(store, 'blocked'), true);
          await writeFile(home + '/workspace-trust', 'fixture');
          syntheticWrite();
        } else {
          assert.equal(await linkedStore(home, store), true);
          command(['login', 'status']);
        }
        if (phase === 'replace') {
          const before = await lstat('/account/auth.json');
          syntheticWrite();
          assert.notEqual((await lstat('/account/auth.json')).ino, before.ino);
        }
        assert.equal(await linkedStore(home, store), true);
        if (phase === 'disconnect') {
          command(['logout']);
          await assert.rejects(lstat(home + '/auth.json'), { code: 'ENOENT' });
          assert.equal(await isolatedStore(store), true);
        }
      }
      process.stdout.write(phase);
    `, phase);
  assert.equal(report, phase);
}

process.stdout.write('Probe operation ID ' + owner + '\n');
withProbeVolume({ docker, owner, volume, label }, () => {
  verifyVolume();
  // This setup container has no executable binds and never receives account data.
  docker(...run, '--cap-add=CHOWN', image, 'sh', '-ec', 'chmod 700 /account && chown 1000:1000 /account');
  for (const phase of ['blocked', 'create', 'replace', 'disconnect']) guest(phase);
});
process.stdout.write('Offline Codex file creation, replacement, fresh-home status and logout verified. Residual store removed.\n');
