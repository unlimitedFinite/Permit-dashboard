// Scrapes permits.paysmarti.co.uk and writes data.json
// Run: node scraper.mjs  (requires PORTAL_USERNAME and PORTAL_PASSWORD env vars)
//
// Validity rules, from the portal's AngularJS markup:
// - On "My permits" each permit is a tr[ng-repeat="permit in permits"]; it is
//   valid only when its "Vehicles" button (the car glyph) is VISIBLE.
// - On the permit page, the active vehicle is the row containing the green
//   "Active" icon-holder with the glyphicon-check icon.
import { chromium } from "playwright";
import fs from "fs";

const BASE = process.env.BASE_URL || "https://permits.paysmarti.co.uk/acct/newcastlecc/";
const user = process.env.PORTAL_USERNAME;
const pass = process.env.PORTAL_PASSWORD;
if (!user || !pass) { console.error("Set PORTAL_USERNAME and PORTAL_PASSWORD"); process.exit(1); }

const PERMIT_ROW = 'tr[ng-repeat="permit in permits"]';
const VEHICLES_BUTTON = 'button[title="Vehicles"]';
const VEHICLE_ROW = 'tr[ng-repeat="vehicle in details.vehicles"]';
const ACTIVE_ICON = 'div.icon-holder.green[title="Active"][aria-hidden="false"] span.glyphicon-check';
// <a href="" ng-click="navigateToPath('/MyPermits', false, true)"> ... My permits ...</a>
const MY_PERMITS_TILE = 'a[ng-click*="/MyPermits"]';

// The list shell shows the "Permit number" column header before any data
// arrives, so wait for the grid's item count ("Total items : N") instead.
// Note: regexes in evaluate/waitForFunction are inlined because those run in the page.
const networkErrors = [];

// Details of the vehicles marked Active on a permit page: every visible data
// cell (registration, colour, make, model, ...) except "N/A" placeholders
async function getActiveVehicles(page) {
  const active = [];
  for (const row of await page.$$(VEHICLE_ROW)) {
    if (!await row.$(ACTIVE_ICON)) continue;
    const details = {};
    for (const cell of await row.$$('td[data-content]')) {
      const key = await cell.getAttribute("data-content");
      const value = ((await cell.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim();
      if (key && value && value !== "N/A" && await cell.isVisible()) details[key] = value;
    }
    if (details["Registration"]) {
      details["Registration"] = details["Registration"].replace(/\s/g, "").toUpperCase();
      active.push(details);
    }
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

// Permit fields straight from its row on the My permits list
async function parsePermitRow(row) {
  const cell = async (content) =>
    ((await row.locator(`td[data-content="${content}"]`).first().innerText().catch(() => "")) || "")
      .replace(/\s+/g, " ").trim();
  const status = (await row.locator("td.status").first().innerText().catch(() => "")) || "";
  return {
    permitNumber: await cell("Permit number"),
    permitType: await cell("Permit type"),
    location: await cell("Location"),
    applicationDate: await cell("Application date"),
    validUntil: (status.match(/\d{2}\/\d{2}\/\d{4}/) || [])[0] || "",  // dd/mm/yyyy
    status: status.replace(/\s+/g, " ").trim(),
  };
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

  const rowCount = await page.locator(PERMIT_ROW).count();
  if (!rowCount) throw new Error("No permits found on the list");
  const bodyText = await page.evaluate(() => document.body.innerText);
  const totalItems = +((bodyText.match(/total items[\s:]*(\d+)/i) || [])[1] || rowCount);
  if (totalItems > rowCount) {
    console.log(`Warning: ${totalItems} permits in total but only ${rowCount} rows on this page (pagination)`);
  }

  const permits = [];
  for (let i = 0; i < rowCount; i++) {
    if (i > 0) {
      // Return via the home page rather than relying on URL/history behaviour
      await page.goto(BASE, { waitUntil: "networkidle" });
      await openPermitsList(page);
    }
    const row = page.locator(PERMIT_ROW).nth(i);
    await row.waitFor({ timeout: 15000 });
    const button = row.locator(VEHICLES_BUTTON).first();
    // No car glyph, or a hidden one (permit.showVehicle false): not a valid permit
    if (!await button.count() || !await button.isVisible()) continue;
    const details = await parsePermitRow(row);
    await button.click();
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForSelector(VEHICLE_ROW, { timeout: 30000 })
      .catch(() => { throw new Error(`Permit page did not load for ${details.permitNumber || `row ${i + 1}`}`); });
    const vehicles = await getActiveVehicles(page);
    permits.push({ ...details, vehicles });
    console.log(`Permit ${details.permitNumber}: active vehicles = ${vehicles.map(v => v.Registration).join(", ") || "none"}`);
  }

  if (!permits.length) throw new Error("No valid permits found (no visible car glyph)");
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
