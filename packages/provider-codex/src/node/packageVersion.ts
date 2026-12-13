// ------------------------------------------------------------------------------------------------
//                packageVersion.ts - This package's version, the default Codex client identity
// ------------------------------------------------------------------------------------------------

import { createRequire } from 'node:module';

/** Read when a driver is created, never at import, so loading the package has no file effects. */
export function codexProviderPackageVersion(): string {
  const manifest: unknown = createRequire(import.meta.url)('../../package.json');
  const version = (manifest as { readonly version?: unknown }).version;
  return typeof version === 'string' ? version : '0.0.0';
}
