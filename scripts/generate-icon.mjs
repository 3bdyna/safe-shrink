import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter none
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function renderIconRgba(size) {
  const buf = Buffer.alloc(size * size * 4);
  const s = size;
  const cornerR = s * 0.22;
  const pad = s * 0.06;

  const blendPixel = (x, y, r, g, b, a) => {
    if (x < 0 || y < 0 || x >= s || y >= s || a <= 0) return;
    const idx = (y * s + x) * 4;
    const srcA = a / 255;
    const dstA = buf[idx + 3] / 255;
    const outA = srcA + dstA * (1 - srcA);
    if (outA <= 0) return;
    buf[idx] = Math.round((r * srcA + buf[idx] * dstA * (1 - srcA)) / outA);
    buf[idx + 1] = Math.round((g * srcA + buf[idx + 1] * dstA * (1 - srcA)) / outA);
    buf[idx + 2] = Math.round((b * srcA + buf[idx + 2] * dstA * (1 - srcA)) / outA);
    buf[idx + 3] = Math.round(outA * 255);
  };

  const sdRoundedBox = (px, py, cx, cy, hw, hh, r) => {
    const dx = Math.abs(px - cx) - (hw - r);
    const dy = Math.abs(py - cy) - (hh - r);
    const ox = Math.max(dx, 0);
    const oy = Math.max(dy, 0);
    return Math.hypot(ox, oy) + Math.min(Math.max(dx, dy), 0) - r;
  };

  const sdSegment = (px, py, ax, ay, bx, by) => {
    const pax = px - ax;
    const pay = py - ay;
    const bax = bx - ax;
    const bay = by - ay;
    const h = Math.max(0, Math.min(1, (pax * bax + pay * bay) / (bax * bax + bay * bay)));
    return Math.hypot(pax - bax * h, pay - bay * h);
  };

  const cx = s / 2;
  const cy = s / 2;
  const half = s / 2 - pad;

  for (let y = 0; y < s; y++) {
    for (let x = 0; x < s; x++) {
      const px = x + 0.5;
      const py = y + 0.5;

      // Background rounded square (#0F766E -> subtle top-to-bottom depth #0D6E66)
      const dBox = sdRoundedBox(px, py, cx, cy, half, half, cornerR);
      if (dBox < 0.75) {
        const alpha = Math.max(0, Math.min(1, 0.75 - dBox)) * 255;
        const t = y / s;
        const r = Math.round(15 - t * 4);
        const g = Math.round(118 - t * 18);
        const b = Math.round(110 - t * 14);
        blendPixel(x, y, r, g, b, alpha);
      }

      // Crisp inner border
      if (Math.abs(dBox + s * 0.015) < s * 0.01) {
        blendPixel(x, y, 94, 234, 212, 48);
      }

      // Shield outline in center
      const nx = (px - cx) / (s * 0.3);
      const ny = (py - cy) / (s * 0.32);
      const shieldHalfW = ny < 0.1 ? 0.92 : Math.max(0, 0.92 * (1 - Math.pow((ny - 0.1) / 0.95, 1.35)));
      const inShieldY = ny >= -0.88 && ny <= 1.02;
      const dShieldEdge = inShieldY
        ? Math.min(
            Math.abs(Math.abs(nx) - shieldHalfW),
            ny < -0.7 ? Math.abs(ny + 0.85) : 99
          )
        : 99;

      if (inShieldY && Math.abs(nx) <= shieldHalfW) {
        blendPixel(x, y, 255, 255, 255, 30);
      }
      if (dShieldEdge < 0.095) {
        blendPixel(x, y, 240, 253, 250, 235);
      }

      // Inward shrink chevron/arrows inside shield
      const stroke = s * 0.036;
      const dLeftShaft = sdSegment(px, py, s * 0.28, s * 0.5, s * 0.43, s * 0.5);
      const dLeftTop = sdSegment(px, py, s * 0.38, s * 0.44, s * 0.43, s * 0.5);
      const dLeftBot = sdSegment(px, py, s * 0.38, s * 0.56, s * 0.43, s * 0.5);

      const dRightShaft = sdSegment(px, py, s * 0.72, s * 0.5, s * 0.57, s * 0.5);
      const dRightTop = sdSegment(px, py, s * 0.62, s * 0.44, s * 0.57, s * 0.5);
      const dRightBot = sdSegment(px, py, s * 0.62, s * 0.56, s * 0.57, s * 0.5);

      const dBar = sdSegment(px, py, s * 0.5, s * 0.38, s * 0.5, s * 0.62);

      const dMin = Math.min(dLeftShaft, dLeftTop, dLeftBot, dRightShaft, dRightTop, dRightBot, dBar);
      if (dMin < stroke) {
        const a = Math.max(0, Math.min(1, (stroke - dMin) / 1.2 + 0.35)) * 255;
        blendPixel(x, y, 255, 255, 255, a);
      }
    }
  }
  return buf;
}

function buildIco(pngBuffersWithSizes) {
  const count = pngBuffersWithSizes.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // ICO type
  header.writeUInt16LE(count, 4);

  const entries = [];
  let offset = 6 + count * 16;
  for (const { size, png } of pngBuffersWithSizes) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4); // planes
    entry.writeUInt16LE(32, 6); // bpp
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += png.length;
  }

  return Buffer.concat([header, ...entries, ...pngBuffersWithSizes.map((i) => i.png)]);
}

const outDir = path.resolve(process.cwd(), 'resources');
fs.mkdirSync(outDir, { recursive: true });

const sizes = [16, 32, 48, 64, 256];
const rendered = sizes.map((size) => ({
  size,
  png: encodePng(size, size, renderIconRgba(size))
}));

const png256 = rendered.find((r) => r.size === 256).png;
const icoBuf = buildIco(rendered);

fs.writeFileSync(path.join(outDir, 'icon.png'), png256);
fs.writeFileSync(path.join(outDir, 'icon.ico'), icoBuf);
console.log('Generated resources/icon.png and resources/icon.ico');
