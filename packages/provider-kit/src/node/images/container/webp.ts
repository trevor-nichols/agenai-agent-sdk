// ------------------------------------------------------------------------------------------------
//                webp.ts - Complete WebP RIFF and animation traversal - Dependencies: shared bounds
// ------------------------------------------------------------------------------------------------

import type { InspectedRasterContainer } from "./contracts.js";
import {
  checkedEnd,
  fail,
  frozenInspection,
  positiveDimensions,
  readUInt24LE,
} from "./shared.js";

// ------------------------------------------------------------------------------------------------
//                Image Payloads
// ------------------------------------------------------------------------------------------------

interface WebpImageDimensions {
  readonly widthPixels: number;
  readonly heightPixels: number;
}

function inspectVp8Payload(data: Buffer, offset: number, byteCount: number): WebpImageDimensions {
  if (
    byteCount < 10
    || (data[offset]! & 0x01) !== 0
    || data[offset + 3] !== 0x9d
    || data[offset + 4] !== 0x01
    || data[offset + 5] !== 0x2a
  ) {
    return fail();
  }
  const widthPixels = data.readUInt16LE(offset + 6) & 0x3fff;
  const heightPixels = data.readUInt16LE(offset + 8) & 0x3fff;
  positiveDimensions(widthPixels, heightPixels);
  return { widthPixels, heightPixels };
}

function inspectVp8lPayload(data: Buffer, offset: number, byteCount: number): WebpImageDimensions {
  if (byteCount < 5 || data[offset] !== 0x2f) return fail();
  const widthPixels = 1 + data[offset + 1]! + ((data[offset + 2]! & 0x3f) << 8);
  const heightPixels = 1
    + (data[offset + 2]! >> 6)
    + (data[offset + 3]! << 2)
    + ((data[offset + 4]! & 0x0f) << 10);
  positiveDimensions(widthPixels, heightPixels);
  return { widthPixels, heightPixels };
}

function validateWebpFrameSubchunks(
  data: Buffer,
  start: number,
  end: number,
): WebpImageDimensions {
  let offset = start;
  let image: WebpImageDimensions | null = null;
  let sawAlpha = false;
  while (offset < end) {
    checkedEnd(offset, 8, end);
    const chunkType = data.toString("ascii", offset, offset + 4);
    const chunkBytes = data.readUInt32LE(offset + 4);
    const payloadOffset = offset + 8;
    const payloadEnd = checkedEnd(payloadOffset, chunkBytes, end);
    const paddedEnd = checkedEnd(payloadEnd, chunkBytes % 2, end);
    if (chunkBytes % 2 === 1 && data[payloadEnd] !== 0) return fail();
    if (chunkType === "VP8 ") {
      if (image !== null) return fail();
      image = inspectVp8Payload(data, payloadOffset, chunkBytes);
    } else if (chunkType === "VP8L") {
      if (image !== null || sawAlpha) return fail();
      image = inspectVp8lPayload(data, payloadOffset, chunkBytes);
    } else if (chunkType === "ALPH") {
      if (sawAlpha || image !== null || chunkBytes === 0) return fail();
      sawAlpha = true;
    } else {
      return fail();
    }
    offset = paddedEnd;
  }
  if (offset !== end || image === null) return fail();
  return image;
}

// ------------------------------------------------------------------------------------------------
//                Complete Container Traversal
// ------------------------------------------------------------------------------------------------

export function inspectWebp(data: Buffer): InspectedRasterContainer {
  if (
    data.byteLength < 20
    || data.toString("ascii", 0, 4) !== "RIFF"
    || data.toString("ascii", 8, 12) !== "WEBP"
    || data.readUInt32LE(4) + 8 !== data.byteLength
  ) {
    return fail();
  }
  let offset = 12;
  let chunkIndex = 0;
  let canvas: WebpImageDimensions | null = null;
  let image: WebpImageDimensions | null = null;
  let imageChunks = 0;
  let animationFlag = false;
  let sawAnimationHeader = false;
  let frameCount = 0;

  while (offset < data.byteLength) {
    checkedEnd(offset, 8, data.byteLength);
    const chunkType = data.toString("ascii", offset, offset + 4);
    const chunkBytes = data.readUInt32LE(offset + 4);
    const payloadOffset = offset + 8;
    const payloadEnd = checkedEnd(payloadOffset, chunkBytes, data.byteLength);
    const chunkEnd = checkedEnd(payloadEnd, chunkBytes % 2, data.byteLength);
    if (chunkBytes % 2 === 1 && data[payloadEnd] !== 0) return fail();

    switch (chunkType) {
      case "VP8X": {
        if (chunkIndex !== 0 || canvas !== null || chunkBytes !== 10) return fail();
        const flags = data[payloadOffset]!;
        if (
          (flags & 0xc1) !== 0
          || data[payloadOffset + 1] !== 0
          || data[payloadOffset + 2] !== 0
          || data[payloadOffset + 3] !== 0
        ) {
          return fail();
        }
        canvas = {
          widthPixels: readUInt24LE(data, payloadOffset + 4) + 1,
          heightPixels: readUInt24LE(data, payloadOffset + 7) + 1,
        };
        positiveDimensions(canvas.widthPixels, canvas.heightPixels);
        animationFlag = (flags & 0x02) !== 0;
        break;
      }
      case "VP8 ":
        if (imageChunks > 0 || animationFlag) return fail();
        image = inspectVp8Payload(data, payloadOffset, chunkBytes);
        imageChunks += 1;
        break;
      case "VP8L":
        if (imageChunks > 0 || animationFlag) return fail();
        image = inspectVp8lPayload(data, payloadOffset, chunkBytes);
        imageChunks += 1;
        break;
      case "ANIM":
        if (!animationFlag || sawAnimationHeader || chunkBytes !== 6) return fail();
        sawAnimationHeader = true;
        break;
      case "ANMF": {
        if (!animationFlag || !sawAnimationHeader || chunkBytes < 24 || canvas === null) {
          return fail();
        }
        const x = readUInt24LE(data, payloadOffset) * 2;
        const y = readUInt24LE(data, payloadOffset + 3) * 2;
        const widthPixels = readUInt24LE(data, payloadOffset + 6) + 1;
        const heightPixels = readUInt24LE(data, payloadOffset + 9) + 1;
        if (
          x + widthPixels > canvas.widthPixels
          || y + heightPixels > canvas.heightPixels
          || (data[payloadOffset + 15]! & 0xfc) !== 0
        ) {
          return fail();
        }
        const frameImage = validateWebpFrameSubchunks(
          data,
          payloadOffset + 16,
          payloadEnd,
        );
        if (
          frameImage.widthPixels !== widthPixels
          || frameImage.heightPixels !== heightPixels
        ) {
          return fail();
        }
        frameCount += 1;
        break;
      }
      default:
        break;
    }
    offset = chunkEnd;
    chunkIndex += 1;
  }
  if (offset !== data.byteLength) return fail();
  if (canvas === null) {
    if (chunkIndex !== 1 || image === null || imageChunks !== 1) return fail();
    canvas = image;
  }
  if (animationFlag) {
    if (!sawAnimationHeader || frameCount === 0 || imageChunks !== 0) return fail();
  } else if (image === null || imageChunks !== 1) {
    return fail();
  } else if (
    image.widthPixels !== canvas.widthPixels
    || image.heightPixels !== canvas.heightPixels
  ) {
    return fail();
  }
  return frozenInspection({
    mediaType: "image/webp",
    widthPixels: canvas.widthPixels,
    heightPixels: canvas.heightPixels,
    frameCount: animationFlag ? frameCount : 1,
    animated: animationFlag && frameCount > 1,
    hasAnimationMarkers: animationFlag || sawAnimationHeader || frameCount > 0,
  });
}
