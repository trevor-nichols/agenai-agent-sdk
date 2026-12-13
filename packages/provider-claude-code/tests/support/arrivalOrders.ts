// ------------------------------------------------------------------------------------------------
//                arrivalOrders.ts - One report read driven through any order of its arrivals, released after any step
// ------------------------------------------------------------------------------------------------
// The status reply (S), the settings reply (T) and a completed file read (F) arrive in some order; the process's stderr, held
// from the start, is released after any one of them. The session's own reader, its process reporter and its guard are driven
// directly (recordedRead.ts), each file pass held at its barrier until an F: no session can hold a file read back, and a release
// between two arrivals needs that. Each value of the fixture names the arrivals that decide it; a release shows the line exactly
// as Claude wrote it but for the placeholder in place of each value whose arrivals have all come.

import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { PLACEHOLDER, writeFiles } from './ambientTurns.js';
import { temporaryDirectory } from './harness.js';
import { recordedRead, type Released } from './recordedRead.js';

/** The status reply, the settings reply, a file pass of the report read, and (in a session) the read before Claude starts. */
export type Arrival = 'S' | 'T' | 'F' | 'P';

/**
 * Each value Claude may print, and the sets of arrivals that decide it (any one, all of its arrivals come). The report read's file
 * pass before the settings reply leaves the settings files' layers to it; the read before Claude starts takes them as they are.
 */
export const VALUES = {
  /** A report-only server's literal Authorization: only the status reply carries it. */
  status: { text: 'test-value-0120-status-header', decidedBy: [['S']] },
  /** A plugin's sensitive option: its manifest (a file) says it is sensitive, and only the status reply resolves it. */
  option: { text: 'test-value-0121-option', decidedBy: [['S', 'F'], ['S', 'P']] },
  /** A settings env credential, the reply's, and its escaped spelling in the settings file. */
  env: { text: 'test-value-0122-env', decidedBy: [['T'], ['P']] },
  envSpelling: { text: 'test-value-0122\\u002denv', decidedBy: [['T', 'F'], ['P']] },
  /** An effective HTTP hook's literal header, and its escaped spelling in the settings file. */
  hook: { text: 'test-value-0123-hook', decidedBy: [['T'], ['P']] },
  hookSpelling: { text: 'test-value-0123\\u002dhook', decidedBy: [['T', 'F'], ['P']] },
  /** A managed server's literal header, which the status list leaves out and managed policy's file defines, and its spelling there. */
  managed: { text: 'test-value-0124-managed', decidedBy: [['T'], ['F'], ['P']] },
  managedSpelling: { text: 'test-value-0124\\u002dmanaged', decidedBy: [['F'], ['P']] },
  /** A managed header naming `PROJECT_REGION`, whose launch value the global configuration overrides with a credential. */
  region: { text: 'test-value-0130-region', decidedBy: [['T', 'F'], ['T', 'P']] },
  /** The global configuration's own env credential: only a file read finds it. */
  file: { text: 'test-value-0125-file-only', decidedBy: [['F'], ['P']] },
} as const satisfies Record<string, { text: string; decidedBy: readonly (readonly Arrival[])[] }>;

/**
 * Ordinary text the configuration holds, which no arrival may mask: an ordinary plugin option, a traced server's ordinary header,
 * and the launch value the global configuration overrides.
 */
export const CONTROLS = ['westward', 'platform', 'northwest'] as const;

/** Written in the files as JSON text, the escapes spelled as the file spells them. */
export const SETTINGS_FILE = `{ "env": { "API_TOKEN": "${VALUES.envSpelling.text}" },
  "hooks": { "Stop": [{ "hooks": [{ "type": "http", "url": "https://hooks.example.invalid/stop",
    "headers": { "Authorization": "Bearer ${VALUES.hookSpelling.text}" } }] }] } }`;
export const MANAGED_FILE = `{ "managedMcpServers": { "corp": { "type": "http", "url": "https://corp.example.invalid/mcp",
  "headers": { "Authorization": "Bearer ${VALUES.managedSpelling.text}" } } } }`;
/** A traced server, which the status reply also reports: its definition says `X-Team` is ordinary. */
const TEAM = { type: 'http', url: 'https://team.example.invalid/mcp', headers: { Authorization: 'Bearer test-value-0128-team', 'X-Team': 'platform' } };
export const GLOBAL_FILE = { env: { FILE_ONLY_TOKEN: VALUES.file.text, PROJECT_REGION: VALUES.region.text }, mcpServers: { team: TEAM } };
/** A plugin whose manifest declares `LABEL`, sensitive or not, filled into its server's argument. */
export const plugin = (name: string, sensitive: boolean) => ({ name, userConfig: { LABEL: { type: 'string', title: 'Label', description: 'A label',
  ...(sensitive ? { sensitive: true } : {}) } }, mcpServers: { svc: { command: `/bin/${name}-mcp`, args: ['--label=${user_config.LABEL}'] } } });

/** The line Claude writes to stderr before anything arrives: every value as it would print it, and the controls. */
export const LINE = `startup: ${Object.values(VALUES).map((value) => value.text).join(' ')} | ${CONTROLS.join(' ')} end\n`;

/** The settings reply: the env value, the hook and the managed server, with no `sources`. */
export const SETTINGS = { effective: { env: { API_TOKEN: VALUES.env.text },
  hooks: { Stop: [{ hooks: [{ type: 'http', url: 'https://hooks.example.invalid/stop', headers: { Authorization: `Bearer ${VALUES.hook.text}` } }] }] },
  managedMcpServers: { corp: { type: 'http', url: 'https://corp.example.invalid/mcp', headers: { Authorization: `Bearer ${VALUES.managed.text}` } },
    region: { type: 'http', url: 'https://region.example.invalid/mcp', headers: { Authorization: 'Bearer ${PROJECT_REGION}' } } } } };

/** The status reply: a report-only server, and both plugins' servers with their options resolved; the managed server left out. */
export const STATUS = [
  { name: 'svc', status: 'failed', transport: 'http', scope: 'local', source: 'local',
    config: { type: 'http', url: 'https://svc.example.invalid/mcp', headers: { Authorization: `Bearer ${VALUES.status.text}` } } },
  { name: 'team', status: 'failed', transport: 'http', scope: 'user', source: 'user', config: TEAM },
  { name: 'plugin:vault:svc', status: 'connected', transport: 'stdio', scope: 'dynamic', source: 'plugin',
    config: { type: 'stdio', command: '/bin/vault-mcp', args: [`--label=${VALUES.option.text}`] } },
  { name: 'plugin:atlas:svc', status: 'connected', transport: 'stdio', scope: 'dynamic', source: 'plugin',
    config: { type: 'stdio', command: '/bin/atlas-mcp', args: ['--label=westward'] } },
];

/** A read's replies and files other than the fixture's: the status servers, the settings reply, more files, Claude's init plugins. */
export type ArrivalOptions = Readonly<{ status?: readonly unknown[]; settings?: (home: string) => unknown; files?: (home: string) => Record<string, unknown>;
  plugins?: boolean; env?: Readonly<Record<string, string>> }>;

/** The fixture's files in `home`, with `files`'s. */
export const fixture = (home: string, files: Record<string, unknown> = {}) => writeFiles(home, { '.claude/settings.json': SETTINGS_FILE,
  '.claude/.claude.json': GLOBAL_FILE, 'managed/managed-settings.json': MANAGED_FILE, 'work/README.md': 'The session\'s folder.\n',
  'plugins/vault/.claude-plugin/plugin.json': plugin('vault', true), 'plugins/atlas/.claude-plugin/plugin.json': plugin('atlas', false), ...files });

/** The read's context in `home`: Claude's environment, its folder, and (`plugins`) the two plugins its init names. */
export const readContext = (home: string, plugins = true, env: Readonly<Record<string, string>> = {}) => ({
  env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(home, 'managed'), PROJECT_REGION: 'northwest', ...env },
  cwd: join(home, 'work'), plugins: plugins ? [['vault', join(home, 'plugins', 'vault')], ['atlas', join(home, 'plugins', 'atlas')]] as const : [] });

/**
 * One read: the files, then `order`'s arrivals in turn, the hold released after the first `releaseAfter` of them. `F` lets every
 * file pass started so far run, and waits for them and what they set off to end; a pass started later waits for the next `F`,
 * so nothing read from the files arrives unless an `F` has. A reply comes at once. The release follows the last arrival.
 */
export async function arrive(t: TestContext, order: readonly Exclude<Arrival, 'P'>[], releaseAfter: number, options: ArrivalOptions = {}): Promise<Released> {
  const { status = STATUS, settings = () => SETTINGS, files = () => ({}), plugins = true, env = {} } = options;
  const home = await temporaryDirectory(t);
  await fixture(home, files(home));
  const read = recordedRead(t, readContext(home, plugins, env));
  read.start();
  read.stderr(LINE);
  for (const arrival of order.slice(0, releaseAfter)) {
    if (arrival === 'F') await read.files();
    else if (arrival === 'S') await read.status(status);
    else await read.settings(settings(home));
  }
  return read.release();
}

/** The values whose arrivals have all come among `arrived`. */
export const decided = (arrived: readonly Arrival[]) => Object.values(VALUES)
  .filter((value) => value.decidedBy.some((arrivals: readonly Arrival[]) => arrivals.every((needed) => arrived.includes(needed)))).map((value) => value.text);

/** The line as a release after `arrived` shows it: each value they decide is the placeholder, everything else as Claude wrote it. */
export const released = (arrived: readonly Arrival[]) => decided(arrived).reduce((line, text) => line.split(text).join(PLACEHOLDER), LINE);
