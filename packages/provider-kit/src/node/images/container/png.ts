// ------------------------------------------------------------------------------------------------
//                png.ts - Complete PNG and APNG container traversal - Dependencies: shared bounds
// ------------------------------------------------------------------------------------------------

import type { InspectedRasterContainer } from "./contracts.js";
import {
  checkedEnd,
  fail,
  frozenInspection,
  positiveDimensions,
} from "./shared.js";

// ------------------------------------------------------------------------------------------------
//                PNG Structure And CRC
// ------------------------------------------------------------------------------------------------

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const PNG_BIT_DEPTHS = Object.freeze({
  0: new Set([1, 2, 4, 8, 16]),
  2: new Set([8, 16]),
  3: new Set([1, 2, 4, 8]),
  4: new Set([8, 16]),
  6: new Set([8, 16]),
} as const);

function createPngCrc32Table(): Uint32Array {
  const table = new Uint32Array(256);
  for (let byte = 0; byte < table.length; byte += 1) {
    let crc = byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xedb8_8320 : 0);
    }
    table[byte] = crc >>> 0;
  }
  return table;
}

const PNG_CRC32_TABLE = createPngCrc32Table();

function pngCrc32(data: Buffer, start: number, end: number): number {
  let crc = 0xffff_ffff;
  for (let offset = start; offset < end; offset += 1) {
    crc = PNG_CRC32_TABLE[(crc ^ data[offset]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}

function validPngChunkType(data: Buffer, offset: number): boolean {
  for (let index = 0; index < 4; index += 1) {
    const value = data[offset + index]!;
    if (!((value >= 0x41 && value <= 0x5a) || (value >= 0x61 && value <= 0x7a))) {
      return false;
    }
  }
  return data[offset + 2]! >= 0x41 && data[offset + 2]! <= 0x5a;
}

// ------------------------------------------------------------------------------------------------
//                Complete Container Traversal
// ------------------------------------------------------------------------------------------------

export function inspectPng(data: Buffer): InspectedRasterContainer {
  if (data.byteLength < 45 || !data.subarray(0, 8).equals(PNG_SIGNATURE)) return fail();
  let offset = 8;
  let chunkIndex = 0;
  let widthPixels = 0;
  let heightPixels = 0;
  let sawImageDataChunk = false;
  let sawImageDataBytes = false;
  let imageDataSequenceEnded = false;
  let sawAnimationControl = false;
  let sawAnimationChunk = false;
  let declaredFrames = 1;
  let frameControls = 0;

  while (offset < data.byteLength) {
    const headerEnd = checkedEnd(offset, 8, data.byteLength);
    const chunkBytes = data.readUInt32BE(offset);
    if (!validPngChunkType(data, offset + 4)) return fail();
    const chunkType = data.toString("ascii", offset + 4, headerEnd);
    const payloadOffset = headerEnd;
    const payloadEnd = checkedEnd(payloadOffset, chunkBytes, data.byteLength);
    const chunkEnd = checkedEnd(payloadEnd, 4, data.byteLength);
    if (pngCrc32(data, offset + 4, payloadEnd) !== data.readUInt32BE(payloadEnd)) {
      return fail();
    }

    if (chunkIndex === 0 && chunkType !== "IHDR") return fail();
    if (sawImageDataChunk && chunkType !== "IDAT") imageDataSequenceEnded = true;
    switch (chunkType) {
      case "IHDR": {
        if (chunkIndex !== 0 || chunkBytes !== 13 || widthPixels !== 0) return fail();
        widthPixels = data.readUInt32BE(payloadOffset);
        heightPixels = data.readUInt32BE(payloadOffset + 4);
        const bitDepth = data[payloadOffset + 8]!;
        const colorType = data[payloadOffset + 9]! as keyof typeof PNG_BIT_DEPTHS;
        if (
          !PNG_BIT_DEPTHS[colorType]?.has(bitDepth)
          || data[payloadOffset + 10] !== 0
          || data[payloadOffset + 11] !== 0
          || (data[payloadOffset + 12] !== 0 && data[payloadOffset + 12] !== 1)
        ) {
          return fail();
        }
        positiveDimensions(widthPixels, heightPixels);
        break;
      }
      case "IDAT":
        if (widthPixels === 0 || imageDataSequenceEnded) return fail();
        sawImageDataChunk = true;
        sawImageDataBytes ||= chunkBytes > 0;
        break;
      case "acTL":
        if (sawAnimationControl || sawImageDataChunk || chunkBytes !== 8) return fail();
        declaredFrames = data.readUInt32BE(payloadOffset);
        if (declaredFrames === 0) return fail();
        sawAnimationControl = true;
        sawAnimationChunk = true;
        break;
      case "fcTL":
        if (!sawAnimationControl || chunkBytes !== 26) return fail();
        frameControls += 1;
        sawAnimationChunk = true;
        break;
      case "fdAT":
        if (!sawAnimationControl || chunkBytes < 4) return fail();
        sawAnimationChunk = true;
        break;
      case "IEND":
        if (
          chunkBytes !== 0
          || !sawImageDataChunk
          || !sawImageDataBytes
          || chunkEnd !== data.byteLength
          || (sawAnimationControl && frameControls !== declaredFrames)
        ) {
          return fail();
        }
        return frozenInspection({
          mediaType: "image/png",
          widthPixels,
          heightPixels,
          frameCount: sawAnimationControl ? declaredFrames : 1,
          animated: sawAnimationControl && declaredFrames > 1,
          hasAnimationMarkers: sawAnimationChunk,
        });
      default:
        break;
    }
    offset = chunkEnd;
    chunkIndex += 1;
  }
  return fail();
}
