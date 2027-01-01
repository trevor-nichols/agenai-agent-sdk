// ------------------------------------------------------------------------------------------------
//                launchOptions.ts - Installed Grok root syntax and explicit single-session arguments
// ------------------------------------------------------------------------------------------------

import { ControlError } from '@agen-ai/provider-kit';

import {
  grokBuildDenyRules, grokBuildLaunchOptions, grokBuildToolIds, hasGrokBuildLaunchConflict,
  isGrokBuildControlPermissionMode, isGrokBuildDenyRuleList,
  isGrokBuildToolList, type GrokBuildControlSelection, type GrokBuildLaunchOption,
} from '../../controlTypes.js';
import { type grokBuildOptions, listedGrokBuildValues } from './help.js';
import type { GrokBuildControlLaunch } from './launch.js';

const flags = {
  disableWebSearch: '--disable-web-search',
  disableMemory: '--no-memory',
  disableSubagents: '--no-subagents',
  disablePlan: '--no-plan',
  disallowedTools: '--disallowed-tools',
  denyRules: '--deny',
  tools: '--tools',
} as const satisfies Record<GrokBuildLaunchOption, string>;

function eligible<T extends string>(options: ReturnType<typeof grokBuildOptions>, flag: string, names: readonly T[]) {
  const option = options.get(flag);
  if (!option) return [];
  const values = listedGrokBuildValues(option.block);
  return names.filter(name => !values || values.includes(name));
}

export function grokBuildLaunchOptionsFromHelp(options: ReturnType<typeof grokBuildOptions>) {
  const toolIds = eligible(options, flags.disallowedTools, grokBuildToolIds);
  const includedToolIds = eligible(options, flags.tools, grokBuildToolIds);
  const denyRules = eligible(options, flags.denyRules, grokBuildDenyRules);
  const launchOptions = grokBuildLaunchOptions.filter(field => {
    const flag = flags[field];
    const argument = field === 'disallowedTools' || field === 'tools' ? ' <TOOLS>' : field === 'denyRules' ? ' <RULE>' : '';
    const option = options.get(flag);
    if (!option || option.declaration !== flag + argument) return false;
    if (field === 'disallowedTools') return toolIds.length > 0;
    if (field === 'tools') return includedToolIds.length > 0;
    if (field === 'denyRules') return denyRules.length > 0;
    return listedGrokBuildValues(option.block) === undefined;
  });
  return {
    launchOptions: Object.freeze(launchOptions), toolIds: Object.freeze(toolIds),
    includedToolIds: Object.freeze(includedToolIds), denyRules: Object.freeze(denyRules),
  };
}

/** Keep the inventory filter separate from permission rules, including Grok's camel-case deny alias. */
export function grokBuildControlledArguments(
  control: GrokBuildControlLaunch, permissionMode: string | undefined,
  selection: Pick<GrokBuildControlSelection, GrokBuildLaunchOption> = {},
) {
  if (permissionMode !== undefined && (!isGrokBuildControlPermissionMode(permissionMode)
    || !control.permissionModes.includes(permissionMode))) {
    throw new ControlError('unsupported', 'open', 'permissionMode');
  }
  const args = permissionMode === undefined ? [] : ['--permission-mode', permissionMode];
  for (const field of grokBuildLaunchOptions) {
    if (!Object.hasOwn(selection, field)) continue;
    if (!control.launchOptions.includes(field)) throw new ControlError('unsupported', 'open', field);
    const value = selection[field];
    const flag = flags[field];
    if (field === 'disallowedTools' || field === 'tools') {
      if (!isGrokBuildToolList(value)) throw new ControlError('invalid', 'open', field);
      const eligibleIds = field === 'tools' ? control.includedToolIds : control.toolIds;
      if (value.some(id => !eligibleIds?.includes(id))) throw new ControlError('unsupported', 'open', field);
      args.push(flag, value.join(','));
    } else if (field === 'denyRules') {
      if (!isGrokBuildDenyRuleList(value)) throw new ControlError('invalid', 'open', field);
      if (value.some(rule => !control.denyRules.includes(rule))) throw new ControlError('unsupported', 'open', field);
      for (const rule of value) args.push(flag, rule);
    } else {
      if (value !== true) throw new ControlError('invalid', 'open', field);
      args.push(flag);
    }
  }
  if (hasGrokBuildLaunchConflict({ ...selection, permissionMode })) throw new ControlError('invalid', 'open');
  return args;
}
