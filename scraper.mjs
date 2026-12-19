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
// <a href="" ng-click="navigateToPath('/MyPermits', false, true)"> ... My permits ...</a>
const MY_PERMITS_TILE = 'a[ng-click*="/MyPermits"]';

// The list shell shows the "Permit number" column header before any data
// arrives, so wait for the grid's item count ("Total items : N") instead.
// Note: regexes below are inlined because evaluate/waitForFunction run in the page.
const networkErrors = [];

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

// Page text, all links, network errors and a screenshot: uploaded as a workflow artifact
async function saveDebug(page) {
  const text = await page.evaluate(() => document.body.innerText).catch(() => "");
  const links = await page.$$eval("a", as => as.map(a => `${a.textContent.trim()} -> ${a.href}`)).catch(() => []);
  const debug = text + "\n\nLinks:\n" + links.join("\n")
    + "\n\nNetwork errors:\n" + (networkErrors.join("\n") || "none");
  fs.writeFileSync("debug-page.txt", debug);
  await page.screenshot({ path: "debug-page.png", fullPage: true }).catch(() => {});
}

const isListLoaded = (page) =>
  page.evaluate(() => /total items[\s:]*\d+/i.test(document.body.innerText)).catch(() => false);

// Open "My permits" via its home-page tile and wait for the list data to arrive
async function openPermitsList(page) {
  if (await isListLoaded(page)) return;
  const tile = page.locator(MY_PERMITS_TILE);
  if (await tile.count()) await tile.first().click();
  else await page.click("text=My permits");
  await page.waitForFunction(() => /total items[\s:]*\d+/i.test(document.body.innerText), null, { timeout: 30000 })
    .catch(() => { throw new Error("My permits list data did not load"); });
}

const browser = await chromium.launch();
const page = await browser.newPage();
page.on("requestfailed", req => networkErrors.push(`FAILED ${req.url()} ${req.failure()?.errorText || ""}`));
page.on("response", res => { if (res.status() >= 400) networkErrors.push(`${res.status()} ${res.url()}`); });
try {
  await page.goto(BASE, { waitUntil: "networkidle" });

  await page.fill('input[name*="user" i], input[type="email"], input[type="text"]', user);
  await page.fill('input[type="password"]', pass);
  await page.click('input[type="submit"], button[type="submit"]');
  await page.waitForLoadState("networkidle");
  if (await page.locator('input[type="password"]').count()) throw new Error("Login failed");

  await openPermitsList(page);
  await saveDebug(page);

  const glyphCount = await page.locator(CAR_GLYPH).count();
  if (!glyphCount) throw new Error("No valid permits found");
  console.log(`Found ${glyphCount} valid permit(s)`);

  const permits = [];
  for (let i = 0; i < glyphCount; i++) {
    if (i > 0) {
      // Return via the home page rather than relying on URL/history behaviour
      await page.goto(BASE, { waitUntil: "networkidle" });
      await openPermitsList(page);
    }
    await page.locator(CAR_GLYPH).nth(i).click();
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForSelector(VEHICLE_ROW, { timeout: 30000 })
      .catch(() => { throw new Error(`Permit page did not load for permit #${i + 1}`); });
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
} catch (e) {
  console.error("Scraper failed:", e.message);
  await saveDebug(page).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser.close();
}
