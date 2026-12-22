// Draws the page's icons with Chromium, into site/: the installed app's, which manifest.json names, and favicon.ico,
// which browsers ask for by themselves. They're committed, since the page has no build step. To change them, edit
// icon() and run:
//
//   node dashboard/icons.js
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const SITE = path.join(__dirname, "site");

// A factory with its lights on, in the page's colors, on a square 512 units wide around 0,0. `scale` sizes the factory,
// and `radius` rounds the square's corners.
const icon = (size, { scale, radius }) => `
  <svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="-256 -256 512 512">
    <rect x="-256" y="-256" width="512" height="512" rx="${radius}" fill="#191919"/>
    <g transform="scale(${scale})">
      <path d="M-148 132V-24l88 56v-56l88 56v-56l56 36v-144h64v264z" fill="#ffffff"/>
      ${[-106, -19, 68].map((x) => `<rect x="${x}" y="62" width="38" height="38" rx="4" fill="#0aac23"/>`).join("")}
    </g>
  </svg>`;
const ROUNDED = { scale: 1.18, radius: 96 };
// Android cuts its own shape out of this one, at least a circle 80% as wide, so the factory stays well inside that.
const MASKABLE = { scale: 0.88, radius: 0 };

// An .ico file: a header, then 16 bytes for each picture, with its size and where it starts, then the pictures, as PNGs.
function ico(pictures) {
  let offset = 6 + 16 * pictures.length;
  const entries = pictures.map(([size, png]) => {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size, 0);
    entry.writeUInt8(size, 1);
    entry.writeUInt16LE(1, 4); // color planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += png.length;
    return entry;
  });
  return Buffer.concat([Buffer.from([0, 0, 1, 0, pictures.length, 0]), ...entries, ...pictures.map(([, png]) => png)]);
}

async function main() {
  const browser = await chromium.launch();
  try {
    const draw = async (size, look) => {
      const page = await browser.newPage({ viewport: { width: size, height: size } });
      await page.setContent(`<style>body { margin: 0 } svg { display: block }</style>${icon(size, look)}`);
      return page.screenshot({ omitBackground: true });
    };
    fs.mkdirSync(path.join(SITE, "icons"), { recursive: true });
    fs.writeFileSync(path.join(SITE, "icons/icon-192.png"), await draw(192, ROUNDED));
    fs.writeFileSync(path.join(SITE, "icons/icon-512.png"), await draw(512, ROUNDED));
    fs.writeFileSync(path.join(SITE, "icons/maskable-512.png"), await draw(512, MASKABLE));
    const small = [];
    for (const size of [16, 32, 48]) small.push([size, await draw(size, ROUNDED)]);
    fs.writeFileSync(path.join(SITE, "favicon.ico"), ico(small));
  } finally {
    await browser.close();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
