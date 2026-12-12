// ------------------------------------------------------------------------------------------------
//                verifyLocalImageFile.ts - Read and verify a stable raster file against supplied evidence
// ------------------------------------------------------------------------------------------------

import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

import type {
  AgentTurnInputPart,
} from "@agen-ai/agent-protocol";
import {
  inspectRasterContainer,
  RasterContainerError,
} from "../images/rasterContainer.js";

import { fail, ProviderLocalImageError, type VerifiedProviderInputPart } from './localImageContracts.js';

export interface VerifiedFileIdentity {
  readonly path: string;
  readonly device: bigint;
  readonly inode: bigint;
  readonly size: bigint;
  readonly modifiedAtNanoseconds: bigint;
  readonly changedAtNanoseconds: bigint;
}

export function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) fail("provider_image_verification_aborted");
}

async function assertCurrentIdentity(identity: VerifiedFileIdentity): Promise<void> {
  try {
    const canonical = await realpath(identity.path);
    const stats = await lstat(identity.path, { bigint: true });
    if (
      canonical !== identity.path ||
      !stats.isFile() ||
      stats.isSymbolicLink() ||
      stats.dev !== identity.device ||
      stats.ino !== identity.inode ||
      stats.size !== identity.size ||
      stats.mtimeNs !== identity.modifiedAtNanoseconds ||
      stats.ctimeNs !== identity.changedAtNanoseconds
    ) {
      fail("provider_image_file_changed");
    }
  } catch (error) {
    if (error instanceof ProviderLocalImageError) throw error;
    fail("provider_image_file_changed");
  }
}

export function assertSameIdentity(
  expected: VerifiedFileIdentity,
  actual: VerifiedFileIdentity,
): void {
  if (
    expected.path !== actual.path ||
    expected.device !== actual.device ||
    expected.inode !== actual.inode ||
    expected.size !== actual.size ||
    expected.modifiedAtNanoseconds !== actual.modifiedAtNanoseconds ||
    expected.changedAtNanoseconds !== actual.changedAtNanoseconds
  ) {
    fail("provider_image_file_changed");
  }
}

export async function verifyFile(input: {
  readonly part: Extract<AgentTurnInputPart, { type: "image" }>;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly part: Extract<VerifiedProviderInputPart, { type: "image" }>;
  readonly identity: VerifiedFileIdentity;
}> {
  const source = input.part.source;
  if (source.type !== "local_file") fail("provider_image_source_unsupported");
  if (
    !isAbsolute(source.path) ||
    resolve(source.path) !== source.path ||
    source.path.includes("\0")
  ) {
    fail("provider_image_path_invalid");
  }
  assertNotAborted(input.signal);
  let canonical: string;
  try {
    canonical = await realpath(source.path);
  } catch {
    return fail("provider_image_file_unsafe");
  }
  if (canonical !== source.path) fail("provider_image_file_unsafe");

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let verifiedData: Buffer | undefined;
  try {
    handle = await open(
      source.path,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.isSymbolicLink()) {
      fail("provider_image_file_unsafe");
    }
    if (before.size !== BigInt(source.byteSize)) {
      fail("provider_image_integrity_mismatch");
    }

    const data = Buffer.allocUnsafe(source.byteSize);
    verifiedData = data;
    let offset = 0;
    while (offset < data.byteLength) {
      assertNotAborted(input.signal);
      const result = await handle.read(
        data,
        offset,
        Math.min(64 * 1_024, data.byteLength - offset),
        offset,
      );
      if (result.bytesRead === 0) fail("provider_image_integrity_mismatch");
      offset += result.bytesRead;
    }
    const overflow = Buffer.allocUnsafe(1);
    if ((await handle.read(overflow, 0, 1, offset)).bytesRead !== 0) {
      data.fill(0);
      fail("provider_image_integrity_mismatch");
    }
    const after = await handle.stat({ bigint: true });
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    ) {
      data.fill(0);
      fail("provider_image_file_changed");
    }
    const digest = createHash("sha256").update(data).digest("hex");
    if (digest !== source.sha256) {
      data.fill(0);
      fail("provider_image_integrity_mismatch");
    }
    let container;
    try {
      container = inspectRasterContainer(data);
    } catch (error) {
      if (error instanceof RasterContainerError) {
        data.fill(0);
        fail("provider_image_content_invalid");
      }
      throw error;
    }
    if (
      container.mediaType !== source.mediaType ||
      container.widthPixels !== source.widthPixels ||
      container.heightPixels !== source.heightPixels
    ) {
      data.fill(0);
      fail("provider_image_integrity_mismatch");
    }
    if (container.frameCount !== 1 || container.hasAnimationMarkers) {
      data.fill(0);
      fail("provider_image_content_invalid");
    }
    const identity = Object.freeze({
      path: source.path,
      device: before.dev,
      inode: before.ino,
      size: before.size,
      modifiedAtNanoseconds: before.mtimeNs,
      changedAtNanoseconds: before.ctimeNs,
    });
    await assertCurrentIdentity(identity);
    return {
      part: Object.freeze({
        type: "image" as const,
        path: source.path,
        mediaType: source.mediaType,
        byteSize: source.byteSize,
        widthPixels: source.widthPixels,
        heightPixels: source.heightPixels,
        sha256: source.sha256,
        data,
      }),
      identity,
    };
  } catch (error) {
    verifiedData?.fill(0);
    if (error instanceof ProviderLocalImageError) throw error;
    fail("provider_image_file_unsafe");
  } finally {
    await handle?.close().catch(() => undefined);
  }
  return fail("provider_image_file_unsafe");
}
