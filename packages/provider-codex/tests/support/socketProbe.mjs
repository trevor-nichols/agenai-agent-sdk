// ------------------------------------------------------------------------------------------------
//                socketProbe.mjs - Whether a launch reaches a unix socket another process made, or one it makes in its own TMPDIR; it sends nothing - Dependencies: none
// ------------------------------------------------------------------------------------------------

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';

const connect = (path) => new Promise((resolve) => {
  const socket = net.connect(path);
  socket.once('connect', () => { socket.destroy(); resolve('connected'); });
  socket.once('error', (error) => resolve(error.code ?? String(error)));
});
/** `own` listens in this process's `TMPDIR` and connects there; any other argument is a socket path to try. */
const own = () => new Promise((resolve) => {
  const path = join(tmpdir(), 'own.sock');
  const server = net.createServer((socket) => socket.end());
  server.once('error', (error) => resolve(error.code ?? String(error)));
  server.listen(path, () => connect(path).then((outcome) => server.close(() => resolve(outcome))));
});
const outcomes = {};
for (const target of process.argv.slice(2)) outcomes[target] = target === 'own' ? await own() : await connect(target);
process.stdout.write(`${JSON.stringify({ tmpdir: tmpdir(), outcomes })}\n`);
