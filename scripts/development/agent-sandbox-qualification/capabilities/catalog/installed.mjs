import assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { copyQualificationSources, within } from '../../scalability/identity.mjs';

/** Resolve only public exports from the selected physical installed consumer. */
export async function installedSdk(consumer) {
  const loader = await copyQualificationSources(consumer, { name: 'sandbox-catalog-sdk', source: new URL('./', import.meta.url), files: ['sdk.mjs'] });
  const { resolvePublicSdk } = await import(pathToFileURL(join(loader.directory, 'sdk.mjs')).href);
  const load = async (specifier) => {
    const path = await realpath(fileURLToPath(resolvePublicSdk(specifier)));
    assert(within(join(consumer, 'node_modules'), path), 'Public SDK resolution escaped the selected installed consumer.');
    return import(pathToFileURL(path).href);
  };
  const [sandbox, sandboxNode, docker, dockerNode] = await Promise.all([
    load('@agen-ai/sandbox'), load('@agen-ai/sandbox/node'), load('@agen-ai/sandbox-docker'), load('@agen-ai/sandbox-docker/node'),
  ]);
  return { sandbox, sandboxNode, docker, dockerNode, loader };
}
