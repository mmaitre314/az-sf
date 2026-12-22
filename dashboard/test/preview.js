// Takes a picture of the dashboard as a phone shows it, with dashboard/sample.json's runs and no Azure:
//
//   node dashboard/test/preview.js dashboard.png [dark]
"use strict";
const { FakeDashboardApi, FakeEntra, openPage, settle, start } = require("./fakes.js");

async function main([file, scheme = "light"]) {
  if (!file) throw new Error("usage: node dashboard/test/preview.js <file.png> [light|dark]");
  const site = await start();
  try {
    const entra = new FakeEntra(site.origin, { session: true });
    const { page, check } = await openPage(site, { entra, api: new FakeDashboardApi(entra), colorScheme: scheme,
      deviceScaleFactor: 2 });
    await page.clock.setFixedTime(Date.parse("2026-12-13T03:00:00Z")); // the sample's
    await page.goto(site.origin);
    await settle(page);
    await page.screenshot({ path: file, fullPage: true });
    await check();
  } finally {
    await site.stop();
  }
}

main(process.argv.slice(2)).catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
