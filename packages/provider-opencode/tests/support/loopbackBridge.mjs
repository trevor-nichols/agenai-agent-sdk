// ------------------------------------------------------------------------------------------------
//                loopbackBridge.mjs - Inside a test's network namespace: runs its command, and serves its loopback on a Unix socket (item 12)
// ------------------------------------------------------------------------------------------------

// `node loopbackBridge.mjs <socket> <command> [...args]`, started by `loopbackLaunch.ts` under `bwrap --unshare-net
// --unshare-pid`: bwrap ending ends the sandbox's PID namespace, and with it the bridge and everything its command started.
// Each connection to the socket names, in its first two bytes, the loopback port it is for.

import { spawn } from 'node:child_process';
import { connect, createServer } from 'node:net';

const [socket, command, ...args] = process.argv.slice(2);
const child = spawn(command, args, { stdio: 'inherit' });
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
child.on('exit', (code, signal) => {
  if (!signal) process.exit(code ?? 1);
  process.removeAllListeners(signal);
  process.kill(process.pid, signal);
});

createServer((tunnel) => {
  let head = Buffer.alloc(0);
  const opened = (chunk) => {
    head = Buffer.concat([head, chunk]);
    if (head.length < 2) return;
    tunnel.off('data', opened);
    tunnel.pause();
    const upstream = connect(head.readUInt16BE(0), '127.0.0.1', () => {
      if (head.length > 2) upstream.write(head.subarray(2));
      tunnel.pipe(upstream).pipe(tunnel);
    });
    upstream.on('error', () => tunnel.destroy());
    tunnel.on('error', () => upstream.destroy());
  };
  tunnel.on('data', opened);
}).listen(socket).unref();
