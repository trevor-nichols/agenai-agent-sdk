// ------------------------------------------------------------------------------------------------
//                launchRelay.mjs - Inside one Linux launch's network namespace: the listeners the test made for it, on its loopback, then its command - Dependencies: none
// ------------------------------------------------------------------------------------------------

// `node launchRelay.mjs <port>=<socket>... -- <command> <args...>`, first in every Linux launch. Each port on this
// namespace's 127.0.0.1 carries its connections to the unix socket the test made in the launch's own directory; nothing
// else reaches the test. The command keeps the launch's standard streams and its process group, and starts with the
// default handling of the signals bubblewrap ignores (a spawn resets them), so a stop the group gets reaches it as it
// would Codex unconfined. The relay ignores them itself, outlives no command, and its exit is the command's.

import { spawn } from 'node:child_process';
import net from 'node:net';

const STOPS = ['SIGTERM', 'SIGINT', 'SIGHUP'];
for (const signal of STOPS) process.on(signal, () => {});

const split = process.argv.indexOf('--');
const routes = process.argv.slice(2, split).map((route) => {
  const at = route.indexOf('=');
  return [Number(route.slice(0, at)), route.slice(at + 1)];
});
const [command, ...args] = process.argv.slice(split + 1);

const servers = await Promise.all(routes.map(([port, socket]) => new Promise((resolve, reject) => {
  const server = net.createServer((client) => {
    const upstream = net.connect(socket);
    const end = () => { client.destroy(); upstream.destroy(); };
    for (const side of [client, upstream]) side.once('error', end).once('close', end);
    client.pipe(upstream).pipe(client);
  });
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server));
})));

const child = spawn(command, args, { stdio: 'inherit' });
child.once('error', (error) => {
  process.stderr.write(`launchRelay: ${command}: ${error.message}\n`);
  process.exit(127);
});
child.once('exit', (code, signal) => {
  for (const server of servers) server.close();
  if (signal === null) process.exit(code ?? 1);
  for (const name of STOPS) process.removeAllListeners(name);
  process.kill(process.pid, signal);
});
