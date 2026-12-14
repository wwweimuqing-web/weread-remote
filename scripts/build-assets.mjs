import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const ICONS_DIR = path.join(ROOT_DIR, 'extension', 'icons');

/** Precompute CRC32 lookup table for PNG chunks. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const lenBytes = Buffer.alloc(4);
  lenBytes.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBytes = Buffer.alloc(4);
  crcBytes.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBytes, typeBytes, data, crcBytes]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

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
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type 0
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

function setPixel(rgba, width, x, y, r, g, b, a = 255) {
  if (x < 0 || y < 0 || x >= width) return;
  const idx = (y * width + x) * 4;
  rgba[idx] = r;
  rgba[idx + 1] = g;
  rgba[idx + 2] = b;
  rgba[idx + 3] = a;
}

function isInsideRoundedRect(x, y, size, radius) {
  const dx = Math.max(radius - x, 0, x - (size - 1 - radius));
  const dy = Math.max(radius - y, 0, y - (size - 1 - radius));
  return dx * dx + dy * dy <= radius * radius;
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const radius = Math.max(3, Math.round(size * 0.22));

  // Background rounded tile (#112222) with teal book + remote wave motif (#2dd4bf)
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (!isInsideRoundedRect(x, y, size, radius)) {
        setPixel(rgba, size, x, y, 0, 0, 0, 0);
        continue;
      }

      const nx = x / size;
      const ny = y / size;

      // Subtle border highlight
      const edgeDist = Math.min(nx, 1 - nx, ny, 1 - ny);
      if (edgeDist < 0.04) {
        setPixel(rgba, size, x, y, 30, 64, 64, 255);
      } else {
        setPixel(rgba, size, x, y, 17, 34, 34, 255);
      }

      // Left & right stylized book pages
      const inLeftPage = nx >= 0.2 && nx <= 0.47 && ny >= 0.28 && ny <= 0.74;
      const inRightPage = nx >= 0.53 && nx <= 0.8 && ny >= 0.28 && ny <= 0.74;
      const inSpine = nx > 0.47 && nx < 0.53 && ny >= 0.31 && ny <= 0.72;

      if (inLeftPage || inRightPage) {
        // Cut subtle text lines inside pages for crispness on larger icons
        const lineBand = size >= 32 && ((ny > 0.37 && ny < 0.42) || (ny > 0.48 && ny < 0.53) || (ny > 0.59 && ny < 0.64));
        const inLineMargin = (nx >= 0.26 && nx <= 0.42) || (nx >= 0.58 && nx <= 0.74);
        if (lineBand && inLineMargin) {
          setPixel(rgba, size, x, y, 17, 34, 34, 255);
        } else {
          setPixel(rgba, size, x, y, 45, 212, 191, 255);
        }
      } else if (inSpine) {
        setPixel(rgba, size, x, y, 20, 148, 134, 255);
      }

      // Remote signal dot at top center
      const dcx = nx - 0.5;
      const dcy = ny - 0.17;
      if (dcx * dcx + dcy * dcy <= 0.055 * 0.055) {
        setPixel(rgba, size, x, y, 153, 246, 228, 255);
      }
    }
  }

  return encodePng(size, size, rgba);
}

async function downloadIfMissing(url, destPath) {
  try {
    const stat = await fs.stat(destPath);
    if (stat.isFile() && stat.size > 1_000_000) {
      console.log(`Skipped existing ${path.relative(ROOT_DIR, destPath)} (${stat.size} bytes)`);
      return;
    }
  } catch {
    // Proceed to download
  }

  console.log(`Downloading ${path.basename(destPath)}...`);
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(destPath, buf);
  console.log(`Saved ${path.relative(ROOT_DIR, destPath)} (${buf.length} bytes)`);
}

async function bundleMediaPipeAssets() {
  const pkgDir = path.join(ROOT_DIR, 'node_modules', '@mediapipe', 'tasks-vision');
  const outBase = path.join(ROOT_DIR, 'extension', 'vendor', 'mediapipe');
  const outWasm = path.join(outBase, 'wasm');
  const outModels = path.join(outBase, 'models');

  await fs.mkdir(outWasm, { recursive: true });
  await fs.mkdir(outModels, { recursive: true });

  await fs.copyFile(
    path.join(pkgDir, 'vision_bundle.mjs'),
    path.join(outBase, 'vision_bundle.mjs')
  );
  console.log('Copied extension/vendor/mediapipe/vision_bundle.mjs');

  const wasmEntries = await fs.readdir(path.join(pkgDir, 'wasm'));
  for (const name of wasmEntries) {
    if (name.endsWith('.js') || name.endsWith('.wasm')) {
      await fs.copyFile(path.join(pkgDir, 'wasm', name), path.join(outWasm, name));
      console.log(`Copied extension/vendor/mediapipe/wasm/${name}`);
    }
  }

  await downloadIfMissing(
    'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
    path.join(outModels, 'face_landmarker.task')
  );
  await downloadIfMissing(
    'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
    path.join(outModels, 'hand_landmarker.task')
  );
}

async function bundleQrAsset() {
  const srcPath = path.join(ROOT_DIR, 'node_modules', 'uqr', 'dist', 'index.mjs');
  const destPath = path.join(ROOT_DIR, 'extension', 'vendor', 'uqr.mjs');
  await fs.mkdir(path.dirname(destPath), { recursive: true });
  await fs.copyFile(srcPath, destPath);
  console.log('Copied extension/vendor/uqr.mjs');
}

async function main() {
  await fs.mkdir(ICONS_DIR, { recursive: true });
  const sizes = [16, 48, 128];
  for (const size of sizes) {
    const pngBuffer = renderIcon(size);
    const outPath = path.join(ICONS_DIR, `icon${size}.png`);
    await fs.writeFile(outPath, pngBuffer);
    console.log(`Generated ${path.relative(ROOT_DIR, outPath)} (${pngBuffer.length} bytes)`);
  }
  await bundleMediaPipeAssets();
  await bundleQrAsset();
}

main().catch((err) => {
  console.error('Failed to build assets:', err);
  process.exit(1);
});
