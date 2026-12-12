// ------------------------------------------------------------------------------------------------
//                credentialSharedStore.test.ts - A store another process reads still reaches this process's next write
// ------------------------------------------------------------------------------------------------
// Two project sessions on one instance select one secure store through their settings (CLAUDE_SECURESTORAGE_CONFIG_DIR), which
// nothing else reads. Project A's status reply names an HTTP server's OAuth client ID; A's own file reads are held, so A never reads
// the store. Project B, whose status names no such client, reads the store: B's own stderr shows the secret masked once B has
// learned it, and only then is A signalled. A's next stderr write pairs A's client ID with the secret B's read found: the Basic
// Claude sends is masked, and the ordinary suffix stays.

import assert from 'node:assert/strict';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import test from 'node:test';

import { PLACEHOLDER, writeFiles } from './support/ambientTurns.js';
import { holdPaths } from './support/heldPaths.js';
import { INITIALIZE, openRealPeer, until } from './support/realPeer.js';
import { reply } from './support/reportPeer.js';
import { sdkSpellings } from './support/tokenRequestStores.js';

const ID = 'shared client+1';
const SECRET = 'test-value-0185+/ =%&é-shared';
const DEFINITION = { type: 'http', url: 'https://shared.example.invalid/mcp', oauth: { clientId: ID } };
const STATUS = reply('recorded-status-0', { mcpServers: [{ name: 'svc', status: 'failed', transport: 'http', scope: 'local', source: 'local', config: DEFINITION }] });
const EMPTY = reply('recorded-status-0', { mcpServers: [] });
const SETTINGS = reply('recorded-settings-0', { effective: {}, sources: [] });

test('project B reads the store two projects share: project A\'s next stderr write pairs A\'s reported client ID with its secret, the Basic masked beside an ordinary suffix', {
  timeout: 90_000 }, async (t) => {
  const { basic } = await sdkSpellings(ID, SECRET);
  const received: Buffer[] = [];
  const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE], mcp_status: [STATUS], get_settings: [SETTINGS] }, steps: [] },
    { limits: { credentialReadMs: 600 }, stderr: (chunk) => { received.push(Buffer.from(chunk)); } });
  const base = await realpath(peer.directory);
  const [a, b, shared, signal] = [join(base, 'project-a'), join(base, 'project-b'), join(base, 'shared'), join(base, 'b-read-the-store')];
  const select = { env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: shared } };
  await writeFiles(base, { 'shared/.credentials.json': { mcpOAuthClientConfig: { 'svc|0123456789abcdef': { clientSecret: SECRET } } },
    'project-a/.claude/settings.json': select, 'project-b/.claude/settings.json': select });
  const held = holdPaths(t, (path) => path.startsWith(a + sep));
  // B's Claude reports no such server and writes the raw secret until A is signalled; A's writes a line as it starts, and another
  // once signalled.
  const later = `later: ${basic!} | ${ID} end\n`;
  const executable = join(base, 'claude');
  await writeFile(executable, (await readFile(executable, 'utf8')).replace('function session() {', `function session() {
    if (process.cwd() === ${JSON.stringify(b)}) { behavior.peer.responses.mcp_status = [${JSON.stringify(EMPTY)}];
      const writes = setInterval(() => { if (fs.existsSync(${JSON.stringify(signal)})) clearInterval(writes); else fs.writeSync(2, ${JSON.stringify(`b: ${SECRET} end
`)}); }, 100); }
    else { fs.writeSync(2, 'startup: westward end\\n'); const wait = setInterval(() => { if (fs.existsSync(${JSON.stringify(signal)})) {
      clearInterval(wait); fs.writeSync(2, ${JSON.stringify(later)}); } }, 50); }`));
  const text = () => Buffer.concat(received).toString('utf8');
  const opening = Promise.resolve(peer.session('claude-project-a', a));
  // A's Claude has answered its status read, which A's reader classified: A knows the client ID, and nothing has read the store.
  await until(async () => {
    const traffic = await peer.traffic();
    const asked = traffic.flatMap((entry) => {
      const frame = entry.in ? JSON.parse(entry.in) as { request_id?: string; request?: { subtype?: string } } : undefined;
      return frame?.request?.subtype === 'mcp_status' && frame.request_id ? [frame.request_id] : [];
    });
    return asked.some((id) => traffic.some((entry) => entry.line?.includes(id)));
  }, 20_000);
  await until(() => text().includes('startup:'), 20_000);
  const second = await peer.session('claude-project-b', b);
  // B has learned the store: its own write of the secret comes out masked.
  await until(() => text().includes(`b: ${PLACEHOLDER} end`), 20_000);
  await writeFile(signal, '');
  await until(() => text().includes('later:'), 20_000);
  assert.equal(held.reached(), true, 'A\'s own file reads were waiting');
  assert.equal(text().split('\n').find((line) => line.startsWith('later:')), `later: ${PLACEHOLDER} | ${ID} end`);
  held.release();
  await second.close({ reason: 'shutdown' });
  await (await opening).close({ reason: 'shutdown' });
});
