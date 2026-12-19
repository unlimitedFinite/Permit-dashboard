// Scrapes permits.paysmarti.co.uk and writes data.json
// Run: node scraper.mjs  (requires PORTAL_USERNAME and PORTAL_PASSWORD env vars)
//
// Validity rules, from the portal's AngularJS markup:
// - On "My permits", only permits showing the car glyph are valid.
// - On a permit page, the active vehicle is the row containing the green
//   "Active" icon-holder with the glyphicon-check icon.
import { chromium } from "playwright";
import fs from "fs";

const BASE = process.env.BASE_URL || "https://permits.paysmarti.co.uk/acct/newcastlecc/";
const user = process.env.PORTAL_USERNAME;
const pass = process.env.PORTAL_PASSWORD;
if (!user || !pass) { console.error("Set PORTAL_USERNAME and PORTAL_PASSWORD"); process.exit(1); }

const CAR_GLYPH = "span.glyphicons-car, span.glyphicon-car";
const VEHICLE_ROW = 'tr[ng-repeat="vehicle in details.vehicles"]';
const ACTIVE_ICON = 'div.icon-holder.green[title="Active"][aria-hidden="false"] span.glyphicon-check';

function parsePermitDetails(text) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const find = (label) => {
    const i = lines.findIndex(l => l.toLowerCase().startsWith(label.toLowerCase()));
    if (i < 0) return "";
    const same = lines[i].slice(label.length).replace(/^[:\s]+/, "");
    return same || lines[i + 1] || "";
  };
  const validUntil = (find("Valid until") || "").match(/(\d{2}\/\d{2}\/\d{4})/)?.[1] || "";
  return {
    permitNumber: find("Permit number"),
    permitType: find("Permit type"),
    location: find("Location"),
    applicationDate: find("Application date"),
    validUntil,            // dd/mm/yyyy
  };
}

// Registrations of the vehicles marked Active on a permit page
async function getActiveVehicles(page) {
  const active = [];
  for (const row of await page.$$(VEHICLE_ROW)) {
    const plate = await row.$eval('td[data-content="Registration"]', el => el.textContent.trim()).catch(() => "");
    if (plate && await row.$(ACTIVE_ICON)) active.push(plate.replace(/\s/g, "").toUpperCase());
  }
  return active;
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.goto(BASE, { waitUntil: "networkidle" });

  await page.fill('input[name*="user" i], input[type="email"], input[type="text"]', user);
  await page.fill('input[type="password"]', pass);
  await page.click('input[type="submit"], button[type="submit"]');
  await page.waitForLoadState("networkidle");

  // Open "My permits" and remember the list URL to return to between permits
  await page.click('text=My permits');
  await page.waitForLoadState("networkidle");
  const listUrl = page.url();

  // Always saved: appears as a run artifact in the Actions tab
  fs.writeFileSync("debug-page.txt", await page.evaluate(() => document.body.innerText));
  await page.screenshot({ path: "debug-page.png", fullPage: true });

  const glyphCount = await page.locator(CAR_GLYPH).count();
  if (!glyphCount) { console.error("No valid permits found - check debug-page.txt"); process.exit(1); }
  console.log(`Found ${glyphCount} valid permit(s)`);

  const permits = [];
  for (let i = 0; i < glyphCount; i++) {
    await page.goto(listUrl, { waitUntil: "networkidle" });
    await page.locator(CAR_GLYPH).nth(i).click();
    await page.waitForLoadState("networkidle");
    await page.waitForSelector(VEHICLE_ROW, { timeout: 15000 }).catch(() => {});
    const details = parsePermitDetails(await page.evaluate(() => document.body.innerText));
    const vehicles = await getActiveVehicles(page);
    permits.push({ ...details, vehicles });
    console.log(`Permit ${details.permitNumber || `#${i}`}: active vehicles = ${vehicles.join(", ") || "none"}`);
  }

  fs.writeFileSync("data.json", JSON.stringify({
    updatedAt: new Date().toISOString(),
    permits,
  }, null, 2));
  console.log(`Wrote ${permits.length} permits`);
} finally {
  await browser.close();
}
