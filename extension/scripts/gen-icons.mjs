// Render the Xelt toolbar icons (16/32/48/128 PNG) from an SVG built on the
// app's logo mark: ink badge, white "V" glyph (client/assets/icon.svg), sun + pink dots.
import sharp from 'sharp';
import { mkdirSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(here, '../public/icons');
mkdirSync(out, { recursive: true });

const glyph =
  'M84.9907 51.8398H113.023V79.8718H84.9907V51.8398ZM84.9907 79.8718H113.023V107.904H84.9907V79.8718ZM84.9907 107.904H113.023V135.936H84.9907V107.904ZM84.9907 135.936H113.023V163.968H84.9907V135.936ZM113.023 163.968H141.055V192H113.023V163.968ZM141.055 135.936H169.087V163.968H141.055V135.936ZM141.055 107.904H169.087V135.936H141.055V107.904ZM141.055 79.8718H169.087V107.904H141.055V79.8718ZM141.055 51.8398H169.087V79.8718H141.055V51.8398Z';

const svg = `<svg width="256" height="256" viewBox="0 0 256 256" xmlns="http://www.w3.org/2000/svg">
  <rect x="8" y="8" width="240" height="240" rx="60" fill="#0A0A0A"/>
  <g transform="translate(1 6)"><path d="${glyph}" fill="#FAFAF8"/></g>
  <circle cx="205" cy="52" r="30" fill="#FF4FCB" stroke="#0A0A0A" stroke-width="10"/>
</svg>`;

for (const size of [16, 32, 48, 128]) {
  await sharp(Buffer.from(svg)).resize(size, size).png().toFile(resolve(out, `icon${size}.png`));
}
console.log('icons written to', out);
