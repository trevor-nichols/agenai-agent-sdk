// ------------------------------------------------------------------------------------------------
//                localFileImages.test.ts - Provider helper behavior
// ------------------------------------------------------------------------------------------------


import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { AgentTurnInputPart } from "@agen-ai/agent-protocol";

import {
  ProviderLocalImageError,
  verifyProviderLocalImageInput,
} from "../../src/node/index.js";
import { singleFrameApng, withLeadingEmptyPngImageDataChunk, withNonconsecutivePngImageDataChunks } from "../fixtures/png.js";

const IMAGE_CAPABILITY = {
  contentReferences: { kind: 'unsupported' },
  text: true,
  images: {
    kind: 'supported',
    sourceKinds: ['local_file'],
    mediaTypes: ['image/png'],
    maxImages: 6,
    maxBytesPerImage: 10 * 1_024 * 1_024,
    maxTotalBytes: 25 * 1_024 * 1_024,
    maxWidthPixels: 6_000,
    maxHeightPixels: 6_000,
    maxPixelsPerImage: 36_000_000,
    supportsImageOnly: true,
  },
} as const;

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function localImage(
  path: string,
  data: Uint8Array = ONE_PIXEL_PNG,
): AgentTurnInputPart {
  return {
    type: "image",
    source: {
      type: "local_file",
      path,
      mediaType: "image/png",
      byteSize: data.byteLength,
      widthPixels: 1,
      heightPixels: 1,
      sha256: createHash("sha256").update(data).digest("hex"),
    },
  };
}

function imageFixture(): Readonly<{
  root: string;
  firstPath: string;
  secondPath: string;
  parts: readonly AgentTurnInputPart[];
}> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "agenai-provider-images-"));
  const firstPath = join(root, "first.png");
  const secondPath = join(root, "second.png");
  writeFileSync(firstPath, ONE_PIXEL_PNG, { mode: 0o400 });
  writeFileSync(secondPath, ONE_PIXEL_PNG, { mode: 0o400 });
  return {
    root,
    firstPath,
    secondPath,
    parts: Object.freeze([
      { type: "text", text: "Compare " },
      localImage(firstPath),
      { type: "text", text: " with " },
      localImage(secondPath),
    ]),
  };
}

// ------------------------------------------------------------------------------------------------
//                Verifier
// ------------------------------------------------------------------------------------------------

test("provider verifier preserves mixed order and zeroes retained image bytes", async () => {
  const fixture = imageFixture();
  try {
    const verified = await verifyProviderLocalImageInput({
      parts: fixture.parts,
      capability: IMAGE_CAPABILITY,
    });
    assert.deepEqual(
      verified.parts.map((part) => part.type),
      ["text", "image", "text", "image"],
    );
    assert.equal(verified.imageCount, 2);
    assert.equal(verified.totalImageBytes, ONE_PIXEL_PNG.byteLength * 2);
    await verified.revalidate();
    const retained = verified.parts
      .filter((part) => part.type === "image")
      .map((part) => part.data);
    assert.ok(retained.every((data) => data.equals(ONE_PIXEL_PNG)));
    verified.dispose();
    assert.ok(retained.every((data) => data.every((byte) => byte === 0)));
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("provider verifier accepts a legal empty PNG image-data chunk", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "agenai-provider-empty-idat-"));
  const data = withLeadingEmptyPngImageDataChunk(ONE_PIXEL_PNG);
  const path = join(root, "empty-idat.png");
  try {
    writeFileSync(path, data, { mode: 0o400 });
    const verified = await verifyProviderLocalImageInput({
      parts: [localImage(path, data)],
      capability: IMAGE_CAPABILITY,
    });
    assert.equal(verified.imageCount, 1);
    assert.ok(verified.parts.some((part) => part.type === "image" && part.data.equals(data)));
    verified.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("provider verifier treats whitespace-only text as image-only input", async () => {
  const fixture = imageFixture();
  try {
    const candidate = IMAGE_CAPABILITY;

    await assert.rejects(
      verifyProviderLocalImageInput({
        parts: [
          { type: "text", text: " \t " },
          localImage(fixture.firstPath),
        ],
        capability: {
          ...candidate,
          images: {
            ...candidate.images,
            supportsImageOnly: false,
          },
        },
      }),
      (error: unknown) =>
        error instanceof ProviderLocalImageError &&
        error.reasonCode === "provider_image_only_unsupported",
    );
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("provider verifier rejects symlinks, mutation, metadata drift, and nonlocal sources safely", async () => {
  const fixture = imageFixture();
  const linkPath = join(fixture.root, "linked.png");
  symlinkSync(fixture.firstPath, linkPath);
  const capability = IMAGE_CAPABILITY;
  const rejected: unknown[] = [];
  try {
    for (const part of [
      localImage(linkPath),
      {
        ...localImage(fixture.firstPath),
        source: {
          ...(localImage(fixture.firstPath) as Extract<
            AgentTurnInputPart,
            { type: "image" }
          >).source,
          sha256: "0".repeat(64),
        },
      } as AgentTurnInputPart,
      {
        ...localImage(fixture.firstPath),
        source: {
          ...(localImage(fixture.firstPath) as Extract<
            AgentTurnInputPart,
            { type: "image" }
          >).source,
          widthPixels: 2,
        },
      } as AgentTurnInputPart,
      {
        type: "image",
        source: {
          type: "base64",
          data: ONE_PIXEL_PNG.toString("base64"),
          mediaType: "image/png",
          byteSize: ONE_PIXEL_PNG.byteLength,
          widthPixels: 1,
          heightPixels: 1,
        },
      } as const,
    ]) {
      try {
        await verifyProviderLocalImageInput({ parts: [part], capability });
        assert.fail("Unsafe image input was accepted.");
      } catch (error) {
        rejected.push(error);
        assert.ok(error instanceof ProviderLocalImageError);
      }
    }
    const serialized = JSON.stringify(
      rejected.map((error) =>
        error instanceof Error
          ? { name: error.name, message: error.message }
          : error,
      ),
    );
    assert.equal(serialized.includes(fixture.root), false);
    assert.equal(serialized.includes(ONE_PIXEL_PNG.toString("base64")), false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("provider verifier rejects incomplete, corrupt, nonconsecutive, animated, and polyglot containers", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "agenai-provider-hostile-images-"));
  const badCrc = Buffer.from(ONE_PIXEL_PNG);
  badCrc.writeUInt8(badCrc.readUInt8(29) ^ 0xff, 29);
  const fixtures = [
    ONE_PIXEL_PNG.subarray(0, -1),
    badCrc,
    withNonconsecutivePngImageDataChunks(ONE_PIXEL_PNG),
    singleFrameApng(ONE_PIXEL_PNG),
    Buffer.concat([ONE_PIXEL_PNG, Buffer.from("polyglot")]),
  ];
  try {
    for (const [index, data] of fixtures.entries()) {
      const path = join(root, `hostile-${index}.png`);
      writeFileSync(path, data, { mode: 0o400 });
      await assert.rejects(
        verifyProviderLocalImageInput({
          parts: [localImage(path, data)],
          capability: IMAGE_CAPABILITY,
        }),
        (error: unknown) => (
          error instanceof ProviderLocalImageError
          && error.reasonCode === "provider_image_content_invalid"
        ),
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("provider verifier rereads bytes and refuses a replaced file at delegation", async () => {
  const fixture = imageFixture();
  const replacementPath = join(fixture.root, "replacement.png");
  try {
    const verified = await verifyProviderLocalImageInput({
      parts: [localImage(fixture.firstPath)],
      capability: IMAGE_CAPABILITY,
    });
    writeFileSync(replacementPath, ONE_PIXEL_PNG, { mode: 0o400 });
    renameSync(replacementPath, fixture.firstPath);
    await assert.rejects(
      verified.revalidate(),
      (error: unknown) =>
        error instanceof ProviderLocalImageError &&
        error.reasonCode === "provider_image_file_changed",
    );
    verified.dispose();
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
