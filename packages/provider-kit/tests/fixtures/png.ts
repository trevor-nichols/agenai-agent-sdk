// ------------------------------------------------------------------------------------------------
//                png.ts - PNG container boundary mutations
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";

export function pngCrc32(data: Uint8Array): number {
  let crc = 0xffff_ffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xedb8_8320 : 0);
    }
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}

export function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const chunk = Buffer.alloc(12 + data.byteLength);
  chunk.writeUInt32BE(data.byteLength, 0);
  typeBytes.copy(chunk, 4);
  Buffer.from(data).copy(chunk, 8);
  chunk.writeUInt32BE(pngCrc32(Buffer.concat([typeBytes, data])), 8 + data.byteLength);
  return chunk;
}

export function withLeadingEmptyPngImageDataChunk(source: Buffer): Buffer {
  let offset = 8;
  while (offset < source.byteLength) {
    const chunkBytes = source.readUInt32BE(offset);
    if (source.toString("ascii", offset + 4, offset + 8) === "IDAT") {
      return Buffer.concat([
        source.subarray(0, offset),
        pngChunk("IDAT", new Uint8Array()),
        source.subarray(offset),
      ]);
    }
    offset += 12 + chunkBytes;
  }
  throw new Error("PNG fixture is missing image data.");
}

export function withNonconsecutivePngImageDataChunks(source: Buffer): Buffer {
  let offset = 8;
  while (offset < source.byteLength) {
    const chunkBytes = source.readUInt32BE(offset);
    if (source.toString("ascii", offset + 4, offset + 8) === "IDAT") {
      const chunkEnd = offset + 12 + chunkBytes;
      const payload = source.subarray(offset + 8, offset + 8 + chunkBytes);
      const splitOffset = Math.floor(payload.byteLength / 2);
      assert.ok(splitOffset > 0 && splitOffset < payload.byteLength);
      return Buffer.concat([
        source.subarray(0, offset),
        pngChunk("IDAT", payload.subarray(0, splitOffset)),
        pngChunk("tEXt", Buffer.from("Comment\0intervening chunk", "latin1")),
        pngChunk("IDAT", payload.subarray(splitOffset)),
        source.subarray(chunkEnd),
      ]);
    }
    offset += 12 + chunkBytes;
  }
  throw new Error("PNG fixture is missing image data.");
}

export function singleFrameApng(source: Buffer, width = 1, height = 1): Buffer {
  const ihdrEnd = 8 + 12 + source.readUInt32BE(8);
  const animationControl = Buffer.alloc(8);
  animationControl.writeUInt32BE(1, 0);
  const frameControl = Buffer.alloc(26);
  frameControl.writeUInt32BE(width, 4);
  frameControl.writeUInt32BE(height, 8);
  frameControl.writeUInt16BE(1, 20);
  frameControl.writeUInt16BE(100, 22);
  return Buffer.concat([
    source.subarray(0, ihdrEnd),
    pngChunk("acTL", animationControl),
    pngChunk("fcTL", frameControl),
    source.subarray(ihdrEnd),
  ]);
}
