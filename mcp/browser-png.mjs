// Firefox captures the whole viewport. Scale the PNG locally without changing
// page layout or handing the captured pixels to a script in the page.
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createInflate, crc32, deflate } from 'node:zlib';
import { browserError, checkBrowserRequest } from './browser-target-queue.mjs';
import { MAX_VISION_PNG_BYTES, MAX_VISION_PNG_PIXELS, PNG_SIGNATURE, pngScanlines,
  unfilterPngRow, validatePngBytes } from './visual-controls.mjs';

const compress = promisify(deflate);
const invalid = () => browserError('BROWSER_PROTOCOL', 'invalid screenshot PNG');

function chunk(type, data) {
  const bytes = Buffer.allocUnsafe(data.length + 12);
  bytes.writeUInt32BE(data.length);
  bytes.write(type, 4, 4, 'ascii');
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

// Area average in integer units. A source pixel covers outWidth units and a
// destination pixel covers width. Premultiply alpha so transparent colors
// cannot bleed into neighboring text. Each row needs only two accumulators.
function averageRow(row, channels, width, outWidth, horizontal) {
  horizontal.fill(0);
  let left = width, target = 0;
  for (let i = 1; i < row.length; i += channels) {
    const a = channels === 4 ? row[i + 3] : 255;
    let remaining = outWidth;
    while (remaining) {
      const overlap = Math.min(left, remaining);
      const weight = overlap * a;
      horizontal[target]     += row[i] * weight;
      horizontal[target + 1] += row[i + 1] * weight;
      horizontal[target + 2] += row[i + 2] * weight;
      horizontal[target + 3] += weight;
      remaining -= overlap;
      left -= overlap;
      if (!left) { left = width; target += 4; }
    }
  }
}

function outputRow(bytes, offset, sums, channels, area) {
  bytes[offset++] = 0;
  for (let i = 0; i < sums.length; i += 4) {
    const alpha = sums[i + 3];
    bytes[offset++] = alpha ? Math.round(sums[i] / alpha) : 0;
    bytes[offset++] = alpha ? Math.round(sums[i + 1] / alpha) : 0;
    bytes[offset++] = alpha ? Math.round(sums[i + 2] / alpha) : 0;
    if (channels === 4) bytes[offset++] = Math.round(alpha / area);
  }
}

async function shrink(png, outWidth, request) {
  const input = pngScanlines(png, { maxWidth: 16384, maxPixels: MAX_VISION_PNG_PIXELS });
  if (!input || input.transparentKey) {
    throw browserError('BROWSER_SCREENSHOT_FORMAT', 'Expected a non-interlaced 8-bit RGB or RGBA PNG. Use maxWidth 0 for the original.');
  }
  const { width, height, channels, rowSize, chunks } = input;
  const outHeight = Math.max(1, Math.round(height * outWidth / width));
  const stride = outWidth * channels + 1;
  const output = Buffer.allocUnsafe(stride * outHeight);
  const horizontal = new Float64Array(outWidth * 4);
  const sums = new Float64Array(outWidth * 4);
  let previous, row = Buffer.allocUnsafe(rowSize), filled = 0, rows = 0, written = 0, left = height;
  // Bound inflated data to two input rows plus zlib's small stream buffers.
  // Yield during CPU work so other sessions and stop requests can run.
  let yieldAt = performance.now() + 4;
  const stream = createInflate({ chunkSize: 64 * 1024 });
  stream.end(Buffer.concat(chunks));
  for await (const block of stream) {
    for (let offset = 0; offset < block.length;) {
      if (rows === height) throw invalid();
      const count = Math.min(rowSize - filled, block.length - offset);
      block.copy(row, filled, offset, offset + count);
      filled += count;
      offset += count;
      if (filled < rowSize) continue;
      if (!unfilterPngRow(row, previous, channels)) throw invalid();
      averageRow(row, channels, width, outWidth, horizontal);
      let remaining = outHeight;
      while (remaining) {
        const overlap = Math.min(left, remaining);
        for (let i = 0; i < sums.length; i++) sums[i] += overlap * horizontal[i];
        remaining -= overlap;
        left -= overlap;
        if (!left) {
          outputRow(output, written * stride, sums, channels, width * height);
          written++;
          sums.fill(0);
          left = height;
        }
      }
      rows++;
      filled = 0;
      const next = previous ?? Buffer.allocUnsafe(rowSize);
      previous = row;
      row = next;
      if (performance.now() >= yieldAt) {
        await yieldTurn();
        yieldAt = performance.now() + 4;
      }
      checkBrowserRequest(request);
    }
  }
  if (filled || rows !== height || written !== outHeight) throw invalid();
  const header = Buffer.from(png.subarray(16, 29));
  header.writeUInt32BE(outWidth, 0);
  header.writeUInt32BE(outHeight, 4);
  const encoded = await compress(output, { level: 3, maxOutputLength: MAX_VISION_PNG_BYTES });
  checkBrowserRequest(request);
  const result = Buffer.concat([PNG_SIGNATURE, chunk('IHDR', header), chunk('IDAT', encoded), chunk('IEND', Buffer.alloc(0))]);
  if (result.length > MAX_VISION_PNG_BYTES) throw invalid();
  return { base64: result.toString('base64'), width: outWidth, height: outHeight };
}

export async function bidiViewportPng(data, maxWidth, request) {
  checkBrowserRequest(request);
  if (!Number.isInteger(maxWidth) || maxWidth < 0 || maxWidth > 7680) {
    throw browserError('INVALID_ARGUMENTS', 'maxWidth must be an integer between 0 and 7680');
  }
  try {
    if (typeof data !== 'string' || data.length > 4 * Math.ceil(MAX_VISION_PNG_BYTES / 3)) throw invalid();
    const png = Buffer.from(data, 'base64');
    const { width, height } = validatePngBytes(png, { strictChunks: true });
    const scaled = maxWidth && width > maxWidth;
    const image = scaled ? await shrink(png, maxWidth, request) : { base64: data, width, height };
    return { ...image, mimeType: 'image/png', note: scaled ? 'BiDi viewport scaled from ' + width + ' × ' + height + ' pixels.' : 'BiDi viewport at native resolution.' };
  } catch (error) {
    checkBrowserRequest(request);
    if (error.code === 'BROWSER_SCREENSHOT_FORMAT') throw error;
    throw invalid();
  }
}
