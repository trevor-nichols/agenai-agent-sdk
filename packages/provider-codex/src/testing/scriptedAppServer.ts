// ------------------------------------------------------------------------------------------------
//                scriptedAppServer.ts - The scripted Codex as an executable: JSON-RPC lines on stdio
// ------------------------------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

import type { CodexAppServerOutboundMessage } from '../node/protocol.js';
import { createCodexScriptResponder } from './responder.js';
import type { CodexScript } from './script.js';

const [scriptPath] = process.argv.slice(2).filter((argument) => argument.endsWith('.json'));
const script = scriptPath ? JSON.parse(readFileSync(scriptPath, 'utf8')) as CodexScript : {};
const respond = createCodexScriptResponder(script);
createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  for (const answer of respond(JSON.parse(line) as CodexAppServerOutboundMessage)) {
    process.stdout.write(`${JSON.stringify(answer)}\n`);
  }
});
