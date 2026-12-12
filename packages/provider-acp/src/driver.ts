import type { AgentProviderDriver } from '@agen-ai/agent-runtime';
import type { CreateAcpProviderDriverOptions } from './contracts.js';
import { createAcpProviderDriverInternal, rejectRetiredAcpOptions } from './driverFactory.js';

export function createAcpProviderDriver(options: CreateAcpProviderDriverOptions): AgentProviderDriver {
  rejectRetiredAcpOptions(options);
  if (Object.hasOwn(options, 'executionBoundary')) throw new TypeError('Execution boundaries require the Node provider constructor.');
  return createAcpProviderDriverInternal({ ...options, connectionSource: { kind: 'factory', create: options.createConnection } });
}
