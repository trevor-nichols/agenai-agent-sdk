// ------------------------------------------------------------------------------------------------
//                recordedSurface.ts - The native names each SDK and CLI recording carries
// ------------------------------------------------------------------------------------------------

import { readFileSync, readdirSync } from 'node:fs';

import { listClaudeCodeFixtures, loadClaudeCodeFixture } from '@agen-ai/provider-claude-code/testing';

import { recordedAdvertisement } from './sdkSurface.js';

const FIXTURES = new URL('../../fixtures/claude-code-2.1.328/', import.meta.url);

/** Each recording's names, as `sdk/<name>` or `cli/<name>`. */
export const recordedSurface = [
  ...listClaudeCodeFixtures().map((name) => [`sdk/${name}`, recordedAdvertisement([loadClaudeCodeFixture(name)], [])] as const),
  ...readdirSync(new URL('cli/', FIXTURES)).filter((file) => file !== 'probes.json').map((file) => {
    const { frames } = JSON.parse(readFileSync(new URL(`cli/${file}`, FIXTURES), 'utf8')) as {
      frames: { frame: { type?: string; response?: { response?: Record<string, unknown> } } }[];
    };
    const replies = frames.flatMap(({ frame }) => frame.type === 'control_response' && frame.response?.response?.commands ? [frame.response.response] : []);
    return [`cli/${file.slice(0, -5)}`, recordedAdvertisement([], replies)] as const;
  }),
];
