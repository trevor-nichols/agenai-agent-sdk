// ------------------------------------------------------------------------------------------------
//                configurationClient.ts - App-server configuration and its credential reads
// ------------------------------------------------------------------------------------------------

import { join } from 'node:path';

import { codexRecord, type CodexJsonValue } from '../protocol.js';
import { CODEX_CONFIGURATION_CREDENTIALS_UNTRACED, codexUntracedCredentialSites } from '../credentialSites.js';
import {
  CODEX_CREDENTIAL_STORES_NOT_REREAD, CODEX_STORES_UNREAD, CodexPartialStoreRead, codexCredentialStoreName, readCodexAmbientCredentials, readCodexStoreCredentials, type CodexCredentialStore,
} from '../ambientCredentials.js';
import { CODEX_PLUGINS_UNREAD, codexEnabledPlugins, readCodexPluginServers, readCodexRemotePluginServers } from '../pluginServers.js';
import { codexManagedBrowserHeaders, codexUntracedRequirements, type CodexLocalRequirements } from '../managedRequirements.js';
import { CODEX_MANAGED_CONFIG, CODEX_SYSTEM_CONFIG, readCodexRedactedLayers } from '../redactedLayers.js';
import { CodexAppServerIngress } from './ingress.js';
import { createCodexOpeningRead, type CodexOpeningRead } from './ownConfiguration.js';
import { codexMethodUnoffered } from './unoffered.js';

/** A `config/read` of one directory, with the caller's abort. */
export interface CodexConfigurationReadInput {
  readonly cwd?: string;
  readonly includeLayers?: boolean;
  readonly signal?: AbortSignal;
}

interface CodexManagedRequirementsRead {
  readonly requirements: Readonly<Record<string, unknown>>;
  readonly untraced: readonly string[];
  readonly refusal?: { readonly error: unknown };
}

export class CodexAppServerConfigurationClient extends CodexAppServerIngress {
  /** The native policy response, independent of the credential reader's cached fallback. */
  readControlRequirements(signal: AbortSignal): Promise<CodexJsonValue> {
    return this.request('configRequirements/read', {}, { signal });
  }

  readModelProviderCapabilities(signal: AbortSignal): Promise<CodexJsonValue> {
    return this.request('modelProvider/capabilities/read', {}, { signal });
  }

  listControlFeatures(
    input: { names: readonly string[]; limit: number; cursor?: string; threadId?: string }, signal: AbortSignal,
  ): Promise<CodexJsonValue> {
    return this.request('experimentalFeature/list', { ...input, compact: false }, { signal });
  }

  async listModels(
    input: Readonly<{
      limit?: number;
      includeHidden?: boolean;
      cursor?: string;
      modelProvider?: string;
      signal?: AbortSignal;
    }> = {},
  ): Promise<CodexJsonValue> {
    return this.request("model/list", {
      limit: input.limit ?? 100, includeHidden: input.includeHidden ?? false,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      ...(input.modelProvider === undefined ? {} : { modelProvider: input.modelProvider }),
    }, { signal: input.signal });
  }

  get discoversAmbientCredentials(): boolean {
    return this.options.display?.credentials?.discovery !== 'declared-only';
  }

  /** A settings read uses the caller's deadline in either discovery mode. */
  async readConfig(input: CodexConfigurationReadInput = {}): Promise<CodexJsonValue> {
    const config = await this.request("config/read", {
      includeLayers: input.includeLayers ?? false, ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    }, { signal: input.signal });
    if (this.discoversAmbientCredentials) this.options.display?.credentials?.learnConfiguration(config);
    return config;
  }

  /** The configuration this process's opening read, or why there is none: a probe never waits for it again. */
  async readOwnConfig(input: CodexConfigurationReadInput & { readonly onUnread?: () => void } = {}): Promise<CodexJsonValue> {
    if (!this.options.transport.configuration) return this.readConfig(input);
    input.signal?.throwIfAborted();
    return this.opening.configuration(input.onUnread);
  }

  /** The configuration this process's opening read, when it read one. */
  ownConfigurationValue(): CodexJsonValue | undefined {
    return this.opening.value();
  }

  /** Once: whether this process's opening went on without its configuration. */
  takeOpeningUnread(): boolean {
    return this.opening.takeUnread();
  }

  /** Gives the notice back for a turn that took it and never started. */
  returnOpeningUnread(): void {
    this.opening.returnUnread();
  }

  /** A Codex error that arrives while the opening read runs waits for it, so it leaves with what the read taught. */
  protected override beforeCodexError(method: string): Promise<void> | undefined {
    if (method === 'configRequirements/read' && this.localRequirements && !this.requirementsRead) {
      this.finishManagedRequirements({});
    }
    if (method === 'config/read' || method === 'configRequirements/read' || this.providerClosing()) return undefined;
    const pending = this.opening.pending();
    if (!pending) this.options.transport.configuration?.managedPolicy?.learnFallback();
    return pending;
  }

  protected override beforeClose(): void {
    this.openingState?.close();
  }

  private openingState?: CodexOpeningRead;
  /** A verified login has already read this process's effective configuration after login. */
  protected verifiedOpeningConfig?: CodexJsonValue;
  private openingUntracedSites?: readonly string[];
  private localRequirements?: CodexLocalRequirements;
  private requirementsRead?: CodexManagedRequirementsRead;
  private credentialStores: readonly CodexCredentialStore[] = [];
  private remotePluginCache?: string;
  /** The opening's `config/read`, whose layers each turn reads again, and whether an exporter header's layer was unread. */
  private layered?: Readonly<{ read: CodexJsonValue; unread: boolean }>;

  /**
   * The opening's read: Codex's configuration, the layers that set the exporter headers it masks, then the MCP servers
   * of the plugins it enables and the stores it reads beyond them. Until those reads finish, what they would cover
   * counts as unseen, so a read that runs out leaves protection partial. Any site only Codex sees is reported once, on
   * every process's opening.
   */
  private async readOpening(cwd: string, signal: AbortSignal, answered: (value: CodexJsonValue) => void, report: (reason: string) => void): Promise<CodexJsonValue> {
    const readRequirements = () => this.readManagedRequirements(signal);
    const policy = this.options.transport.configuration?.managedPolicy;
    const [configuration, requirements] = await Promise.allSettled([
      this.readConfigurationLayers(cwd, signal, answered, report),
      policy ? policy.readRequirements(readRequirements) : readRequirements(),
    ]);
    if (configuration.status === 'rejected') throw configuration.reason;
    if (requirements.status === 'rejected') throw requirements.reason;
    return configuration.value;
  }

  private async readConfigurationLayers(cwd: string, signal: AbortSignal, answered: (value: CodexJsonValue) => void,
    report: (reason: string) => void): Promise<CodexJsonValue> {
    const value = this.verifiedOpeningConfig ?? await this.readConfig({ cwd, signal }).catch(async (error: unknown) => {
      if (this.discoversAmbientCredentials && !signal.aborted && !codexMethodUnoffered(error, 'config/read')) {
        const layers = await readCodexRedactedLayers(undefined, signal, this.rebuiltLayers(), cwd);
        this.options.display?.credentials?.learnRedacted(layers.entries);
      }
      throw error;
    });
    answered(value);
    if (!this.discoversAmbientCredentials) return value;
    const config = codexRecord(codexRecord(value).config);
    const { codexHome, environment, apiKey, cwd: processCwd } = this.options.transport.configuration ?? {};
    const credentials = this.options.display?.credentials;
    this.openingUntracedSites = codexHome === undefined ? codexUntracedCredentialSites(config) : [
      ...codexUntracedCredentialSites(config, codexEnabledPlugins(config).length > 0 ? CODEX_PLUGINS_UNREAD : undefined), CODEX_STORES_UNREAD,
    ];
    try {
      // Unread until the layers are read: a bound that runs out first leaves each turn to read them again.
      this.layered = { read: value, unread: true };
      const layers = await readCodexRedactedLayers(value, signal, this.rebuiltLayers());
      credentials?.learnRedacted(layers.entries);
      this.layered = { read: value, unread: layers.unread };
      if (codexHome === undefined) {
        this.openingUntracedSites = codexUntracedCredentialSites(config, undefined, undefined, layers);
        return value;
      }
      const plugins = await readCodexPluginServers(codexHome, config, signal).catch((error: unknown) => {
        if (signal.aborted) throw error;
        return CODEX_PLUGINS_UNREAD;
      });
      credentials?.learnPluginServers(plugins);
      const scope = { codexHome, env: environment?.() ?? {}, ...(processCwd === undefined ? {} : { cwd: processCwd }), ...(apiKey ? { apiKey } : {}) };
      const ambient = await readCodexAmbientCredentials(scope, config, plugins, signal);
      credentials?.learnEnvironment(ambient.environment, { read: value, plugins });
      credentials?.learnStored(ambient.values, undefined, ambient.schemes);
      credentials?.learnStored(ambient.configured, undefined, [], 'configured');
      credentials?.learnStored(ambient.documented, 1, [], 'configured');
      if (ambient.remotePlugins) credentials?.learnPluginServers(ambient.remotePlugins);
      this.credentialStores = ambient.stores;
      this.remotePluginCache = codexHome;
      this.openingUntracedSites = codexUntracedCredentialSites(config, plugins, ambient, layers);
      return value;
    } finally {
      if (this.openingUntracedSites.length > 0) report(CODEX_CONFIGURATION_CREDENTIALS_UNTRACED);
    }
  }

  /**
   * Codex writes refreshed tokens into its stores, re-reads its workload identity token and caches remote plugins
   * while it runs, so each turn reads them again; what was known stays, and a read that fails rejects.
   */
  async refreshCredentialStores(signal: AbortSignal): Promise<void> {
    const credentials = this.options.display?.credentials;
    const failed: string[] = [];
    for (const store of this.credentialStores) {
      try {
        const read = await readCodexStoreCredentials(store, signal);
        credentials?.learnStored(read.values, undefined, read.schemes);
        credentials?.learnStored(read.configured, undefined, [], 'configured');
        credentials?.learnStored(read.documented, 1, [], 'configured');
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof CodexPartialStoreRead) {
          credentials?.learnStored(error.values, undefined, error.schemes);
          credentials?.learnStored(error.configured, undefined, [], 'configured');
        }
        failed.push(codexCredentialStoreName(store));
      }
    }
    // Codex rebuilds its exporters after an account change, from what its layers hold then.
    if (this.layered !== undefined) {
      const layers = await readCodexRedactedLayers(this.layered.read, signal, this.rebuiltLayers());
      credentials?.learnRedacted(layers.entries);
      if (layers.unread && !this.layered.unread) failed.push('a configuration layer');
    }
    if (this.remotePluginCache !== undefined) {
      const remote = await readCodexRemotePluginServers(this.remotePluginCache, signal);
      credentials?.learnPluginServers(remote);
      if (remote.unread) failed.push('a cached remote plugin');
    }
    if (failed.length > 0) throw new Error(`The provider could not read ${failed.join(', ')} again.`);
  }

  /** The system, managed and user layers Codex rebuilds its exporters from, whether or not this process's read named them. */
  private rebuiltLayers(): readonly string[] {
    const codexHome = this.options.transport.configuration?.codexHome;
    return [CODEX_SYSTEM_CONFIG, CODEX_MANAGED_CONFIG, ...codexHome === undefined ? [] : [join(codexHome, 'config.toml')]];
  }

  /** Whether passphrase attempts on an encrypted key the provider protects are running or wait for a later run. */
  decryptionPending(): boolean {
    return this.options.display?.credentials?.decryptionPending() ?? false;
  }

  /** How many runs of those attempts have started, on this instance's credentials. */
  decryptionRuns(): number {
    return this.options.display?.credentials?.decryptionRuns() ?? 0;
  }

  /** A content-free diagnostic that the stores were not read again before a turn. */
  reportCredentialStoresNotReread(): void {
    this.options.transport.reportConfiguration?.(CODEX_CREDENTIAL_STORES_NOT_REREAD);
  }

  /** Whether this process's opening read found a site only Codex sees; undefined before it learned one. */
  openingUntraced(): boolean | undefined {
    return this.openingUntracedSites === undefined ? undefined : this.openingUntracedSites.length > 0;
  }

  protected get opening(): CodexOpeningRead {
    this.openingState ??= createCodexOpeningRead({
      scope: this.options.transport.configuration,
      send: (cwd, signal, answered, report) => this.readOpening(cwd, signal, answered, report),
      settled: (outcome) => {
        // If the opening budget expired before a requirements reply, the local browser headers still apply.
        if (!this.requirementsRead && (this.localRequirements || outcome === 'learned')) {
          this.finishManagedRequirements({}, { error: new Error('Codex did not give its effective configuration requirements.') });
        }
        this.options.transport.settleStartup?.();
      },
      report: (reason) => this.options.transport.reportConfiguration?.(reason),
    });
    return this.openingState;
  }

  async listPermissionProfiles(input: {
    readonly cwd: string;
    readonly cursor?: string;
    readonly limit: number;
    readonly signal?: AbortSignal;
  }): Promise<CodexJsonValue> {
    return this.request("permissionProfile/list", {
      cwd: input.cwd, limit: input.limit, ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    }, { signal: input.signal });
  }

  managedRequirements(): CodexManagedRequirementsRead {
    return this.requirementsRead ?? { requirements: {}, untraced: [] };
  }

  private async readManagedRequirements(signal: AbortSignal): Promise<void> {
    this.localRequirements = this.options.transport.configuration?.managedPolicy?.local;
    let receipt: CodexJsonValue | undefined;
    try {
      receipt = await this.request("configRequirements/read", {}, { signal });
    } catch (error) {
      if (signal.aborted) return;
      this.finishManagedRequirements({}, codexMethodUnoffered(error, 'configRequirements/read') ? undefined : { error });
      return;
    }
    signal.throwIfAborted();
    this.finishManagedRequirements(codexRecord(codexRecord(receipt).requirements));
  }

  private finishManagedRequirements(requirements: Readonly<Record<string, unknown>>, refusal?: CodexManagedRequirementsRead['refusal']): void {
    if (this.discoversAmbientCredentials) {
      const policy = this.options.transport.configuration?.managedPolicy;
      if (policy) policy.learnBrowser(requirements);
      else this.options.display?.credentials?.learnRedacted(codexManagedBrowserHeaders(this.localRequirements, requirements));
    }
    this.requirementsRead = { requirements, untraced: codexUntracedRequirements(this.localRequirements, requirements),
      ...(refusal === undefined ? {} : { refusal }) };
  }
}
