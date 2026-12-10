/**
 * Generates small WebP thumbnails for all card artwork.
 *
 * Source: public/images/cards/*.webp        (full resolution, ~200-550 KB each)
 * Output: public/images/cards/thumbs/*.webp (480 px wide, ~15-30 KB each)
 *
 * Thumbs are what hand / board cards load in Illustrated view; the full-size
 * art is only fetched when a card is inspected or zoomed.
 *
 * Run manually via `npm run images:thumbs`, or automatically as part of
 * `npm run build`. Files whose thumbnail is already newer than the source
 * are skipped so repeated builds stay fast.
 */
import sharp from 'sharp';
import { mkdir, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const SRC_DIR      = path.resolve(process.cwd(), 'public/images/cards');
const OUT_DIR      = path.resolve(SRC_DIR, 'thumbs');
const THUMB_WIDTH  = 480;
const THUMB_QUALITY = 60;

async function main() {
  await mkdir(OUT_DIR, { recursive: true });

  const entries = await readdir(SRC_DIR, { withFileTypes: true });
  const files = entries
    .filter((e) => e.isFile() && e.name.endsWith('.webp'))
    .map((e) => e.name);

  if (files.length === 0) {
    console.log('generate-card-thumbs: no .webp sources found in', SRC_DIR);
    return;
  }

  let generated = 0;
  let skipped   = 0;
  let bytesOut  = 0;

  for (const name of files) {
    const srcPath = path.join(SRC_DIR, name);
    const outPath = path.join(OUT_DIR, name);

    // Skip when the thumb is already up to date (source hasn't changed since).
    try {
      const [srcStat, outStat] = await Promise.all([stat(srcPath), stat(outPath)]);
      if (outStat.mtimeMs >= srcStat.mtimeMs) {
        skipped++;
        bytesOut += outStat.size;
        continue;
      }
    } catch {
      // Output missing -> generate below.
    }

    await sharp(srcPath)
      .resize({ width: THUMB_WIDTH, withoutEnlargement: true })
      .webp({ quality: THUMB_QUALITY })
      .toFile(outPath);

    generated++;
  }

  for (const name of files) {
    try {
      const s = await stat(path.join(OUT_DIR, name));
      bytesOut += s.size;
    } catch { /* ignore */ }
  }

  console.log(
    `generate-card-thumbs: ${generated} generated, ${skipped} skipped ` +
    `(total thumbs: ${(bytesOut / 1024 / 1024).toFixed(2)} MB)`
  );
}

main().catch((err) => {
  console.error('generate-card-thumbs failed:', err);
  process.exit(1);
});
