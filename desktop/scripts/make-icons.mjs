// Draws the PadCoding icons (a ">_" prompt on a rounded orange square) as PNG files,
// so the repo needs no image editor. Run: npm run icons
//   assets/icon.png         256px app / installer icon
//   assets/tray.png         32px tray icon (home network only)
//   assets/tray-online.png  32px tray icon with a green dot (internet access on)

import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets');

const BG = [0xd9, 0x77, 0x57];
const FG = [0xff, 0xff, 0xff];
const DOT = [0x3f, 0xc1, 0x6a];

function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Color of a point in the unit square [0,1]^2, or null if transparent. */
function shade(x, y, withDot) {
  if (withDot && Math.hypot(x - 0.8, y - 0.8) < 0.2) {
    return Math.hypot(x - 0.8, y - 0.8) < 0.15 ? DOT : FG;
  }
  // Rounded square
  const r = 0.2, m = 0.02;
  const cx = Math.min(Math.max(x, m + r), 1 - m - r);
  const cy = Math.min(Math.max(y, m + r), 1 - m - r);
  if (Math.hypot(x - cx, y - cy) > r) return null;
  // ">" chevron and "_" underscore
  const w = 0.065;
  if (distToSegment(x, y, 0.27, 0.3, 0.47, 0.5) < w || distToSegment(x, y, 0.47, 0.5, 0.27, 0.7) < w) return FG;
  if (x > 0.52 && x < 0.76 && y > 0.63 && y < 0.63 + 2 * w) return FG;
  return BG;
}

function render(size, withDot) {
  const ss = 4; // supersampling for smooth edges
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = shade((x + (sx + 0.5) / ss) / size, (y + (sy + 0.5) / ss) / size, withDot);
          if (!c) continue;
          r += c[0]; g += c[1]; b += c[2]; a += 255;
        }
      }
      const n = ss * ss;
      const covered = a / 255;
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = covered ? Math.round(r / covered) : 0;
      raw[o + 1] = covered ? Math.round(g / covered) : 0;
      raw[o + 2] = covered ? Math.round(b / covered) : 0;
      raw[o + 3] = Math.round(a / n);
    }
  }
  return png(size, size, raw);
}

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (const byte of buf) {
    c = (crc ^ byte) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function png(w, h, raw) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'icon.png'), render(256, false));
fs.writeFileSync(path.join(OUT, 'tray.png'), render(32, false));
fs.writeFileSync(path.join(OUT, 'tray-online.png'), render(32, true));
console.log('icons written to', OUT);
