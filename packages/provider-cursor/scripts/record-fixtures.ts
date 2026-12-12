// ------------------------------------------------------------------------------------------------
//                record-fixtures.ts - Capture sanitized Cursor SDK traffic
// ------------------------------------------------------------------------------------------------

import { appendFileSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Agent, Cursor, getDefaultSdkAuthPath, type AgentOptions, type SendOptions } from '@cursor/sdk';
import { createCursorCaptureSanitizer } from './capture-sanitization.js';
import { probeLive } from './probe-live.js';

const workspace = process.env.AGEN_AI_CURSOR_RECORD_WORKSPACE;
const destination = process.env.AGEN_AI_CURSOR_RECORD_FILE;
const apiKey = process.env.CURSOR_API_KEY;
if (!workspace || !destination || !apiKey) throw new Error('Missing recording inputs.');
delete process.env.CURSOR_API_KEY;

const start = performance.now();
let seq = 0;
const sanitize = createCursorCaptureSanitizer({ apiKey, workspace, ...(process.env.HOME ? { home: process.env.HOME } : {}) });

function record(source: string, payload: unknown): void {
  const encoded = JSON.stringify({ seq: ++seq, atMs: Math.round(performance.now() - start), source, payload }, sanitize);
  appendFileSync(destination!, `${encoded}\n`, { mode: 0o600 });
}

const cursor = join(workspace, '.cursor');
await mkdir(join(cursor, 'agents'), { recursive: true });
await mkdir(join(cursor, 'rules'), { recursive: true });
await writeFile(join(cursor, 'rules', 'brief.mdc'), '---\nalwaysApply: true\n---\nUse a brief final response.\n');
await writeFile(join(cursor, 'agents', 'reviewer.md'), '---\nname: reviewer\ndescription: Reads the fixture and reports its color\n---\nRead input.txt and report its color. Do nothing else.\n');
await writeFile(join(workspace, 'input.txt'), 'blue\n');

const version = JSON.parse(readFileSync(new URL('../../package.json', import.meta.resolve('@cursor/sdk')), 'utf8')).version;
record('return', { version, authPath: getDefaultSdkAuthPath() });
try {
  record('return', { auth: await Cursor.auth.status() });
  try {
    record('return', { models: await Cursor.models.list({ apiKey }) });
  } catch (error) {
    record('error', error);
  }
  const options: AgentOptions = {
    apiKey,
    model: { id: process.env.AGEN_AI_LIVE_SMOKE_MODEL ?? 'composer-2.5' },
    local: { cwd: workspace, settingSources: ['project', 'user', 'team', 'mdm', 'plugins'] },
  };
  if (process.env.AGEN_AI_CURSOR_RECORD_EXTENDED === '1') {
    await probeLive(workspace, options, record);
  } else {
    const handlers: SendOptions = { onDelta: ({ update }) => record('delta', update), onStep: ({ step }) => record('step', step) };
    const agent = await Agent.create(options);
    try {
      record('action', { action: 'send', agentId: agent.agentId });
      const run = await agent.send(
        'Use native tools: read input.txt, run shell printf "cursor-smoke\\n", edit input.txt to green, write output.txt with "green", and invoke the project reviewer subagent to confirm the new color. Then reply briefly.',
        handlers,
      );
      for await (const message of run.stream()) record('message', message);
      record('return', { run: await run.wait() });
      if (run.steer) record('return', { afterCompletionSteer: await run.steer('Next turn only.') });
      record('action', { action: 'summarize' });
      const summary = await agent.summarize();
      for await (const message of summary.stream()) record('message', message);
      record('return', { summary: await summary.wait() });
    } finally {
      await agent[Symbol.asyncDispose]();
    }
    const resumed = await Agent.resume(agent.agentId, options);
    try {
      record('action', { action: 'resume', agentId: resumed.agentId });
      const plan = await resumed.send('In plan mode use CreatePlan to propose a single step to check output.txt.', { ...handlers, mode: 'plan' });
      for await (const message of plan.stream()) record('message', message);
      record('return', { plan: await plan.wait() });
    } finally {
      await resumed[Symbol.asyncDispose]();
    }
  }
} catch (error) {
  record('error', error);
  process.exitCode = 1;
}
