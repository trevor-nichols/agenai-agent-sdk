// ------------------------------------------------------------------------------------------------
//                workspace.ts - Throwaway spike home and workspace - Dependencies: Node.js
// ------------------------------------------------------------------------------------------------

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Options } from '@anthropic-ai/claude-agent-sdk';

export const SPIKE_ROOT = '/tmp/nhf-claude-spike';
export const RAW_ROOT = path.join(SPIKE_ROOT, 'raw');
export const HOME = path.join(SPIKE_ROOT, 'home');
const SCRIPTS = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const MCP_SERVER = path.join(SCRIPTS, 'spike-mcp-server.mjs');
export const TEE = path.join(SCRIPTS, 'claude-tee.mjs');

const REVIEWER = `---
name: reviewer
description: Reviews one file and reports a single sentence. Use when asked to review a file.
tools: Bash, Read, Agent
model: haiku
---
You review files. First run \`wc -c <file>\` with Bash. If asked to delegate, use the Agent tool with
subagent_type Explore. Answer in one sentence.
`;

export function createWorkspace(name: string): string {
  mkdirSync(RAW_ROOT, { recursive: true });
  mkdirSync(HOME, { recursive: true });
  const workspace = path.join(SPIKE_ROOT, 'workspaces', name);
  rmSync(workspace, { recursive: true, force: true });
  mkdirSync(path.join(workspace, '.claude', 'agents'), { recursive: true });
  writeFileSync(path.join(workspace, 'CLAUDE.md'), 'This is a recording workspace. Keep every answer short.\n');
  writeFileSync(path.join(workspace, '.claude', 'agents', 'reviewer.md'), REVIEWER);
  writeFileSync(path.join(workspace, '.claude', 'settings.json'), `${JSON.stringify({
    permissions: { ask: ['Bash(echo ask-rule-check)'] },
    enableAllProjectMcpServers: true,
    hooks: {
      PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo post-tool-hook' }] }],
      SessionStart: [{ hooks: [{ type: 'command', command: 'echo session-start-hook' }] }],
    },
  }, null, 2)}\n`);
  writeFileSync(path.join(workspace, '.mcp.json'), `${JSON.stringify({
    mcpServers: { 'spike-echo': { command: process.execPath, args: [MCP_SERVER] } },
  }, null, 2)}\n`);
  writeFileSync(path.join(workspace, 'sample.txt'), 'one\ntwo\nthree\n');
  return workspace;
}

export function baseOptions(cwd: string, extra: Partial<Options> = {}): Options {
  return {
    cwd,
    tools: { type: 'preset', preset: 'claude_code' },
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    permissionMode: 'default',
    model: 'haiku',
    forwardSubagentText: true,
    includePartialMessages: true,
    includeHookEvents: true,
    maxBudgetUsd: 0.75,
    env: { ...process.env, HOME, TMPDIR: process.env.TMPDIR ?? '/tmp' } as Record<string, string>,
    ...extra,
  };
}

export function teeOptions(name: string, target: string, killAfter?: number, killOn?: string): Partial<Options> {
  return {
    pathToClaudeCodeExecutable: TEE,
    env: {
      ...process.env, HOME, TMPDIR: process.env.TMPDIR ?? '/tmp',
      CLAUDE_TEE_TARGET: target, CLAUDE_TEE_LOG: path.join(RAW_ROOT, `${name}.cli.jsonl`),
      ...(killAfter ? { CLAUDE_TEE_KILL_AFTER: String(killAfter) } : {}),
      ...(killOn ? { CLAUDE_TEE_KILL_ON: killOn } : {}),
    } as Record<string, string>,
  };
}
