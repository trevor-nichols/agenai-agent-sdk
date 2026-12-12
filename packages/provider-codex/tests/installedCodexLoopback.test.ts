// ------------------------------------------------------------------------------------------------
//                installedCodexLoopback.test.ts - Tests launch the installed Codex loopback-only, and nothing they launch it with can leave the machine - Dependencies: installedCodex, loopbackProbe
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmod, copyFile, mkdir, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  installedCodexHome, installedCodexListener, loopbackOnly, runInstalledCodex, spawnInstalledCodex, spawnTracedInstalledCodex, writeInstalledCodexConfig,
} from './support/installedCodex.js';

const PROBE = join(dirname(fileURLToPath(import.meta.url)), 'support', 'loopbackProbe.mjs');

type Reached = Readonly<{
  loopback: string; tcp: string; udp: string; resolver?: string; daemon?: string; runs?: number; interfaces?: readonly string[]; routes?: number;
  listener?: string; foreign?: string; abstract?: string;
}>;

/** `server` once it listens, as `listen` starts it. */
const listening = <Server extends net.Server>(server: Server, listen: (server: Server, ready: () => void) => void) =>
  new Promise<Server>((resolve) => listen(server, () => resolve(server)));

const reached = (child: ReturnType<typeof spawn>) => new Promise<Reached>((resolve, reject) => {
  let out = '';
  child.stdout!.on('data', (chunk: Buffer) => { out += chunk; });
  child.once('error', reject);
  child.once('exit', (code) => { try { resolve(JSON.parse(out) as Reached); } catch { reject(new Error(`the probe exited ${code} with ${JSON.stringify(out)}`)); } });
});

const strace = (() => {
  try {
    execFileSync('strace', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

test("every installed-Codex launch reaches the test's listener it was given and nothing else of the test or the machine, where an unconfined process reaches more", async (t) => {
  const fixture = await installedCodexHome('codex-loopback-');
  t.after(() => fixture.dispose());
  try {
    loopbackOnly('codex', [], fixture);
  } catch (error) {
    // Where nothing can confine it, no installed binary runs at all.
    assert.match((error as Error).message, /runs only loopback-only/u);
    return;
  }
  await writeInstalledCodexConfig(fixture.codexHome);
  // A stand-in `codex` first on the PATH, which each launch finds as it finds the installed one.
  const bin = join(fixture.base, 'bin');
  await mkdir(bin);
  // The stand-in runs its probe from beside it, its runtime, as the installed Codex runs from its own package, whose
  // manifest's `bin` names it.
  await copyFile(PROBE, join(bin, 'loopbackProbe.mjs'));
  await writeFile(join(bin, 'codex'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(bin, 'loopbackProbe.mjs'))}\n`);
  await chmod(join(bin, 'codex'), 0o755);
  await writeFile(join(bin, 'package.json'), JSON.stringify({ name: 'codex-stand-in', bin: { codex: 'codex' } }));
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path ?? ''}`;
  t.after(() => { process.env.PATH = path; });
  const where = { home: fixture.home, codexHome: fixture.codexHome, cwd: fixture.work };
  // What the test makes for the launch, which it reaches; and what it makes beside it, which it must not.
  const listener = await installedCodexListener(fixture, (_request, response) => response.end('census'));
  t.after(() => listener.close());
  const foreign = await listening(net.createServer((socket) => socket.end()), (server, ready) => server.listen(0, '127.0.0.1', ready));
  t.after(() => foreign.close());
  const abstractName = `codex-loopback-${process.pid}`;
  const abstract = process.platform === 'linux' ? await listening(net.createServer((socket) => socket.end()), (server, ready) => server.listen(`\0${abstractName}`, ready)) : undefined;
  t.after(() => abstract?.close());
  const env = { PROBE_LISTENER: listener.url, PROBE_FOREIGN: String((foreign.address() as net.AddressInfo).port),
    ...(abstract === undefined ? {} : { PROBE_ABSTRACT: abstractName }) };

  const launched = {
    spawned: await reached(spawnInstalledCodex([], { ...where, env })),
    ran: JSON.parse((await runInstalledCodex([], { ...where, env })).stdout) as Reached,
  };
  // The same probe unconfined reaches what the test made beside the launch: each refusal below is the confinement's.
  const unconfined = await reached(spawn(process.execPath, [PROBE], { cwd: fixture.work, env: { PATH: path, HOME: fixture.home, CODEX_HOME: fixture.codexHome, ...env } }));
  const theirs = (probe: Reached) => ({ listener: probe.listener, foreign: probe.foreign, abstract: probe.abstract });
  if (process.platform === 'darwin') {
    // The sandbox's own refusal, where the kernel refuses an unconfined process otherwise; the resolver and a daemon stay
    // shut, and of this machine's loopback only the ports of the test's own listeners are open, the launch's own not.
    assert.deepEqual({
      confined: Object.values(launched).map((probe) => [probe.loopback, probe.tcp, probe.udp, probe.resolver, probe.daemon, probe.listener, probe.foreign]),
      unconfined: [unconfined.tcp === 'EPERM', unconfined.udp === 'EPERM', unconfined.resolver, unconfined.daemon, unconfined.foreign],
    }, {
      confined: Array(2).fill(['EPERM', 'EPERM', 'EPERM', 'EPERM', 'EPERM', 'answered census', 'EPERM']),
      unconfined: [false, false, 'connected', 'connected', 'connected'],
    });
    return;
  }
  // A network namespace of its own: its loopback alone, and no route; the test's listener only through the socket the
  // launch was given; no port or abstract socket of the test's namespace. Under strace every connect fails by design.
  const traced = strace ? await reached(spawnTracedInstalledCodex([], { ...where, traceFile: join(fixture.base, 'trace') })) : undefined;
  const namespace = (probe: Reached) => ({ interfaces: probe.interfaces, routes: probe.routes, runs: probe.runs });
  assert.deepEqual({
    confined: Object.values(launched).map((probe) => ({ ...namespace(probe), loopback: probe.loopback, beyond: [probe.tcp, probe.udp].includes('connected'), ...theirs(probe) })),
    unconfined: { foreign: unconfined.foreign, abstract: unconfined.abstract },
    traced: traced && namespace(traced),
  }, {
    confined: Array(2).fill({ interfaces: ['lo'], routes: 0, runs: 0, loopback: 'connected', beyond: false,
      listener: 'answered census', foreign: 'ECONNREFUSED', abstract: 'ECONNREFUSED' }),
    unconfined: { foreign: 'connected', abstract: 'connected' },
    traced: traced && { interfaces: ['lo'], routes: 0, runs: 0 },
  });
});
