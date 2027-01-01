// ------------------------------------------------------------------------------------------------
//                sourcePolicy.ts - Exact portable choices for one host-approved Claude source set
// ------------------------------------------------------------------------------------------------

import { isClaudeCodeSettingSources, type ClaudeCodeControlSourcePolicy } from '../../controlTypes.js';

export const emptyClaudeCodePolicy: ClaudeCodeControlSourcePolicy = Object.freeze({
  settingSources: Object.freeze([]), strictMcpConfig: true, mcpServers: 'empty',
});

const delivery = ['settingsDelivery', 'mcpServersDelivery'] as const;
const optional = [...delivery, 'plugins', 'inlineSettings', 'autoMemoryDirectory', 'plansDirectory'] as const;

export function isClaudeCodeSourcePolicy(policy: ClaudeCodeControlSourcePolicy): boolean {
  if (!policy || typeof policy !== 'object' || !isClaudeCodeSettingSources(policy.settingSources)
    || policy.strictMcpConfig !== true || (policy.mcpServers !== 'empty' && policy.mcpServers !== 'registered')) return false;
  if (policy.mcpServersDelivery && policy.mcpServers !== 'registered') return false;
  for (const key of optional) {
    if (!Object.hasOwn(policy, key)) continue;
    if (key === 'settingsDelivery' || key === 'mcpServersDelivery') {
      if (policy[key] !== 'initialize' && policy[key] !== 'argv') return false;
    } else if (policy[key] !== 'registered') return false;
  }
  return Object.keys(policy).length === 3 + optional.filter(key => Object.hasOwn(policy, key)).length;
}

export function sourcePolicyOf(choice: ClaudeCodeControlSourcePolicy): ClaudeCodeControlSourcePolicy {
  const { settingSources, strictMcpConfig, mcpServers } = choice;
  return { settingSources, strictMcpConfig, mcpServers,
    ...Object.fromEntries(optional.filter(key => Object.hasOwn(choice, key)).map(key => [key, choice[key]])) };
}
