// Scrapes permits.paysmarti.co.uk and writes data.json
// Run: node scraper.mjs  (requires PORTAL_USERNAME and PORTAL_PASSWORD env vars)
import { chromium } from "playwright";
import fs from "fs";

const BASE = "https://permits.paysmarti.co.uk/acct/newcastlecc/";
const user = process.env.PORTAL_USERNAME;
const pass = process.env.PORTAL_PASSWORD;
if (!user || !pass) { console.error("Set PORTAL_USERNAME and PORTAL_PASSWORD"); process.exit(1); }

function parsePermitsText(text) {
  // Same parser as the manual tool: splits the My permits page into permit blocks
  const permits = [];
  const blocks = text.split(/(?=Permit type)/i).filter(b => /Permit number/i.test(b));
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const find = (label) => {
      const i = lines.findIndex(l => l.toLowerCase().startsWith(label.toLowerCase()));
      if (i < 0) return "";
      const same = lines[i].slice(label.length).replace(/^[:\s]+/, "");
      return same || lines[i + 1] || "";
    };
    const vi = lines.findIndex(l => l.toLowerCase() === "vehicles");
    const stop = ["permit number", "application date", "valid until"];
    const vehicles = [];
    if (vi >= 0) for (let i = vi + 1; i < lines.length; i++) {
      if (stop.includes(lines[i].toLowerCase())) break;
      const v = lines[i].replace(/\s/g, "").toUpperCase();
      if (/^[A-Z]{2}\d{2}[A-Z]{3}$/.test(v)) vehicles.push(v);
    }
    const validUntil = (find("Valid until") || "").match(/(\d{2}\/\d{2}\/\d{4})/)?.[1] || "";
    const permitNumber = find("Permit number");
    if (permitNumber && vehicles.length) permits.push({
      permitNumber,
      permitType: find("Permit type"),
      location: find("Location"),
      applicationDate: find("Application date"),
      validUntil,            // dd/mm/yyyy
      vehicles,
    });
  }
  return permits;
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.goto(BASE, { waitUntil: "networkidle" });

  try {
    // Login form: adjust selectors if needed (check debug-page.txt)
    await page.fill('input[name*="user" i], input[type="email"], input[type="text"]', user);
    await page.fill('input[type="password"]', pass);
    await page.click('input[type="submit"], button[type="submit"]');
    await page.waitForLoadState("networkidle");

    // Open "My permits"
    await page.click('text=My permits');
    await page.waitForLoadState("networkidle");
  } catch (e) {
    console.error("Navigation failed:", e.message);
  } finally {
    // Always saved, whatever happened: appears as run artifacts in the Actions tab
    fs.writeFileSync("debug-page.txt", await page.evaluate(() => document.body.innerText));
    await page.screenshot({ path: "debug-page.png", fullPage: true });
  }

  const text = await page.evaluate(() => document.body.innerText);
  const permits = parsePermitsText(text);
  if (!permits.length) { console.error("No permits parsed - check debug-page.txt"); process.exit(1); }

  fs.writeFileSync("data.json", JSON.stringify({
    updatedAt: new Date().toISOString(),
    permits,
  }, null, 2));
  console.log(`Wrote ${permits.length} permits`);
} finally {
  await browser.close();
}
