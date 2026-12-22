// Draws the page's icons with Chromium, into site/: the installed app's, which manifest.json names, and favicon.ico,
// for browsers' tabs. They're committed, since the page has no build step. To change them, edit the drawings and NAME,
// and run:
//
//   node dashboard/icons.js
//
// Then put the new name in manifest.json and index.html, and delete the old pictures.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const SITE = path.join(__dirname, "site");
// Chrome looks at an installed app's icons again only when their addresses change, so a new look needs a new name.
const NAME = "robot";
const BLUE = "#2468c4", WHITE = "#ffffff", BLACK = "#191919", YELLOW = "#fbb315", SHADE = "#dd9400";

// An agent at work: a robot in a hard hat, on a square 512 units wide around 0,0. `scale` sizes the robot, and `radius`
// rounds the square's corners.
const robot = ({ scale, radius }) => `
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="-256 -256 512 512">
    <rect x="-256" y="-256" width="512" height="512" rx="${radius}" fill="${BLUE}"/>
    <g transform="scale(${scale})">
      <rect x="-156" y="34" width="26" height="72" rx="13" fill="${WHITE}"/>
      <rect x="130" y="34" width="26" height="72" rx="13" fill="${WHITE}"/>
      <path d="M-122 -14H122V96a62 62 0 0 1 -62 62H-60a62 62 0 0 1 -62 -62z" fill="${WHITE}"/>
      <circle cx="-54" cy="70" r="30" fill="${BLACK}"/>
      <circle cx="54" cy="70" r="30" fill="${BLACK}"/>
      <path d="M-112 -64C-112 -118 -68 -150 0 -150S112 -118 112 -64z" fill="${YELLOW}"/>
      <path d="M-26 -64V-146a18 18 0 0 1 18 -18H8a18 18 0 0 1 18 18V-64z" fill="${SHADE}"/>
      <rect x="-152" y="-78" width="304" height="48" rx="24" fill="${YELLOW}"/>
    </g>
  </svg>`;
const ROUNDED = robot({ scale: 1.14, radius: 96 });
// Android cuts its own shape out of this one, at least a circle 80% as wide, so the robot stays well inside that.
const MASKABLE = robot({ scale: 0.88, radius: 0 });
// For tabs 16 pixels wide, with each edge on a whole pixel. The other drawing would blur there, its eyes above all.
const TINY = `
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">
    <rect width="16" height="16" rx="3" fill="${BLUE}"/>
    <path d="M2 8h1v3h-1zM13 8h1v3h-1zM4 7h8v5.4a1.6 1.6 0 0 1 -1.6 1.6h-4.8a1.6 1.6 0 0 1 -1.6 -1.6z" fill="${WHITE}"/>
    <path d="M5 9h2v2h-2zM9 9h2v2h-2z" fill="${BLACK}"/>
    <path d="M4 5C4 3 5.8 2 8 2S12 3 12 5z" fill="${YELLOW}"/>
    <path d="M7 2h2v3h-2z" fill="${SHADE}"/>
    <rect x="3" y="4" width="10" height="2" rx="0.5" fill="${YELLOW}"/>
  </svg>`;

// An .ico file: a header, then 16 bytes for each picture, with its size and where it starts, then the pictures as PNGs.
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
    const draw = async (size, svg) => {
      const page = await browser.newPage({ viewport: { width: size, height: size } });
      await page.setContent(`<style>body { margin: 0 } svg { display: block; width: 100vw }</style>${svg}`);
      return page.screenshot({ omitBackground: true });
    };
    const save = (file, picture) => fs.writeFileSync(path.join(SITE, file), picture);
    save(`icons/${NAME}-192.png`, await draw(192, ROUNDED));
    save(`icons/${NAME}-512.png`, await draw(512, ROUNDED));
    save(`icons/${NAME}-maskable-512.png`, await draw(512, MASKABLE));
    const small = [[16, await draw(16, TINY)], [32, await draw(32, ROUNDED)], [48, await draw(48, ROUNDED)]];
    save("favicon.ico", ico(small));
  } finally {
    await browser.close();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
