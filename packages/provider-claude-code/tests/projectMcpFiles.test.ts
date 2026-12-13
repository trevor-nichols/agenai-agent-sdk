// ------------------------------------------------------------------------------------------------
//                projectMcpFiles.test.ts - The directories Claude Code's project scope reads `.mcp.json` from (D31)
// ------------------------------------------------------------------------------------------------
// From the real path of the working directory up to, not including, the filesystem root, root first; without an automount root
// `CLAUDE_CODE_AUTOMOUNT_ROOTS` lists, and without a directory inside a connector-downloads folder (one holding a downloaded
// file, or ignoring everything), unless a git repository holds that folder, where 2.1.332 reads it.

import assert from 'node:assert/strict';
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import test from 'node:test';

import { claudeCodeGitMarkerDirectories, claudeCodeProjectMcpFiles, claudeCodeRepository } from '../src/node/projectMcpFiles.js';
import { temporaryDirectory } from './support/harness.js';

async function tree(t: Parameters<typeof temporaryDirectory>[0], ...paths: string[]): Promise<string> {
  const root = await realpath(await temporaryDirectory(t));
  for (const path of paths) {
    if (path.endsWith('/')) await mkdir(join(root, path), { recursive: true });
    else {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), path.endsWith('.gitignore') ? '*' : '');
    }
  }
  return root;
}

const files = (cwd: string, env: Record<string, string> = {}) => claudeCodeProjectMcpFiles({ env, cwd });

test('every directory from the working directory up to below the filesystem root, root first, so the nearest comes last', async (t) => {
  const root = await tree(t, 'a/b/');
  const read = await files(join(root, 'a/b'));
  assert.deepEqual(read.slice(-3), [join(root, '.mcp.json'), join(root, 'a/.mcp.json'), join(root, 'a/b/.mcp.json')]);
  assert.ok(read.every((file, index) => index === 0 || file.startsWith(`${dirname(read[index - 1]!)}/`)), 'each file below the one before');
  assert.ok(!read.includes(join(parse(root).root, '.mcp.json')), 'never the root\'s');
});

test('a working directory through a symbolic link is read along its real path', async (t) => {
  const root = await tree(t, 'real/project/', 'links/');
  await symlink(join(root, 'real/project'), join(root, 'links/project'));
  const read = await files(join(root, 'links/project'));
  assert.ok(read.includes(join(root, 'real/project/.mcp.json')) && read.includes(join(root, 'real/.mcp.json')));
  assert.ok(!read.includes(join(root, 'links/.mcp.json')) && !read.includes(join(root, 'links/project/.mcp.json')));
});

test('an automount root CLAUDE_CODE_AUTOMOUNT_ROOTS lists is skipped, the directories above and below it are read', async (t) => {
  const root = await tree(t, 'a/b/');
  const read = await files(join(root, 'a/b'), { CLAUDE_CODE_AUTOMOUNT_ROOTS: ['relative/a', '/absent-0000', join(root, 'a')].join(delimiter) });
  assert.ok(!read.includes(join(root, 'a/.mcp.json')));
  assert.ok(read.includes(join(root, '.mcp.json')) && read.includes(join(root, 'a/b/.mcp.json')));
});

test('a connector-downloads folder holding a downloaded file is skipped with every directory inside it', async (t) => {
  const root = await tree(t, 'p/Connector-Downloads/download-0123abcd.pdf', 'p/Connector-Downloads/x/');
  const read = await files(join(root, 'p/Connector-Downloads/x'));
  assert.ok(!read.some((file) => file.includes('Connector-Downloads')));
  assert.ok(read.includes(join(root, 'p/.mcp.json')));
});

test('a connector-downloads folder a git repository holds is read, as 2.1.332 reads it; an ordinary folder of that name too', async (t) => {
  const root = await tree(t, 'repo/.git/', 'repo/connector-downloads/.gitignore', 'repo/connector-downloads/x/', 'plain/connector-downloads/x/');
  assert.ok((await files(join(root, 'repo/connector-downloads/x'))).includes(join(root, 'repo/connector-downloads/x/.mcp.json')));
  assert.ok((await files(join(root, 'plain/connector-downloads/x'))).includes(join(root, 'plain/connector-downloads/x/.mcp.json')), 'neither downloaded files nor *');
});

test('a relative working directory whose real path cannot be read is resolved as the process Claude starts in resolves it, and the walk ends', async () => {
  const relative = join('missing-relative-0080', 'app');
  const read = await files(relative);
  assert.equal(read.at(-1), join(resolve(relative), '.mcp.json'));
  assert.ok(read.every((file) => isAbsolute(file)), 'every file absolute');
  assert.equal(await claudeCodeRepository(join('missing-relative-0080', 'project')), undefined, 'a relative path has no repository the provider can tell');
});

test('Claude Code\'s Git marker walk reaches the filesystem root itself, where a container\'s checkout may sit; the project files walk stops below it', async (t) => {
  assert.deepEqual([...claudeCodeGitMarkerDirectories('/workspace/app/src')], ['/workspace/app/src', '/workspace/app', '/workspace', '/']);
  const root = await tree(t, 'a/b/');
  assert.ok(!(await files(join(root, 'a/b'))).includes(join(parse(root).root, '.mcp.json')));
});
