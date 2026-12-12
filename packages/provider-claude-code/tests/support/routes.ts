// ------------------------------------------------------------------------------------------------
//                routes.ts - Every documented route by which a credential reaches Claude Code (checklist 6)
// ------------------------------------------------------------------------------------------------
// Derived from Claude Code's sign-in variable list (src/node/credentialVariables.ts): each variable
// inherited from the environment, alone and beside an explicit API key; two ambient variables; each header-map variable's
// scheme token (an OTLP header map's too); the explicit apiKey option; an MCP header's scheme token; and a declared secret value.
// Short credentials (under 20 characters, one of 8 to 12) have routes of their own: a run D56 replaces
// in them can be shorter than the placeholder, so settling can grow a field. Every value here is an
// obviously fake credential.

import type { ClaudeCodeProviderOptions } from '@agen-ai/provider-claude-code/node';

import { CLAUDE_CODE_HEADER_MAP_VARIABLES, CLAUDE_CODE_OTEL_HEADER_VARIABLES, CLAUDE_CODE_SIGN_IN_VARIABLES } from '../../src/node/credentialVariables.js';

export const CREDENTIAL = 'sk-ant-api03-FAKE-PLANTED-credential-0000';
export const ORDINARY = 'ordinary-text-of-the-very-same-length-000';
export const PLACEHOLDER = '[REDACTED]';
export const OTHER_KEY = 'sk-ant-api03-FAKE-explicit-other-key-0000';

export interface CredentialRoute {
  readonly name: string;
  readonly options: (value: string) => Partial<ClaudeCodeProviderOptions>;
  /** The planted credential and its ordinary twin of the same length and shape, when not the 41-character key. */
  readonly credential?: readonly [value: string, ordinary: string];
}

export const credentialOf = (route: CredentialRoute): readonly [string, string] => route.credential ?? [CREDENTIAL, ORDINARY];

export const CREDENTIAL_ROUTES: readonly CredentialRoute[] = [
  ...CLAUDE_CODE_SIGN_IN_VARIABLES.flatMap((variable) => [
    { name: `inherited ${variable}`, options: (value: string) => ({ env: { [variable]: value } }) },
    { name: `inherited ${variable} beside an explicit apiKey`,
      options: (value: string) => ({ env: { [variable]: value }, credentials: { apiKey: OTHER_KEY } }) },
  ]),
  // Headers fail closed (checklist 6): a scheme token and a secret-named header are secrets; `X-Region` is configuration.
  ...CLAUDE_CODE_HEADER_MAP_VARIABLES.flatMap((variable) => [
    { name: `${variable} scheme token`, options: (value: string) => ({ env: { [variable]: `X-Region: us-east-1\nAuthorization: Bearer ${value}` } }) },
    { name: `${variable} x-goog-api-key`, options: (value: string) => ({ env: { [variable]: `X-Region: us-east-1\nx-goog-api-key: ${value}` } }) },
  ]),
  // The OTLP exporters' header maps: key pairs, a scheme token among them.
  ...CLAUDE_CODE_OTEL_HEADER_VARIABLES.map((variable) => ({ name: `${variable} scheme token`,
    options: (value: string) => ({ env: { [variable]: `x-region=us-east-1,Authorization=Bearer ${value}` } }) })),
  // Two of the ambient variables, learned at the literal rule's floor (D59).
  { name: 'inherited AWS_SECRET_ACCESS_KEY, an ambient variable', options: (value) => ({ env: { AWS_SECRET_ACCESS_KEY: value } }) },
  { name: 'inherited GITHUB_TOKEN, an ambient variable', options: (value) => ({ env: { GITHUB_TOKEN: value } }) },
  { name: 'apiKey option', options: (value) => ({ credentials: { apiKey: value } }) },
  { name: 'MCP header scheme token', options: (value) => ({
    mcpServers: { remote: { type: 'http', url: 'https://mcp.example.invalid', headers: { Authorization: `Bearer ${value}`, 'X-Region': 'us-east-1' } } },
  }) },
  // A header under a credential-term name, written literally or filled from Claude Code's environment.
  { name: 'MCP PRIVATE-TOKEN header', options: (value) => ({
    mcpServers: { remote: { type: 'http', url: 'https://mcp.example.invalid', headers: { 'PRIVATE-TOKEN': value, 'X-Region': 'us-east-1' } } },
  }) },
  { name: 'MCP PRIVATE-TOKEN header from the environment', options: (value) => ({
    env: { GITLAB_TOKEN: value },
    mcpServers: { remote: { type: 'http', url: 'https://mcp.example.invalid', headers: { 'PRIVATE-TOKEN': '${GITLAB_TOKEN}', 'X-Region': 'us-east-1' } } },
  }) },
  { name: 'declared extraSecretValues', options: (value) => ({
    extraSecretValues: [value], mcpServers: { local: { type: 'stdio', command: '/bin/true', env: { API_TOKEN: value, LOG_LEVEL: 'info' } } },
  }) },
];

export const SHORT_CREDENTIAL_ROUTES: readonly CredentialRoute[] = [
  { name: 'inherited AZURE_PASSWORD, an 8-character credential', credential: ['FAKE-8cq', 'PLAN-9xz'],
    options: (value) => ({ env: { AZURE_PASSWORD: value } }) },
  { name: 'apiKey option, a 12-character credential', credential: ['FAKE-0000-pw', 'PLAN-1111-xy'], options: (value) => ({ credentials: { apiKey: value } }) },
  { name: 'declared extraSecretValues, a 16-character credential', credential: ['tok-FAKE-0000-16', 'ord-PLAN-1111-27'],
    options: (value) => ({ extraSecretValues: [value] }) },
];

export type PlantLocation = 'start' | 'middle' | 'end';
export const LOCATIONS: readonly PlantLocation[] = ['start', 'middle', 'end'];
export const SPLITS = [1, 2, 3] as const;

export function placed(value: string, planted: string, location: PlantLocation): string {
  const middle = Math.floor(value.length / 2);
  return location === 'start' ? `${planted}${value}` : location === 'middle' ? `${value.slice(0, middle)}${planted}${value.slice(middle)}` : `${value}${planted}`;
}
