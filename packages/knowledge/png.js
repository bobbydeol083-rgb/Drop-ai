// Drop AI — minimal PNG encoder (pure JS, no native deps).
// Copyright by Dork Industry.
//
// Encodes raw RGB/RGBA pixel data as PNG using Node's built-in zlib.
// Used to save screenshots extracted from PDFs for the knowledge base.
import { deflateSync } from 'node:zlib';

// Manual CRC32 (works on any Node version — the bundled app runs older Node).
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crc]);
}

/**
 * Encode raw pixels as PNG.
 * @param {Uint8Array} pixels RGB or RGBA pixel data, row-major top-to-bottom.
 * @param {number} width
 * @param {number} height
 * @param {number} channels 3 (RGB) or 4 (RGBA)
 * @returns {Buffer} PNG file bytes
 */
export function encodePng(pixels, width, height, channels = 3) {
  if (channels !== 3 && channels !== 4) throw new Error('channels must be 3 or 4');
  const colorType = channels === 3 ? 2 : 6;
  const stride = width * channels;
  // Add filter byte (0 = none) at the start of each row
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(pixels.buffer, pixels.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return png;
}
