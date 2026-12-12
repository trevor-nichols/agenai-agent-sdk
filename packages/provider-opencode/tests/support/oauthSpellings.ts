import { createHash } from 'node:crypto';

export function savedMcpAccount(name: string, metadata: Readonly<{ serverUrl: string } & Record<string, unknown>>,
  refresh = 'fixture-refresh-0000-mcp') {
  const integrationID = 'mcp_' + createHash('sha1').update(name + '\0' + metadata.serverUrl).digest('hex').slice(0, 16);
  return { id: `cred_${integrationID}`, integrationID, label: name, active: true,
    value: { type: 'oauth', methodID: integrationID, access: 'fixture-access-0000-mcp', refresh, expires: 1, metadata } };
}

export const formValue = (value: string) => encodeURIComponent(value).replaceAll('%20', '+')
  .replace(/[!'()~]/gu, (unit) => '%' + unit.charCodeAt(0).toString(16).toUpperCase());
