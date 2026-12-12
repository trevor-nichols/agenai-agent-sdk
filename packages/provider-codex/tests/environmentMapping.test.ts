// ------------------------------------------------------------------------------------------------
//                environmentMapping.test.ts - Native environment rows to portable descriptors - Dependencies: environment/mapping, environment/native
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentEnvironmentId, parseAgentEnvironmentSnapshot, parseAgentProviderKey } from '@agen-ai/agent-protocol';
import { createRedactingDisplayPolicy } from '@agen-ai/provider-kit/node';

import { createCodexDisplay, withCodexDisplay } from '../src/node/displayText.js';
import { mapCodexInstalledApp, mapCodexMcpServer, mapCodexPlugin, mapCodexSkill } from '../src/node/environment/mapping.js';
import {
  CodexInstalledAppsSchema,
  CodexMcpPageSchema,
  CodexSkillsResponseSchema,
  parseCodexEnvironmentResponse,
} from '../src/node/environment/native.js';

const environmentId = parseAgentEnvironmentId('environment-a');
const base = { environmentId, revision: 1 };
const skill = {
  name: 'review-package:review', description: 'Review the change.',
  path: '/managed/cache/review/SKILL.md', scope: 'user' as const,
  enabled: true, pluginId: 'review-package@approved',
};
const plugin = {
  summary: { id: 'review-package@approved', name: 'Review package', installed: true, enabled: true, localVersion: '1.0.0' },
  skills: [{ name: skill.name, path: '/managed/source/review/SKILL.md', enabled: true }],
  hooks: [{ key: 'private-hook-id', eventName: 'SessionStart' }], apps: [], appTemplates: [], mcpServers: [],
};

test('Codex environment keeps effective namespaced identities and package-source paths private', () => {
  const extension = mapCodexPlugin({ ...base, plugin, content: [] });
  const content = mapCodexSkill({ ...base, skill, invocationQualified: true, extension });
  const linked = mapCodexPlugin({ ...base, plugin, content: [content] });
  assert.equal(content.name, skill.name);
  assert.equal(content.invocation, 'user_only');
  assert.equal(linked.components[0]?.kind, 'skill');
  assert.deepEqual(linked.components[0] && 'target' in linked.components[0] ? linked.components[0].target : undefined,
    { domain: 'content', id: content.contentId, revision: 1, catalogRevision: 1 });
  assert.deepEqual(linked.components[1], { kind: 'hook', name: 'SessionStart' });
  const serialized = JSON.stringify({ content, linked });
  for (const privateValue of [skill.path, plugin.skills[0]!.path, plugin.summary.id, 'private-hook-id']) {
    assert.equal(serialized.includes(privateValue), false);
  }
  const other = mapCodexSkill({ ...base, environmentId: parseAgentEnvironmentId('environment-b'), skill, invocationQualified: true });
  assert.notEqual(other.contentId, content.contentId);
});

test('disabled and unqualified skills do not acquire invocation authority from registration', () => {
  const disabled = mapCodexSkill({ ...base, skill: { ...skill, enabled: false }, invocationQualified: true });
  assert.equal(disabled.invocation, 'unavailable');
  assert.deepEqual(disabled.modelCallability, { kind: 'known', value: false });
  const unqualified = mapCodexSkill({ ...base, skill, invocationQualified: false });
  assert.equal(unqualified.invocation, 'unknown');
  assert.deepEqual(unqualified.modelCallability, { kind: 'unknown' });
});

test('installed App callability comes only from committed runtime state, never directory metadata', () => {
  const app = mapCodexInstalledApp({ ...base,
    app: { id: 'native-app-id', enabled: true, callable: false, runtimeName: 'Runtime App' },
    details: { name: 'Directory App', description: 'Metadata enrichment' },
  });
  assert.deepEqual(app.installation, { kind: 'known', value: true });
  assert.deepEqual(app.callability, { kind: 'known', value: false });
  assert.deepEqual(app.authentication, { kind: 'unknown' });
  assert.equal(app.tools, undefined);
  const disabled = mapCodexInstalledApp({ ...base, app: { id: 'x', enabled: false, callable: true } });
  assert.deepEqual(disabled.enablement, { kind: 'known', value: false });
  assert.deepEqual(disabled.callability, { kind: 'known', value: false });
  assert.equal(disabled.health, 'unavailable');
  assert.throws(() => parseCodexEnvironmentResponse(CodexInstalledAppsSchema, { apps: [{ id: 'directory', isAccessible: true }] }));
});

test('MCP null runtime status is not ready and tool schemas/resources stay private', () => {
  const parsed = parseCodexEnvironmentResponse(CodexMcpPageSchema, {
    data: [{ name: 'fixture', authStatus: 'unsupported', runtimeStatus: null,
      tools: { echo: { name: 'echo', inputSchema: { secret: 'private-schema' } } },
      resources: [{ name: 'Note', uri: 'file:///private/resource', mimeType: 'text/plain' }], resourceTemplates: [],
    }], nextCursor: null,
  });
  const observed = mapCodexMcpServer({ ...base, server: parsed.data[0]! });
  assert.equal(observed.status, 'unavailable');
  assert.equal(JSON.stringify(observed).includes('private'), false);
  const connected = mapCodexMcpServer({ ...base, server: { ...parsed.data[0]!, runtimeStatus: 'connected' } });
  assert.equal(connected.status, 'ready');
  parseAgentEnvironmentSnapshot({ schemaVersion: 1, ...base,
    content: { kind: 'unsupported', reasons: [] }, commands: { kind: 'unsupported', reasons: [] },
    extensions: { kind: 'unsupported', reasons: [] },
    integrations: { kind: 'available', extent: 'session', completeness: 'complete', reasons: [],
      catalog: { revision: 1, observedAt: '2026-09-08T00:00:00.000Z', integrations: [connected] } },
  });
});

test('native environment decoding rejects malformed or excessive observations before normalization', () => {
  assert.throws(() => parseCodexEnvironmentResponse(CodexSkillsResponseSchema, { data: [
    { cwd: '/a', skills: [skill], errors: [] }, { cwd: '/b', skills: [], errors: [] },
  ] }));
  const hostile = Object.create(null) as Record<string, unknown>;
  Object.defineProperty(hostile, 'data', { get() { throw new Error('accessor executed'); }, enumerable: true });
  assert.throws(() => parseCodexEnvironmentResponse(CodexSkillsResponseSchema, hostile), (error: unknown) => error instanceof Error && error.message !== 'accessor executed');
  assert.throws(() => parseCodexEnvironmentResponse(CodexSkillsResponseSchema, { data: [], private: 'x'.repeat(2 * 1024 * 1024) }));
});

test('environment metadata is shown as the display policy shows it', () => {
  const sensitive = { ...skill, name: 'token=private-value', description: 'https://example.invalid/?token=private' };
  const raw = mapCodexSkill({ ...base, skill: sensitive, invocationQualified: false });
  assert.equal(raw.name, 'token=private-value');
  assert.equal(raw.summary, 'https://example.invalid/?token=private');

  const policy = createRedactingDisplayPolicy();
  const redacted = withCodexDisplay(createCodexDisplay(policy),
    () => mapCodexSkill({ ...base, skill: sensitive, invocationQualified: false }));
  const shown = (value: string) => policy(value, { field: 'environment', kind: 'display', providerKey: parseAgentProviderKey('codex') });
  assert.equal(redacted.name, shown(sensitive.name));
  assert.equal(redacted.summary, shown(sensitive.description));
  assert.equal(JSON.stringify(redacted).includes('private'), false);
});
