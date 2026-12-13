// ------------------------------------------------------------------------------------------------
//                rasterContainer.test.ts - Complete raster-container hostile and boundary fixtures
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  inspectRasterContainer,
  RasterContainerError,
  type RasterContainerErrorCode,
} from "../../src/node/index.js";
import { RASTER_FIXTURES_BASE64 } from "../fixtures/images.js";
import { pngChunk, pngCrc32, singleFrameApng } from "../fixtures/png.js";

function expectCode(data: Uint8Array, code: RasterContainerErrorCode): void {
  assert.throws(
    () => inspectRasterContainer(data),
    (error: unknown) => error instanceof RasterContainerError && error.code === code,
  );
}

const PNG_SIGNATURE_BYTES = 8;

function pngImageDataBounds(source: Buffer): Readonly<{ start: number; end: number }> {
  let offset = PNG_SIGNATURE_BYTES;
  let start = -1;
  let end = -1;
  while (offset < source.byteLength) {
    const chunkBytes = source.readUInt32BE(offset);
    const chunkEnd = offset + 12 + chunkBytes;
    const chunkType = source.toString("ascii", offset + 4, offset + 8);
    if (chunkType === "IDAT") {
      if (start < 0) start = offset;
      end = chunkEnd;
    } else if (start >= 0) {
      break;
    }
    offset = chunkEnd;
  }
  assert.ok(start >= 0 && end > start);
  return { start, end };
}

function appendWebpChunk(
  source: Buffer,
  type: string,
  payload: Uint8Array,
): Buffer {
  const chunk = Buffer.alloc(8 + payload.byteLength + (payload.byteLength % 2));
  chunk.write(type, 0, 4, "ascii");
  chunk.writeUInt32LE(payload.byteLength, 4);
  Buffer.from(payload).copy(chunk, 8);
  const result = Buffer.concat([source, chunk]);
  result.writeUInt32LE(result.byteLength - 8, 4);
  return result;
}

function fixture(name: keyof typeof RASTER_FIXTURES_BASE64): Buffer {
  return Buffer.from(RASTER_FIXTURES_BASE64[name], "base64");
}

test("inspects complete PNG, JPEG, and every WebP image encoding variant", () => {
  for (const [mediaType, data] of [
    ["image/png", fixture("png")],
    ["image/jpeg", fixture("jpeg")],
    ["image/webp", fixture("lossyWebp")],
    ["image/webp", fixture("losslessWebp")],
    ["image/webp", fixture("extendedWebp")],
  ] as const) {
    assert.deepEqual(inspectRasterContainer(data), {
      mediaType,
      widthPixels: 17,
      heightPixels: 11,
      frameCount: 1,
      animated: false,
      hasAnimationMarkers: false,
    });
  }
});

test("accepts empty IDAT chunks when the consecutive sequence contains image data", () => {
  const png = fixture("png");
  const imageData = pngImageDataBounds(png);
  const emptyImageDataChunk = pngChunk("IDAT", new Uint8Array());
  const withEmptyChunks = Buffer.concat([
    png.subarray(0, imageData.start),
    emptyImageDataChunk,
    png.subarray(imageData.start, imageData.end),
    emptyImageDataChunk,
    png.subarray(imageData.end),
  ]);

  assert.deepEqual(inspectRasterContainer(withEmptyChunks), {
    mediaType: "image/png",
    widthPixels: 17,
    heightPixels: 11,
    frameCount: 1,
    animated: false,
    hasAnimationMarkers: false,
  });

  const withoutImageData = Buffer.concat([
    png.subarray(0, imageData.start),
    emptyImageDataChunk,
    png.subarray(imageData.end),
  ]);
  expectCode(withoutImageData, "invalid_container");
});

test("rejects IDAT chunks separated by an ancillary chunk", () => {
  const png = fixture("png");
  const imageData = pngImageDataBounds(png);
  const imageDataChunk = png.subarray(imageData.start, imageData.end);
  const imageDataBytes = imageDataChunk.readUInt32BE(0);
  assert.equal(imageDataChunk.byteLength, 12 + imageDataBytes);
  const payload = imageDataChunk.subarray(8, 8 + imageDataBytes);
  const splitOffset = Math.floor(payload.byteLength / 2);
  assert.ok(splitOffset > 0 && splitOffset < payload.byteLength);
  const nonconsecutiveImageData = Buffer.concat([
    png.subarray(0, imageData.start),
    pngChunk("IDAT", payload.subarray(0, splitOffset)),
    pngChunk("tEXt", Buffer.from("Comment\0intervening chunk", "latin1")),
    pngChunk("IDAT", payload.subarray(splitOffset)),
    png.subarray(imageData.end),
  ]);

  expectCode(nonconsecutiveImageData, "invalid_container");
});

test("honors Uint8Array offsets without reading prefix or suffix bytes", () => {
  const png = fixture("png");
  const framed = Buffer.concat([Buffer.from("prefix"), png, Buffer.from("suffix")]);
  const view = framed.subarray(6, 6 + png.byteLength);
  assert.equal(inspectRasterContainer(view).mediaType, "image/png");
  expectCode(framed, "unsupported_media_type");
});

test("reports APNG, animated WebP, and animated GIF facts without applying policy", () => {
  const png = fixture("png");
  const apng = inspectRasterContainer(singleFrameApng(png, 17, 11));
  assert.equal(apng.mediaType, "image/png");
  assert.equal(apng.frameCount, 1);
  assert.equal(apng.animated, false);
  assert.equal(apng.hasAnimationMarkers, true);

  const animatedWebp = fixture("animatedWebp");
  const animatedGif = fixture("animatedGif");
  assert.deepEqual(inspectRasterContainer(animatedWebp), {
    mediaType: "image/webp",
    widthPixels: 1,
    heightPixels: 1,
    frameCount: 2,
    animated: true,
    hasAnimationMarkers: true,
  });
  const gif = inspectRasterContainer(animatedGif);
  assert.equal(gif.mediaType, "image/gif");
  assert.equal(gif.widthPixels, 1);
  assert.equal(gif.heightPixels, 1);
  assert.equal(gif.frameCount, 2);
  assert.equal(gif.animated, true);
  assert.equal(gif.hasAnimationMarkers, true);
});

test("accepts a complete static GIF and rejects frame, trailer, and dimension corruption", () => {
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  assert.deepEqual(inspectRasterContainer(gif), {
    mediaType: "image/gif",
    widthPixels: 1,
    heightPixels: 1,
    frameCount: 1,
    animated: false,
    hasAnimationMarkers: false,
  });
  expectCode(gif.subarray(0, -1), "invalid_container");
  expectCode(Buffer.concat([gif, Buffer.from("polyglot")]), "invalid_container");
  const zeroWidth = Buffer.from(gif);
  zeroWidth.writeUInt16LE(0, 6);
  expectCode(zeroWidth, "invalid_container");
  const badSubBlock = Buffer.from(gif);
  badSubBlock[badSubBlock.byteLength - 4] = 0xff;
  expectCode(badSubBlock, "invalid_container");
});

test("rejects malformed PNG lengths, CRCs, dimensions, truncation, and trailing bytes", () => {
  const png = fixture("png");
  expectCode(png.subarray(0, -1), "invalid_container");
  expectCode(Buffer.concat([png, Buffer.from("polyglot")]), "invalid_container");

  const badLength = Buffer.from(png);
  badLength.writeUInt32BE(0xffff_ffff, 8);
  expectCode(badLength, "invalid_container");

  const badCrc = Buffer.from(png);
  badCrc.writeUInt8(badCrc.readUInt8(29) ^ 0xff, 29);
  expectCode(badCrc, "invalid_container");

  const zeroWidth = Buffer.from(png);
  zeroWidth.writeUInt32BE(0, 16);
  zeroWidth.writeUInt32BE(pngCrc32(zeroWidth.subarray(12, 29)), 29);
  expectCode(zeroWidth, "invalid_container");
});

test("rejects malformed JPEG segments, scan termination, dimensions, and trailing bytes", () => {
  const jpeg = fixture("jpeg");
  expectCode(jpeg.subarray(0, -2), "invalid_container");
  expectCode(Buffer.concat([jpeg, Buffer.from("polyglot")]), "invalid_container");

  const badSegment = Buffer.from(jpeg);
  badSegment.writeUInt16BE(1, 4);
  expectCode(badSegment, "invalid_container");

  const zeroHeight = Buffer.from(jpeg);
  const frameMarker = zeroHeight.indexOf(Buffer.from([0xff, 0xc0]));
  assert.ok(frameMarker >= 0);
  zeroHeight.writeUInt16BE(0, frameMarker + 5);
  expectCode(zeroHeight, "invalid_container");
});

test("rejects WebP declared-size, chunk-length, padding, and trailing corruption", () => {
  const extendedWebp = fixture("extendedWebp");
  const badDeclaredSize = Buffer.from(extendedWebp);
  badDeclaredSize.writeUInt32LE(1, 4);
  expectCode(badDeclaredSize, "invalid_container");

  const badChunkLength = Buffer.from(extendedWebp);
  badChunkLength.writeUInt32LE(0xffff_ffff, 16);
  expectCode(badChunkLength, "invalid_container");

  const padded = appendWebpChunk(extendedWebp, "TEST", Buffer.from([0x01]));
  assert.equal(inspectRasterContainer(padded).mediaType, "image/webp");
  const badPadding = Buffer.from(padded);
  badPadding[badPadding.byteLength - 1] = 0xff;
  expectCode(badPadding, "invalid_container");

  expectCode(Buffer.concat([extendedWebp, Buffer.from("polyglot")]), "invalid_container");
  expectCode(Buffer.from("not an image"), "unsupported_media_type");
  expectCode(new Uint8Array(), "empty_input");
});
