// ------------------------------------------------------------------------------------------------
//                generatedImages.ts - Native Codex image generation as generated resources
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

import {
  AGENT_GENERATED_RESOURCE_SUMMARY_MAX_LENGTH,
  parseAgentArtifactId,
  parseAgentGeneratedResourceDescriptor,
  parseAgentGeneratedResourceId,
  parseAgentIsoDateTime,
  type AgentGeneratedResourceDescriptor,
  type AgentTurnId,
} from '@agen-ai/agent-protocol';
import {
  AGENT_ARTIFACT_CANDIDATE_MAX_BYTES,
  type AgentGeneratedResourceInspection,
} from '@agen-ai/agent-runtime';
import { inspectRasterContainer } from '@agen-ai/provider-kit/node';

import { CODEX_GENERATED_IMAGE_MAX_RESOURCES_PER_TURN } from '../capabilities.js';
import { markCodexFieldProjection } from './credentialBoundary.js';
import { codexItemOutcome } from './itemOutcome.js';
import { codexLocalId } from './mapperEvent.js';
import { safeCodexText } from './mapperPayloads.js';
import { codexClassifiedItem } from './nativeTolerance.js';
import type { CodexAppServerInboundMessage, CodexJsonObject } from './protocol.js';
import { codexRecord, codexString, codexTurnId, isCodexAppServerNotification } from './protocol.js';
import type { CodexSessionThreads } from './sessionThreads.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export { CODEX_GENERATED_IMAGE_MAX_RESOURCES_PER_TURN };

/** `skipped`: the turn already published its declared maximum, so this image is reported, not published. */
export type CodexGeneratedImageObservation =
  | Readonly<{ kind: 'published'; descriptor: AgentGeneratedResourceDescriptor }>
  | Readonly<{ kind: 'skipped' }>;

export interface CodexGeneratedImages {
  /** Reads a completed item's saved image off the event path, before the item is observed, if it is published. */
  readonly load: (item: CodexJsonObject, turnId: AgentTurnId) => Promise<void>;
  /** Returns what to report when the native item changes the resource. */
  readonly observe: (input: {
    readonly item: CodexJsonObject;
    readonly completed: boolean;
    readonly turnId: AgentTurnId;
    readonly occurredAt: string;
  }) => CodexGeneratedImageObservation | undefined;
  readonly inspect: (resourceId: string) => Promise<AgentGeneratedResourceInspection>;
}

interface StoredImage {
  readonly descriptor: AgentGeneratedResourceDescriptor;
  readonly path?: string;
}

const DISPLAY_NAME = 'Generated image';

/**
 * A completed image item the turn publishes, whose saved image the turn reads before mapping it: one Codex
 * reports as an image generation, or one first classified as one (`itemTypes`) and completed under a type
 * this provider may not know. It is the active turn's, or a subagent's from any of its turns (`threads`).
 */
export function codexCompletedImageItem(
  message: CodexAppServerInboundMessage,
  mainThreadId: string,
  providerTurnId: string,
  itemTypes: ReadonlyMap<string, string> | undefined,
  threads?: Pick<CodexSessionThreads, 'isSubagent'>,
  unattributed?: ReadonlySet<string>,
): CodexJsonObject | undefined {
  if (!isCodexAppServerNotification(message) || message.method !== 'item/completed') return undefined;
  const params = codexRecord(message.params);
  const item = codexRecord(params.item);
  const threadId = codexString(params.threadId);
  const published = threadId === mainThreadId ? codexTurnId(params) === providerTurnId
    : threadId !== undefined && (threads?.isSubagent(threadId) === true || unattributed?.has(threadId) === true);
  const classified = codexClassifiedItem(item, threadId, itemTypes);
  return published && classified.type === 'imageGeneration' ? classified : undefined;
}

// ------------------------------------------------------------------------------------------------
//                Native Bytes
// ------------------------------------------------------------------------------------------------

function savedPath(item: CodexJsonObject): string | undefined {
  const path = codexString(item.savedPath);
  return path && isAbsolute(path) ? path : undefined;
}

/** Only the regular file Codex saved is read: a symbolic link or any other file type is refused. */
async function readSavedImage(path: string): Promise<Buffer> {
  const entry = await lstat(path);
  if (!entry.isFile()) throw new Error('codex_generated_image_not_regular');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.ino !== entry.ino || stats.dev !== entry.dev) {
      throw new Error('codex_generated_image_not_regular');
    }
    if (stats.size === 0 || stats.size > AGENT_ARTIFACT_CANDIDATE_MAX_BYTES) {
      throw new Error('codex_generated_image_size_invalid');
    }
    const bytes = Buffer.alloc(stats.size);
    const { bytesRead } = await handle.read(bytes, 0, stats.size, 0);
    if (bytesRead !== stats.size) throw new Error('codex_generated_image_size_invalid');
    return bytes;
  } finally {
    await handle.close();
  }
}

function unavailable(base: AgentGeneratedResourceDescriptor, code: string, message: string) {
  return parseAgentGeneratedResourceDescriptor({
    ...base,
    status: 'unavailable',
    error: { code, message, category: 'provider', recovery: { kind: 'none' } },
  });
}

/** `undefined`: the item's outcome is unknown, so the resource stays pending. */
function completedDescriptor(base: AgentGeneratedResourceDescriptor, item: CodexJsonObject, bytes: Buffer | undefined) {
  const outcome = codexItemOutcome('imageGeneration', item);
  if (outcome === 'unknown') return undefined;
  if (outcome !== 'completed') {
    return codexRecord(item.failure).type === 'usageLimitExceeded'
      ? unavailable(base, 'codex_image_generation_usage_limit', 'Codex image generation reached a usage limit.')
      : unavailable(base, 'codex_image_generation_failed', 'Codex did not report the image generation as completed.');
  }
  if (!savedPath(item)) return unavailable(base, 'codex_image_generation_failed', 'Codex did not save a generated image.');
  try {
    if (!bytes) throw new Error('codex_generated_image_unread');
    const image = inspectRasterContainer(bytes);
    return parseAgentGeneratedResourceDescriptor({
      ...base,
      status: 'available',
      artifactId: parseAgentArtifactId(codexLocalId('artifact', base.resourceId)),
      mediaType: image.mediaType,
      byteSize: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      widthPixels: image.widthPixels,
      heightPixels: image.heightPixels,
    });
  } catch {
    return unavailable(base, 'codex_generated_image_unreadable', 'Codex saved an image the provider could not read.');
  }
}

// ------------------------------------------------------------------------------------------------
//                Store
// ------------------------------------------------------------------------------------------------

/** Session-scoped so a resource stays inspectable after the turn and materialization that produced it. */
export function createCodexGeneratedImages(): CodexGeneratedImages {
  const images = new Map<string, StoredImage>();
  const loaded = new Map<string, Buffer | undefined>();
  const turnResources = new Map<AgentTurnId, number>();
  const skipped = new Set<string>();

  const resourceIdFor = (itemId: string) => parseAgentGeneratedResourceId(codexLocalId('resource', itemId));
  /** A new image is published while the turn is under its maximum; a published one only until it settles. */
  const publishes = (itemId: string, turnId: AgentTurnId): boolean => {
    if (skipped.has(itemId)) return false;
    const previous = images.get(resourceIdFor(itemId));
    return previous ? previous.descriptor.status === 'pending'
      : (turnResources.get(turnId) ?? 0) < CODEX_GENERATED_IMAGE_MAX_RESOURCES_PER_TURN;
  };

  return Object.freeze<CodexGeneratedImages>({
    async load(item, turnId) {
      const itemId = codexString(item.id);
      const path = savedPath(item);
      if (!itemId || !path || !publishes(itemId, turnId)) return;
      loaded.set(itemId, await readSavedImage(path).catch(() => undefined));
    },
    observe({ item, completed, turnId, occurredAt }) {
      const itemId = codexString(item.id);
      if (!itemId) return undefined;
      const bytes = loaded.get(itemId);
      loaded.delete(itemId);
      const resourceId = resourceIdFor(itemId);
      const previous = images.get(resourceId);
      if (!publishes(itemId, turnId)) {
        if (previous) return undefined;
        skipped.add(itemId);
        return completed ? { kind: 'skipped' } : undefined;
      }
      if (!previous) turnResources.set(turnId, (turnResources.get(turnId) ?? 0) + 1);
      const summary = safeCodexText(item.revisedPrompt, AGENT_GENERATED_RESOURCE_SUMMARY_MAX_LENGTH, 'image_prompt');
      const base = previous?.descriptor ?? parseAgentGeneratedResourceDescriptor({
        resourceId,
        kind: 'image',
        status: 'pending',
        displayName: DISPLAY_NAME,
        producer: { kind: 'turn', turnId },
        createdAt: parseAgentIsoDateTime(occurredAt),
      });
      if (!completed) {
        if (previous) return undefined;
        images.set(resourceId, { descriptor: base });
        return { kind: 'published', descriptor: base };
      }
      const path = savedPath(item);
      const descriptor = completedDescriptor(
        summary === undefined ? base : parseAgentGeneratedResourceDescriptor({ ...base, summary }),
        item,
        bytes,
      );
      if (descriptor === undefined) {
        if (previous) return undefined;
        images.set(resourceId, { descriptor: base });
        return { kind: 'published', descriptor: base };
      }
      markCodexFieldProjection(descriptor, ['summary'], []);
      images.set(resourceId, { descriptor, ...(path === undefined ? {} : { path }) });
      return { kind: 'published', descriptor };
    },
    async inspect(resourceId) {
      const image = images.get(resourceId);
      if (!image) throw new Error('codex_generated_resource_unknown');
      const { descriptor, path } = image;
      if (descriptor.status !== 'available' || !path) return Object.freeze({ descriptor });
      const bytes = await readSavedImage(path);
      if (createHash('sha256').update(bytes).digest('hex') !== descriptor.sha256) {
        throw new Error('codex_generated_resource_changed');
      }
      const artifact = Object.freeze({
        artifactId: descriptor.artifactId!,
        kind: 'image' as const,
        displayName: descriptor.displayName,
        mediaType: descriptor.mediaType!,
        byteSize: descriptor.byteSize!,
        digest: Object.freeze({ algorithm: 'sha256' as const, value: descriptor.sha256! }),
        ...(descriptor.summary === undefined ? {} : { summary: descriptor.summary }),
      });
      markCodexFieldProjection(artifact, ['summary'], []);
      return Object.freeze({
        descriptor,
        candidate: Object.freeze({
          descriptor: artifact,
          source: Object.freeze({ kind: 'bytes' as const, bytes: new Uint8Array(bytes) }),
          delivery: 'required_before_reference' as const,
        }),
      });
    },
  });
}
