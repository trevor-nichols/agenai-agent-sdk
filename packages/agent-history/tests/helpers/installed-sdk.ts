import { cp, mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));

/**
 * Installs this package's built output in `root/node_modules` next to a harness SDK package whose manifest reports
 * `version`. Each SDK export re-exports the given real module URL, or nothing when the URL is null.
 */
export async function installHistoryWithSdk(root: string, sdk: Readonly<{
  name: string; version: string; exports: Readonly<Record<string, string | null>>;
}>): Promise<string> {
  const modules = join(root, 'node_modules'), history = join(modules, '@agen-ai', 'agent-history');
  await mkdir(history, { recursive: true });
  await cp(join(packageRoot, 'dist'), join(history, 'dist'), { recursive: true });
  await cp(join(packageRoot, 'package.json'), join(history, 'package.json'));
  for (const dependency of ['zod', '@agen-ai/agent-protocol', '@agen-ai/validation']) {
    const link = join(modules, dependency);
    await mkdir(dirname(link), { recursive: true });
    await symlink(await realpath(join(packageRoot, 'node_modules', dependency)), link, 'dir');
  }
  const sdkRoot = join(modules, ...sdk.name.split('/'));
  await mkdir(sdkRoot, { recursive: true });
  const exports: Record<string, string> = {};
  for (const [subpath, target] of Object.entries(sdk.exports)) {
    const file = `${subpath === '.' ? 'index' : subpath.slice(2)}.mjs`;
    await writeFile(join(sdkRoot, file), target === null ? 'export {};\n' : `export * from ${JSON.stringify(target)};\n`);
    exports[subpath] = `./${file}`;
  }
  await writeFile(join(sdkRoot, 'package.json'), JSON.stringify({ name: sdk.name, version: sdk.version, type: 'module', exports }));
  return pathToFileURL(join(history, 'dist')).href;
}
