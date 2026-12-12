// ------------------------------------------------------------------------------------------------
//                checkout.ts - The workspace root of a source checkout or public export - Node test support
// ------------------------------------------------------------------------------------------------

import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function findCheckout(from: string): string | undefined {
  for (let at = realpathSync(from); ; at = dirname(at)) {
    if (existsSync(join(at, 'pnpm-workspace.yaml'))) return at;
    if (dirname(at) === at) return undefined;
  }
}
