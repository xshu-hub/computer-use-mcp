import { crc32, deflateSync } from 'node:zlib';

export function pngChunk(type, data) {
  const payload = Buffer.concat([Buffer.from(type), data]);
  const length = Buffer.alloc(4), crc = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  crc.writeUInt32BE(crc32(payload));
  return Buffer.concat([length, payload, crc]);
}

export function testPng(width = 1280, height = 720, channels = 3, rows = Buffer.alloc((width * channels + 1) * height)) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = channels === 3 ? 2 : 6;
  const compressed = deflateSync(rows, { level: 1 });
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header),
    pngChunk('IDAT', compressed.subarray(0, 5)), pngChunk('IDAT', compressed.subarray(5)), pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export const viewportBase64 = testPng().toString('base64');
