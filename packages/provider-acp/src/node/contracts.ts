import type { AcpProviderLimits } from '../limits.js';
import type { CreateAcpProviderDriverOptions } from '../contracts.js';
import type { NodeAcpExecutionBoundary } from './execution/types.js';

export interface NodeAcpLaunchOptions {
  readonly executable: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  /** Only these variables are supplied. The current process environment is never inherited. */
  readonly env?: Readonly<Record<string, string>>;
  readonly shutdownTimeoutMs?: number;
}

export interface CreateNodeAcpProviderDriverOptions extends Omit<CreateAcpProviderDriverOptions, 'createConnection' | 'limits'> {
  readonly launch: NodeAcpLaunchOptions;
  readonly executionBoundary?: NodeAcpExecutionBoundary;
  readonly limits?: Partial<AcpProviderLimits>;
}
