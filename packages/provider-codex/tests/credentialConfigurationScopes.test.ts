// ------------------------------------------------------------------------------------------------
//                credentialConfigurationScopes.test.ts - A credential only a session's own configuration names is known before that session publishes - Dependencies: displayPlanting, plantedTurns
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION } from '../src/testing/index.js';
import { ORDINARY_VALUES, PLANTED_CREDENTIALS, plantedIn, withPlantingInstance } from './support/displayPlanting.js';
import { playTurn, plantings } from './support/plantedTurns.js';

const SESSION_DIRECTORY = 'project-with-its-own-mcp-server';
const RECORDED = CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead as unknown as { config: Record<string, unknown> };
const CREDENTIAL = PLANTED_CREDENTIALS.bearerVariable;
const ORDINARY = ORDINARY_VALUES[0]!.slice(0, CREDENTIAL.length);

/** Codex's `config/read`: the session's project layer adds an MCP server whose bearer token is `SYNTHETIC_MCP_TOKEN`. */
const configRead = (request: { id: unknown; params?: unknown }): CodexAppServerInboundMessage => {
  const cwd = (request.params as { cwd?: unknown } | undefined)?.cwd;
  const projectLayer = typeof cwd === 'string' && cwd.endsWith(SESSION_DIRECTORY)
    ? { mcp_servers: { project: { url: 'https://mcp.example.com/mcp', bearer_token_env_var: 'SYNTHETIC_MCP_TOKEN' } } }
    : {};
  return { id: request.id, result: { ...RECORDED, config: { ...RECORDED.config, ...projectLayer } } } as CodexAppServerInboundMessage;
};

/** What a session in the project directory publishes when Codex's agent message carries `value`, read first thing. */
async function publishedWith(value: string): Promise<string> {
  const planting = plantings(value, 'whole', 'end').find((candidate) => candidate.name.includes('item/agentMessage/delta params.delta'))!;
  return withPlantingInstance({ turnsByPrompt: { planted: planting.turn }, answers: { 'config/read': configRead } }, async (codex) => {
    const workingDirectory = join(codex.workingDirectory, SESSION_DIRECTORY);
    await mkdir(workingDirectory);
    const played = await playTurn({ ...codex, workingDirectory: await realpath(workingDirectory) }, 'planted');
    assert.equal(played.failure, undefined);
    assert.deepEqual(plantedIn(played.published), []);
    return JSON.stringify(played.published);
  });
}

test("a credential only the session directory's own configuration names is replaced in that session's first output", async () => {
  const [credential, ordinary] = await Promise.all([publishedWith(CREDENTIAL), publishedWith(ORDINARY)]);
  const placeholders = (published: string) => published.split('[REDACTED]').length - 1;
  assert.equal(credential.includes(CREDENTIAL), false);
  assert.equal(ordinary.includes(ORDINARY), true);
  assert.equal(placeholders(credential), placeholders(ordinary) + 1);
});
