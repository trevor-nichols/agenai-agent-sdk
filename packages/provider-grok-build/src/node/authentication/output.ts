// ------------------------------------------------------------------------------------------------
//                output.ts - Parse the native sign-in interaction without retaining CLI transcripts
// ------------------------------------------------------------------------------------------------

import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';

import type { AgentAuthenticationInteraction } from '@agen-ai/agent-runtime';

const MAXIMUM_LINE_LENGTH = 4_096;
const USER_CODE = /^[A-Za-z0-9]{4,12}(?:-[A-Za-z0-9]{3,12}){0,3}$/u;
const CODE_LABEL = /^(?:then enter this code|enter (?:this |the )?(?:user )?code|confirm this code in your browser|user code|code):\s*/iu;
const LOGIN_URL_LABEL = /^(?:to sign in, open this url in your browser|open this url(?: in your browser)?(?: to (?:sign in|approve))?|verification url):\s*/iu;

export function createLineReader(onLine: (line: string) => void) {
  const decoder = new StringDecoder('utf8');
  let tail = '';
  let oversized = false;

  const append = (part: string) => {
    if (oversized) return;
    if (tail.length + part.length > MAXIMUM_LINE_LENGTH) {
      tail = '';
      oversized = true;
    } else tail += part;
  };
  const emit = () => {
    if (!oversized && tail.length > 0) onLine(stripVTControlCharacters(tail).trim());
    tail = '';
    oversized = false;
  };
  const accept = (value: string) => {
    const lines = value.split(/\r\n|[\n\r]/u);
    for (const line of lines.slice(0, -1)) {
      append(line);
      emit();
    }
    append(lines.at(-1) ?? '');
  };
  return {
    write: (chunk: Uint8Array) => accept(decoder.write(chunk)),
    finish: () => {
      accept(decoder.end());
      emit();
    },
    clear() {
      decoder.end();
      tail = '';
      oversized = false;
    },
  };
}

type LoginInteraction = Extract<AgentAuthenticationInteraction, { kind: 'browser' | 'device_code' }>;

function readHttpsUrl(value: string): string | undefined {
  const candidate = /^(https:\/\/[^\s<>"'\p{Cc}]+)/iu.exec(value)?.[1];
  if (candidate === undefined || candidate.length > 2_048) return undefined;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '') return candidate;
  } catch {
    // Keep reading for Grok's valid login URL.
  }
  return undefined;
}

export function createLoginOutput(flow: LoginInteraction['kind']) {
  const interaction = Promise.withResolvers<LoginInteraction>();
  let url: string | undefined;
  let code: string | undefined;
  let published = false;

  const reader = () => {
    let next: 'url' | 'code' | undefined;
    return createLineReader((line) => {
      if (published || line === '') return;
      const value = line.replace(LOGIN_URL_LABEL, '');
      const loginCode = line.replace(CODE_LABEL, '');
      if (next === 'url' || value !== line || line.startsWith('https://')) {
        url ??= readHttpsUrl(value);
      }
      if (flow === 'device_code' && (next === 'code' || loginCode !== line) && USER_CODE.test(loginCode)) {
        code ??= loginCode;
      }
      next = value === '' ? 'url' : loginCode === '' ? 'code' : undefined;

      if (url === undefined) return;
      if (flow === 'browser') {
        published = true;
        interaction.resolve({ kind: 'browser', url });
      } else if (code !== undefined) {
        published = true;
        interaction.resolve({ kind: 'device_code', verificationUrl: url, userCode: code });
      }
    });
  };
  const stdout = reader();
  const stderr = reader();
  const consume = (stream: typeof stdout, chunk: Uint8Array) => {
    if (published) return;
    stream.write(chunk);
    if (!published) return;
    stdout.clear();
    stderr.clear();
  };
  return {
    interaction: interaction.promise,
    stdout: (chunk: Uint8Array) => consume(stdout, chunk),
    stderr: (chunk: Uint8Array) => consume(stderr, chunk),
    finish: () => { stdout.finish(); stderr.finish(); },
  };
}
