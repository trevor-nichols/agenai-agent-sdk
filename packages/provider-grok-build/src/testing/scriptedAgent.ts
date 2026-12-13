// ------------------------------------------------------------------------------------------------
//                scriptedAgent.ts - Executable Grok Build ACP replay - Dependencies: Node.js
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { connectScriptedGrokBuildPeer } from './peer.js';
import {
  readGrokBuildFixture, replayGrokBuildTurn,
  type GrokBuildJson, type GrokBuildRecordedStep,
} from './recordings.js';

function runScriptedAgent(recording: string, version: string, args: readonly string[]) {
  if (args[0] === '--version') {
    process.stdout.write(`grok ${version} (2fe3608f7398) [stable]\n`);
    return;
  }
  if (args[0] === '--help') {
    process.stdout.write('  --permission-mode <MODE> [possible values: default, auto, acceptEdits, dontAsk, bypassPermissions, plan]\n');
    return;
  }
  if (args[0] === 'models') {
    process.stdout.write(process.env.GROK_SCRIPTED_MODELS_STATUS === 'signed-out'
      ? 'You are not authenticated.\n' : 'You are logged in as Scripted Grok account.\n');
    return;
  }
  if (args[0] === 'login') {
    const url = 'https://grok.example/device';
    process.stdout.write(args[1] === '--device-auth'
      ? `To sign in, open this URL in your browser:\n${url}\nThen enter this code:\nFAKE-0001\nWaiting for authorization...\n`
      : `Open this URL to sign in:\n${url}\n`);
    setInterval(() => {}, 10_000);
    return;
  }
  if (args.at(-2) !== 'agent' || args.at(-1) !== 'stdio') {
    throw new Error('Expected Grok Build agent stdio.');
  }
  const cwd = process.cwd();
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const main = readGrokBuildFixture<{ turn: GrokBuildRecordedStep[] }>(`${recording}.json`, cwd);
  const compact = readGrokBuildFixture<{ turn: GrokBuildRecordedStep[] }>('v1.0.88/compact.json', cwd);
  const close = connectScriptedGrokBuildPeer({
    input: process.stdin,
    output: process.stdout,
    launch: { command: process.argv[1] ?? 'grok', args, cwd, env },
    script: {
      initialize(recorded) {
        return { ...recorded, _meta: { ...recorded._meta as Record<string, GrokBuildJson>, agentVersion: version } };
      },
      onPrompt(turn) {
        const params = turn.prompt.params as { prompt?: { text?: string }[] };
        const steps = params.prompt?.[0]?.text === '/compact' ? compact.turn : main.turn;
        return replayGrokBuildTurn(turn, steps, (request, answer) => {
          if (!recording.endsWith('/shell-permission-and-question')) return;
          if (request.method === 'session/request_permission') {
            assert.deepEqual(answer.result, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
          }
          if (request.method === '_x.ai/ask_user_question') {
            assert.deepEqual(answer.result, { outcome: 'accepted', answers: { 'Which color do you prefer?': ['red'] } });
          }
        });
      },
    },
    onError(error) {
      close();
      process.stdin.destroy();
      process.stderr.write(`Scripted Grok Build failed: ${error instanceof Error ? error.message : 'invalid ACP traffic'}\n`);
      process.exitCode = 1;
    },
  });
}

const [recording, version, ...args] = process.argv.slice(2);
if (!recording || !version) throw new Error('A Grok Build recording and version are required.');
runScriptedAgent(recording, version, args);
