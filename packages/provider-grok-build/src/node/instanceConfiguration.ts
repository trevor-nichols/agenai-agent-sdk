// ------------------------------------------------------------------------------------------------
//                instanceConfiguration.ts - Ordered native configuration and image observations
// ------------------------------------------------------------------------------------------------

import type { AgentInstanceConfigurationPort } from '@agen-ai/agent-runtime';
import type { ProviderDisplayPolicy, ProviderStartupCleanupOwner } from '@agen-ai/provider-kit';
import { resolveGrokBuildBinaryPath } from './binary.js';
import { createGrokBuildConfigurationCatalog } from './configurationCatalog.js';
import { withGrokBuildDisplayPolicy } from './displayText.js';
import { createGrokBuildEffectiveSettingsSource, type GrokBuildEffectiveSettings } from './effectiveSettings.js';
import { grokBuildInstanceInputCapability } from '../inputCapability.js';
import type { GrokBuildNativeRuntimeOptions } from './nativeContracts.js';
import { readGrokBuildSettings } from './processProbe.js';

type Models = Pick<GrokBuildEffectiveSettings, 'currentModel' | 'models'>;
type Observation = Models & Pick<GrokBuildEffectiveSettings, 'imageInput'>;

export function createGrokBuildInstanceConfiguration(input: {
  readonly native: GrokBuildNativeRuntimeOptions;
  readonly startup: ProviderStartupCleanupOwner;
  readonly cwd: string;
  readonly probeEnv: Readonly<Record<string, string>>;
  readonly displayPolicy?: ProviderDisplayPolicy;
}) {
  let newestModels: { sequence: number; models: Models } | undefined;
  let newestImages: { sequence: number; imageInput: boolean } | undefined;
  let settingsGeneration = 0;

  const merge = (settings: GrokBuildEffectiveSettings): GrokBuildEffectiveSettings => {
    const { currentModel, models, imageInput, ...rest } = settings;
    const image = newestImages?.imageInput ?? imageInput;
    return {
      ...rest,
      ...(newestModels?.models ?? { currentModel, models }),
      ...(image === undefined ? {} : { imageInput: image }),
    };
  };
  function observe({ imageInput, ...models }: Observation, sequence: number) {
    if (!newestModels || sequence >= newestModels.sequence) newestModels = { sequence, models };
    if (imageInput !== undefined && (!newestImages || sequence >= newestImages.sequence)) {
      newestImages = { sequence, imageInput };
    }
  }
  const createSettings = () => createGrokBuildEffectiveSettingsSource({
    async probe(signal) {
      const generation = settingsGeneration;
      const binaryPath = resolveGrokBuildBinaryPath(input.native);
      if (!binaryPath) throw new Error('grok_build_binary_not_found');
      const imagesAtStart = newestImages;
      const read = await input.startup.run(() => readGrokBuildSettings({ ...input, binaryPath, signal })).catch((error: unknown) => {
        if (!signal.aborted && generation === settingsGeneration && newestImages === imagesAtStart) newestImages = undefined;
        throw error;
      });
      if (generation !== settingsGeneration) throw new Error('grok_build_configuration_source_changed');
      observe(read.settings, read.observationSequence);
      return merge(read.settings);
    },
  });
  let settings = createSettings();
  const read = (signal = new AbortController().signal) =>
    withGrokBuildDisplayPolicy(input.displayPolicy, () => settings.read(signal));
  const port: AgentInstanceConfigurationPort = {
    async listConfiguration({ signal } = {}) {
      const effective = await read(signal);
      return withGrokBuildDisplayPolicy(input.displayPolicy, () => createGrokBuildConfigurationCatalog({ effective }));
    },
    async readInputCapability({ declared, signal }) {
      await read(signal).catch(() => signal?.throwIfAborted());
      return grokBuildInstanceInputCapability(declared, newestImages?.imageInput);
    },
  };
  return {
    port,
    read,
    current: () => settings.current(),
    onModels(observation: Observation, observationSequence: number) {
      observe(observation, observationSequence);
      const current = settings.current();
      if (current) settings.observe(merge(current));
    },
    invalidate() {
      settingsGeneration += 1;
      newestModels = undefined;
      newestImages = undefined;
      settings = createSettings();
    },
  };
}
