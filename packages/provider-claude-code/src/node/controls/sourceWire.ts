// ------------------------------------------------------------------------------------------------
//                sourceWire.ts - Compare native source transports with the private Claude registration
// ------------------------------------------------------------------------------------------------

import { relative, resolve, sep, win32 } from 'node:path';
import { Writable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';

import type { AgentOutputSchema } from '@agen-ai/agent-protocol';
import { ControlError } from '@agen-ai/provider-kit';

import type { ClaudeCodeQueryOptions, ClaudeCodeSpawnedProcess } from '../sdk/contracts.js';
import type { ClaudeCodeControlRuntime } from './runtime.js';

interface ApprovedInitialization {
  readonly subtype: 'initialize';
  readonly forwardSubagentText: true;
  readonly jsonSchema?: AgentOutputSchema;
  readonly supportedDialogKinds?: readonly string[];
  readonly settings?: Record<string, unknown>;
  readonly mcpServers?: NonNullable<ClaudeCodeControlRuntime['approvedSources']>['mcpServers'];
  readonly plugins?: readonly { type: 'local'; path: string; skipMcpDiscovery: true }[];
}

/** Construct expected bytes from the frozen authorization before handing options to the SDK. */
export function inspectClaudeCodeSources(
  options: ClaudeCodeQueryOptions, control: ClaudeCodeControlRuntime | undefined, flags: Set<string>,
): ApprovedInitialization | undefined {
  const choice = control?.selection;
  const sources = control?.approvedSources;
  const phase = control ? 'open' : 'discover';
  const layers = choice?.settingSources ?? [];
  const servers = sources?.mcpServers ?? {};
  const plugins = sources?.plugins?.map(path => ({ type: 'local' as const, path, skipMcpDiscovery: true as const }));
  if (choice) {
    if (choice.strictMcpConfig !== true || (choice.mcpServers === 'registered') !== (Object.keys(servers).length > 0)
      || layers.length !== Object.keys(sources?.settingFiles ?? {}).length
      || layers.some(layer => !Object.hasOwn(sources?.settingFiles ?? {}, layer))) {
      throw new ControlError('mismatch', phase);
    }
    if ((choice.inlineSettings === 'registered') !== (sources?.settings !== undefined)) {
      throw new ControlError('mismatch', phase, 'inlineSettings');
    }
    for (const key of ['plugins', 'autoMemoryDirectory', 'plansDirectory'] as const) {
      if ((choice[key] === 'registered') !== (sources?.[key] !== undefined)) throw new ControlError('mismatch', phase, key);
    }
  }
  const settings: Record<string, unknown> = { ...sources?.settings };
  if (sources?.autoMemoryDirectory) settings.autoMemoryDirectory = sources.autoMemoryDirectory;
  if (sources?.plansDirectory !== undefined && control) {
    // Registration verifies the physical directory. Check the exact project-relative
    // spelling independently so a sibling, root or alternate separator cannot escape.
    const directory = relative(control.workingDirectory, sources.plansDirectory).split(sep).join('/');
    if (!directory || win32.isAbsolute(directory) || directory.includes('\\') || directory.split('/').includes('..')
      || resolve(control.workingDirectory, directory) !== sources.plansDirectory) {
      throw new ControlError('mismatch', phase, 'plansDirectory');
    }
    settings.plansDirectory = directory;
  }
  if (choice?.autoMemoryEnabled !== undefined) settings.autoMemoryEnabled = choice.autoMemoryEnabled;
  if (choice?.compaction !== undefined) settings.autoCompactEnabled = choice.compaction === 'auto';
  if (choice?.autoCompactWindow !== undefined) settings.autoCompactWindow = choice.autoCompactWindow;
  if (choice?.fastMode !== undefined) settings.fastMode = choice.fastMode;
  const settingsJson = choice?.sandbox || Object.keys(settings).length ? JSON.stringify(settings) : undefined;
  const settingsDelivery = choice?.settingsDelivery ?? 'argv';
  const mcpDelivery = choice?.mcpServersDelivery ?? 'argv';
  const initializeSettings = settingsDelivery === 'initialize';
  const initializeServers = mcpDelivery === 'initialize';
  if ((initializeSettings && !settingsJson) || (initializeServers && !Object.keys(servers).length)) {
    throw new ControlError('mismatch', phase);
  }
  const schema = control?.output?.schema;
  const outputFormat = schema && { type: 'json_schema', schema };
  if (!isDeepStrictEqual(options.settingSources, layers) || options.strictMcpConfig !== true
    || JSON.stringify(options.mcpServers) !== JSON.stringify(servers) || options.mcpServersDelivery !== mcpDelivery
    || !isDeepStrictEqual(options.sandbox, choice?.sandbox)
    || !isDeepStrictEqual(options.outputFormat, outputFormat)
    || JSON.stringify(options.settings) !== settingsJson
    || ('settingsDelivery' in options ? options.settingsDelivery !== settingsDelivery : settingsJson !== undefined)
    || options.hooks || plugins?.length === 0 || !isDeepStrictEqual(options.plugins, plugins)
    || options.pluginDelivery !== (plugins ? 'initialize' : 'argv')) {
    throw new ControlError('mismatch', phase);
  }

  // Byte equality also rejects duplicate JSON keys, which parsing alone could hide.
  flags.add('--strict-mcp-config');
  flags.add('--setting-sources=' + layers.join(','));
  if (!initializeServers && Object.keys(servers).length) flags.add('--mcp-config ' + JSON.stringify({ mcpServers: servers }));
  // The SDK serializes the dedicated sandbox option into the same native settings argument.
  const payload = choice?.sandbox ? { ...settings, sandbox: choice.sandbox } : settings;
  if (initializeSettings) flags.add('--initialize-fields=settings');
  else if (settingsJson) flags.add('--settings ' + JSON.stringify(payload));
  if (schema) flags.add('--json-schema=' + JSON.stringify(schema));
  if (plugins || initializeSettings || initializeServers) flags.add('--await-initialize');
  else if (!schema) return undefined;
  return {
    subtype: 'initialize', forwardSubagentText: true,
    ...(schema && { jsonSchema: schema }),
    ...(options.supportedDialogKinds && { supportedDialogKinds: [...options.supportedDialogKinds] }),
    ...(initializeSettings && { settings: payload }),
    ...(initializeServers && { mcpServers: servers }),
    ...(plugins && { plugins }),
  };
}

// Expect one complete stream-json frame per native SDK write. Keep the byte comparison
// for initialize so that neither duplicate keys nor extra frames can hide a second source.
function checkFrame(bytes: Buffer, first: boolean, expected: object) {
  const field = 'plugins' in expected ? 'plugins' : undefined;
  const frame = JSON.parse(bytes.toString('utf8'));
  if (!bytes.equals(Buffer.from(JSON.stringify(frame) + '\n'))) throw new ControlError('invalid', 'open', field);
  if (!first) {
    if (frame?.request?.subtype === 'initialize') throw new ControlError('reused', 'open', field);
    return;
  }
  const id = frame?.request_id;
  if (typeof id !== 'string' || !id || !isDeepStrictEqual(frame, {
    request_id: id, type: 'control_request', request: expected,
  })) throw new ControlError('mismatch', 'open', field);
}

/** A registered initialize source waits for the first request. Check the request before it reaches the child, and
 * publish delivery only after the native write succeeds. The SDK keeps the sole stdout reader. */
export function inspectClaudeCodeInitializeWrite(
  child: Pick<ClaudeCodeSpawnedProcess, 'stdin'>, expected: object,
  check: () => void, sent: () => void, refuse: (error: ControlError) => void,
) {
  const field = 'plugins' in expected ? 'plugins' : undefined;
  const native = child.stdin;
  let first = true;
  function failure(cause?: unknown) {
    const error = cause instanceof ControlError ? cause : new ControlError('incomplete', 'open', field);
    refuse(error);
    return error;
  }
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, done) {
      const bytes = Buffer.from(chunk);
      try {
        checkFrame(bytes, first, expected);
        if (first) check();
      } catch (cause) {
        done(failure(cause instanceof ControlError ? cause : new ControlError('invalid', 'open', field)));
        return;
      }
      try {
        native.write(bytes, error => {
          if (error) return done(failure());
          if (first && !stdin.destroyed) {
            first = false;
            try { sent(); } catch (cause) { return done(failure(cause)); }
          }
          done();
        });
      } catch {
        done(failure());
      }
    },
    final(done) {
      try { native.end((error?: Error | null) => done(error ? failure() : undefined)); }
      catch { done(failure()); }
    },
    destroy(error, done) {
      if (!native.writableEnded) native.destroy();
      done(error);
    },
  });
  native.on('error', () => { if (!stdin.destroyed) stdin.destroy(failure()); });
  child.stdin = stdin;
}
