// ------------------------------------------------------------------------------------------------
//                variableExpansions.ts - Where OpenCode expands variables outside its configuration's substitution (item 6) - Dependencies: configurationDocuments, credentialRoutes
// ------------------------------------------------------------------------------------------------

import type { OpenCodeConfigurationDocument, OpenCodeConfigurationJson as Json } from './configurationDocuments.js';
import { openCodeEffectiveConfiguration, openCodeProviderEntries } from './configurationFieldMapping.js';
import { openCodeSecretVariable } from './credentialRoutes.js';

const record = (value: unknown): Json | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
const records = (value: unknown): readonly Json[] => (Array.isArray(value) ? value as unknown[] : Object.values(record(value) ?? {}))
  .flatMap((entry): Json[] => {
    const found = record(entry);
    return found ? [found] : [];
  });
const VARIABLE = /\$\{([^}]+)\}/gu;

/**
 * A model's `baseURL` as OpenCode 2.2.5's model resolver expands it when it loads the model's package: each `${NAME}`
 * takes the settings' `region` for `AWS_REGION` when that is a string, else the environment's value, and one the
 * environment does not hold stays as written (OpenCode then refuses the model, naming the variable).
 */
export function openCodeExpandedBaseUrl(baseURL: string, settings: Json, env: Readonly<Record<string, string | undefined>>): string {
  if (!baseURL.includes('${')) return baseURL;
  return baseURL.replace(VARIABLE, (whole, name: string) => (name === 'AWS_REGION' && typeof settings.region === 'string' ? settings.region : env[name]) ?? whole);
}

/** A provider's, model's or variant's own settings: `options` as written, `settings` as OpenCode 2 reports them. */
const layer = (value: Json): Json => ({ ...record(value.options), ...record(value.settings) });

/**
 * The variables those `baseURL`s read from OpenCode's environment, in each model's settings merged as OpenCode merges
 * them (provider, then model, then variant), the provider's own covering the catalog's models.
 */
export function openCodeBaseUrlVariables(document: Json): readonly string[] {
  const names = new Set<string>();
  const visit = (settings: Json) => {
    if (typeof settings.baseURL !== 'string') return;
    for (const [, name] of settings.baseURL.matchAll(VARIABLE)) {
      if (!(name === 'AWS_REGION' && typeof settings.region === 'string')) names.add(name!);
    }
  };
  for (const provider of records(openCodeProviderEntries(document).map(({ value }) => value))) {
    const own = layer(provider);
    visit(own);
    for (const model of records(provider.models)) {
      const merged = { ...own, ...layer(model) };
      visit(merged);
      for (const variant of records(model.variants)) visit({ ...merged, ...layer(variant) });
    }
  }
  return [...names];
}

/** Whether OpenCode 2.2.5 runs commands with this shell as PowerShell: its name, lowercased, is `pwsh` or `powershell`. */
export const openCodePowerShell = (shell: unknown): boolean =>
  typeof shell === 'string' && ['pwsh', 'powershell'].includes((shell.split(/[\\/]/u).pop() ?? '').toLowerCase());

/**
 * What OpenCode's other expansions contribute (`tests/support/expansionSites.json`). A `baseURL`'s `${NAME}` that
 * names a secret (`openCodeSecretVariable`): for a server the provider launched, the value its environment holds, a
 * credential at `OPENCODE_INFERRED_MINIMUM` characters; for an attached one, whose environment is unknown, untraced.
 * A PowerShell shell, named by the launched environment's `SHELL` or by a configuration's `shell`, expands every variable
 * a command's directory arguments name into an `external_directory` approval: untraced.
 */
export function openCodeExpansionRoutes(documents: readonly OpenCodeConfigurationDocument[], environment?: Readonly<Record<string, string>>):
  Readonly<{ inferredValues: readonly string[]; untraced: number }> {
  const inferredValues: string[] = [];
  let untraced = environment && openCodePowerShell(environment.SHELL) ? 1 : 0;
  for (const input of documents) {
    const document = openCodeEffectiveConfiguration(input);
    if (!document) continue;
    if (openCodePowerShell(document.shell)) untraced += 1;
    for (const name of openCodeBaseUrlVariables(document).filter(openCodeSecretVariable)) {
      if (!environment) untraced += 1;
      else if (environment[name]) inferredValues.push(environment[name]);
    }
  }
  return { inferredValues, untraced };
}
