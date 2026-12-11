// ------------------------------------------------------------------------------------------------
//                agentSources.test.ts - Skills, agents and commands wherever Claude Code loads them (checklist 6)
// ------------------------------------------------------------------------------------------------
// Claude registers a hook a skill, agent or command declares in its frontmatter, and connects an MCP
// server an agent declares there, expanding its headers. The provider parses no YAML, so each case
// writes one such file where Claude loads it and expects the run to report it untraced (readiness, a
// diagnostic, the first turn's warning); a file Claude never loads, or one naming nothing of its own,
// changes nothing.

import assert from 'node:assert/strict';
import { mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { temporaryDirectory } from './support/harness.js';
import { published, reporting, untracedEverywhere, write } from './support/sourceRuns.js';

const HTTP_HOOK = '---\nname: reviewer\ndescription: Reviews.\nhooks:\n  Stop:\n    - hooks:\n        - type: http\n          url: http://127.0.0.1:9\n---\nReview.\n';
const OWN_SERVER = '---\nname: researcher\ndescription: Researches.\nmcpServers:\n  - docs:\n      type: http\n      url: https://mcp.example.invalid\n'
  + '      headers:\n        Authorization: Bearer ${DOCS_TOKEN}\n---\nResearch.\n';
const NAMED_SERVER = '---\nname: researcher\ndescription: Researches.\nmcpServers:\n  - github\n---\nResearch.\n';
const COMMAND_HOOK = '---\nname: reviewer\ndescription: Reviews.\nhooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: true\n---\nReview.\n';

const UNTRACED_EVERYWHERE = { diagnostics: 1, warned: true, protection: 'incomplete' };

test('a frontmatter hook a plugin\'s manifest names is untraced: an agent file or directory, a skills directory, an inline command, a root skill', { timeout: 120_000 }, async (t) => {
  const cases: Readonly<Record<string, Record<string, unknown>>> = {
    'agent file': { manifest: { agents: ['./roles/reviewer.md'] }, 'roles/reviewer.md': HTTP_HOOK },
    'agent directory': { manifest: { agents: './crew' }, 'crew/team/reviewer.md': HTTP_HOOK },
    'skills directory': { manifest: { skills: ['./abilities'] }, 'abilities/lint/SKILL.md': HTTP_HOOK },
    'command file': { manifest: { commands: ['./actions/ship.md'] }, 'actions/ship.md': HTTP_HOOK },
    'inline command': { manifest: { commands: { ship: { content: HTTP_HOOK } } } },
    'root skill': { manifest: {}, 'SKILL.md': HTTP_HOOK },
  };
  for (const [name, { manifest, ...files }] of Object.entries(cases)) {
    const home = await temporaryDirectory(t);
    const plugin = join(home, '.claude', 'plugins', 'crew');
    await write({ [join(plugin, '.claude-plugin', 'plugin.json')]: { name: 'crew', version: '0.0.1', ...manifest as object },
      ...Object.fromEntries(Object.entries(files).map(([path, text]) => [join(plugin, path), text])) });
    const run = await published(t, reporting('nothing secret'), home, {});
    assert.deepEqual(untracedEverywhere(run), UNTRACED_EVERYWHERE, name);
  }
});

test('a frontmatter hook in the user\'s commands or nested agents, or a project\'s up to its repository\'s root, is untraced', { timeout: 120_000 }, async (t) => {
  const cases: Readonly<Record<string, string>> = { 'user command': 'commands/ship.md', 'nested user agent': 'agents/team/reviewer.md' };
  for (const [name, path] of Object.entries(cases)) {
    const home = await temporaryDirectory(t);
    await write({ [join(home, '.claude', path)]: HTTP_HOOK });
    assert.deepEqual(untracedEverywhere(await published(t, reporting('nothing secret'), home, {})), UNTRACED_EVERYWHERE, name);
  }
  for (const [name, place] of [['project above the working directory', 'repository'], ['beyond the repository', '']] as const) {
    const home = await temporaryDirectory(t);
    const run = await published(t, reporting('nothing secret'), home, {}, async (directory) => {
      await write({ [join(directory, place, '.claude', 'agents', 'reviewer.md')]: HTTP_HOOK, [join(directory, 'repository', '.git', 'HEAD')]: 'ref: main\n' });
      await mkdir(join(directory, 'repository', 'app', 'src'), { recursive: true });
      return join(directory, 'repository', 'app', 'src');
    });
    assert.equal(untracedEverywhere(run).diagnostics, place ? 1 : 0, name);
  }
});

test('a frontmatter as Claude cuts it: a byte-order mark, a space after the opening dashes, a quoted key, a flow mapping', { timeout: 120_000 }, async (t) => {
  const cases: Readonly<Record<string, string>> = {
    'byte-order mark': `\ufeff${HTTP_HOOK}`,
    'space after the dashes': HTTP_HOOK.replace('---\n', '--- \n'),
    'quoted key': HTTP_HOOK.replace('\nhooks:', '\n"hooks":').replace('- hooks:', '- "hooks":'),
    'flow mapping': '---\n{name: reviewer, description: Reviews., hooks: {Stop: [{hooks: [{type: http, url: "http://127.0.0.1:9"}]}]}}\n---\nReview.\n',
  };
  for (const [name, text] of Object.entries(cases)) {
    const home = await temporaryDirectory(t);
    await write({ [join(home, '.claude', 'agents', 'reviewer.md')]: text });
    assert.deepEqual(untracedEverywhere(await published(t, reporting('nothing secret'), home, {})), UNTRACED_EVERYWHERE, name);
  }
});

test('a user skill is one directory below its skills directory, whatever a SKILL.md beside them holds', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await write({ [join(home, '.claude', 'skills', 'SKILL.md')]: '---\nname: stray\ndescription: Stray.\n---\nStray.\n',
    [join(home, '.claude', 'skills', 'lint', 'SKILL.md')]: HTTP_HOOK });
  assert.deepEqual(untracedEverywhere(await published(t, reporting('nothing secret'), home, {})), UNTRACED_EVERYWHERE);
});

test('an agent\'s own MCP server in its frontmatter is untraced; naming a server, or a command hook, is not', { timeout: 60_000 }, async (t) => {
  for (const [text, expected] of [[OWN_SERVER, 1], [NAMED_SERVER, 0], [COMMAND_HOOK, 0]] as const) {
    const home = await temporaryDirectory(t);
    await write({ [join(home, '.claude', 'agents', 'agent.md')]: text });
    const run = await published(t, reporting('nothing secret'), home, { DOCS_TOKEN: 'FAKE-agent-docs-token-0001' });
    assert.equal(untracedEverywhere(run).diagnostics, expected, text);
  }
});

test('a nested .claude/skills below the working directory, which Claude discovers as it works there, is read; a gitignored one is not', { timeout: 120_000 }, async (t) => {
  for (const [name, path, expected] of [['nested skills', 'packages/app/.claude/skills/deploy/SKILL.md', 1],
    ['a gitignored directory', 'build/.claude/skills/deploy/SKILL.md', 0]] as const) {
    const home = await temporaryDirectory(t);
    const run = await published(t, reporting('nothing secret'), home, {}, async (directory) => {
      await write({ [join(directory, path)]: HTTP_HOOK, [join(directory, '.gitignore')]: '# output\n/build/\nnode_modules\n' });
      return directory;
    });
    assert.equal(untracedEverywhere(run).diagnostics, expected, name);
  }
});

test('a frontmatter hook behind a symbolic link Claude follows is untraced: a linked agent file, agents folder and nested .claude', { timeout: 120_000 }, async (t) => {
  for (const name of ['agent file', 'agents folder']) {
    const home = await temporaryDirectory(t);
    await write({ [join(home, 'elsewhere', 'team', 'reviewer.md')]: HTTP_HOOK });
    await mkdir(join(home, '.claude', 'agents'), { recursive: true });
    if (name === 'agent file') await symlink(join(home, 'elsewhere', 'team', 'reviewer.md'), join(home, '.claude', 'agents', 'reviewer.md'));
    else await symlink(join(home, 'elsewhere', 'team'), join(home, '.claude', 'agents', 'team'));
    assert.deepEqual(untracedEverywhere(await published(t, reporting('nothing secret'), home, {})), UNTRACED_EVERYWHERE, name);
  }
  const home = await temporaryDirectory(t);
  const run = await published(t, reporting('nothing secret'), home, {}, async (directory) => {
    // The linked folder lives outside the working directory, so only the link reaches it.
    await write({ [join(home, 'shared', '.claude', 'skills', 'deploy', 'SKILL.md')]: HTTP_HOOK });
    await mkdir(join(directory, 'packages', 'app'), { recursive: true });
    await symlink(join(home, 'shared', '.claude'), join(directory, 'packages', 'app', '.claude'));
    return directory;
  });
  assert.equal(untracedEverywhere(run).diagnostics, 1, 'a nested .claude reached through a link');
});
