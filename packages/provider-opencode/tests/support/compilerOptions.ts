import { createRequire } from 'node:module';
import { dirname } from 'node:path';

import type { CompilerOptions } from 'typescript';

const require = createRequire(import.meta.url);

/** Use the Node declarations in this workspace's install without discovering ambient ancestor type packages. */
export const openCodeTestTypes: CompilerOptions = {
  types: ['node'],
  typeRoots: [dirname(dirname(require.resolve('@types/node/package.json')))],
};
