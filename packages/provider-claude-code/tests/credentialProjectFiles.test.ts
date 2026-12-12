// ------------------------------------------------------------------------------------------------
//                credentialProjectFiles.test.ts - The `.mcp.json` of every ancestor directory, as Claude Code reads them (D31)
// ------------------------------------------------------------------------------------------------
// Claude Code's project scope reads the `.mcp.json` of the session's directory and of each directory above it, root first so
// the nearest it accepts wins a server name, and skips one inside a connector-downloads folder. A server an ancestor's file defines is
// learned before Claude reports it: its header and URL credentials, and its client ID paired with the stored secret, on
// Claude's stderr before the handshake and in a fresh turn after a failed status read. A sibling's and a child's `.mcp.json`
// are not on that chain and stay unread.

import test from 'node:test';

import { writeFiles } from './support/ambientTurns.js';
import { temporaryDirectory } from './support/harness.js';
import { assertSpellings, assertStartupStderr, FAILED_STATUS, sdkSpellings, storeKey } from './support/tokenRequestStores.js';

const ANCESTOR = { type: 'http', url: 'https://fixture:test-value-0030-url@ancestor.example.invalid/mcp', headers: { 'X-Api-Key': 'test-value-0031-header' },
  id: 'ancestor client+1', secret: 'test-value-0032+/ =%&é-ancestor' };
const definition = ({ type, url, headers, id }: { type: string; url: string; headers: Record<string, string>; id: string }) =>
  ({ type, url, headers, oauth: { clientId: id } });
const server = (name: string, header: string) => ({ mcpServers: { [name]: { type: 'http', url: `https://${name}.example.invalid/mcp`, headers: { 'X-Api-Key': header } } } });
const PROJECT = {
  'project/.mcp.json': { mcpServers: { atlas: definition(ANCESTOR) } },
  'project/other/.mcp.json': server('sibling', 'test-value-0041-sibling'),
  'project/app/child/.mcp.json': server('child', 'test-value-0042-child'),
};
const STORAGE = { '.claude/.credentials.json': { mcpOAuthClientConfig: { [storeKey('atlas', ANCESTOR)]: { clientSecret: ANCESTOR.secret } } } };

async function ancestorSpellings() {
  const sdk = await sdkSpellings(ANCESTOR.id, ANCESTOR.secret);
  return { hidden: ['test-value-0031-header', 'test-value-0030-url', sdk.basic!, sdk.secret], shown: ['test-value-0041-sibling', 'test-value-0042-child'] };
}

test('an ancestor directory\'s .mcp.json server is learned on Claude\'s stderr before the handshake; a sibling\'s and a child\'s stay unread', {
  timeout: 60_000 }, async (t) => {
  const { hidden, shown } = await ancestorSpellings();
  await assertStartupStderr(t, { ...STORAGE, ...PROJECT }, {}, hidden, shown, 'ancestor', 'project/app');
});

test('an ancestor directory\'s .mcp.json server is learned in a fresh turn after a failed status read; a sibling\'s and a child\'s stay unread', {
  timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeFiles(home, STORAGE);
  const { hidden, shown } = await ancestorSpellings();
  await assertSpellings(t, home, 'ancestor', hidden, shown, { sdk: FAILED_STATUS, project: PROJECT, cwd: 'project/app' });
});

test('of one server name in a nearer and a farther .mcp.json, both are read: each one\'s values are learned, and each one\'s client ID pairs', {
  timeout: 60_000 }, async (t) => {
  const farther = { type: 'http', url: 'https://linear-a.example.invalid/mcp', headers: { 'X-Api-Key': 'test-value-0033-farther' }, id: 'linear-farther-0034' };
  const nearer = { type: 'http', url: 'https://linear-b.example.invalid/mcp', headers: { 'X-Api-Key': 'test-value-0035-nearer' }, id: 'linear-nearer-0036' };
  const [near, far] = ['test-value-0037/near=%é', 'test-value-0038/far=%é'];
  const home = await temporaryDirectory(t);
  await writeFiles(home, { '.claude/.credentials.json': { mcpOAuthClientConfig: {
    [storeKey('linear', nearer)]: { clientSecret: near }, [storeKey('linear', farther)]: { clientSecret: far },
  } } });
  // Claude loads the nearest definition its schema accepts, which the provider's reading does not decide: every candidate pairs.
  const spellings = await Promise.all([sdkSpellings(nearer.id, near), sdkSpellings(nearer.id, far), sdkSpellings(farther.id, far), sdkSpellings(farther.id, near)]);
  await assertSpellings(t, home, 'linear', ['test-value-0033-farther', 'test-value-0035-nearer', ...spellings.map((paired) => paired.basic!), spellings[0]!.secret,
    spellings[1]!.secret], [], { sdk: FAILED_STATUS, cwd: 'project/app', project: {
      'project/.mcp.json': { mcpServers: { linear: definition(farther) } }, 'project/app/.mcp.json': { mcpServers: { linear: definition(nearer) } },
    } });
});

test('a directory inside a connector-downloads folder is skipped, its own .mcp.json too, and the project above it is read', {
  timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await assertSpellings(t, home, 'downloads', ['test-value-0039-kept'], ['test-value-0040-skipped'], { sdk: FAILED_STATUS, cwd: 'project/connector-downloads/work',
    project: {
      'project/.mcp.json': server('kept', 'test-value-0039-kept'),
      'project/connector-downloads/.gitignore': '*',
      'project/connector-downloads/work/.mcp.json': server('skipped', 'test-value-0040-skipped'),
    } });
});
