// HD-C walk: the Release action on the Room page, as a PM and as an engineer.
import { readFileSync } from "node:fs";
import { chromium } from "~/.npm/_npx/9833c18b2d85bc59/node_modules/playwright/index.mjs";

const W = "~/Documents/cocurrent live/.cocurrent-local/hdc-walk";
const AXE = "~/Documents/remotify/xoxoday-monorepo/node_modules/axe-core/axe.min.js";
const BASE = "http://127.0.0.1:4392";
const PASSWORD = /Password for every account: (\S+)/.exec(readFileSync(`${W}/seed.txt`, "utf8"))[1];
const { billing, room } = JSON.parse(readFileSync(`${W}/walk-info.json`, "utf8"));
const results = [];
const check = (name, ok, extra = "") => results.push(`${ok ? "PASS" : "FAIL"} ${name}${extra ? ` (${extra})` : ""}`);
const browser = await chromium.launch({ channel: "chrome", headless: true });

async function session(username, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, bypassCSP: true, ...options });
  const page = await context.newPage();
  await page.goto(`${BASE}/sign-in`);
  await page.fill("#username", username);
  await page.fill("#password", PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForSelector("text=Choose a project");
  return { context, page };
}
const settle = async (page) => {
  await page.waitForTimeout(200);
  await page.waitForFunction(() => document.querySelector(".skeleton") === null, null, { timeout: 10000 });
  await page.waitForTimeout(100);
};
async function axe(page, label) {
  await page.addScriptTag({ path: AXE });
  const found = await page.evaluate(async () => {
    const r = await window.axe.run(document, { runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] });
    return r.violations.map((v) => `${v.id} x${v.nodes.length}: ${v.nodes[0]?.target?.join(" ")}`);
  });
  check(`axe: ${label}`, found.length === 0, found.join(" | "));
}
const roomUrl = `${BASE}/p/${billing}/rooms/${room}`;

{
  const { context, page } = await session("demo-engineer");
  await page.goto(roomUrl);
  await settle(page);
  const n = await page.locator("button:has-text('Release')").count();
  check("an engineer sees no Release action", n === 0, String(n));
  await context.close();
}
for (const scheme of ["light", "dark"]) {
  const { context, page } = await session("demo-pm", { colorScheme: scheme });
  await page.goto(roomUrl);
  await settle(page);
  const row = page.locator("li.row", { hasText: "Maya Chen" });
  const sub = await row.locator(".row-sub").first().innerText();
  check(`${scheme}: the PM sees the engineer working, not seen, with a claim`, /Working, not seen/i.test(sub) && (await row.locator(".claims li").count()) === 1, sub);
  const btn = row.locator("button:has-text('Release')");
  check(`${scheme}: the PM sees Release on that row`, (await btn.count()) === 1);
  await page.screenshot({ path: `${W}/shots/01-room-${scheme}.png`, fullPage: true });
  await btn.focus();
  await page.keyboard.press("Enter");
  await page.waitForSelector("dialog[open]");
  const focused = await page.evaluate(() => document.activeElement?.id);
  check(`${scheme}: the dialog opens from the keyboard with focus on the reason`, focused === "release-reason", String(focused));
  await axe(page, `${scheme}: release dialog`);
  await page.screenshot({ path: `${W}/shots/02-dialog-${scheme}.png` });
  if (scheme === "light") {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
    const back = await page.evaluate(() => document.activeElement?.textContent?.trim());
    check("Escape closes it and focus returns to Release", back === "Release", String(back));
    await context.close();
    continue;
  }
  await page.fill("#release-reason", "Away all week; the endpoint moves to Arjun.");
  await page.click("dialog button[type='submit']");
  await page.waitForSelector("dialog[open]", { state: "detached" });
  await settle(page);
  const after = await row.locator(".row-sub").first().innerText();
  check("after release the row reads Left and claims nothing", /Left/.test(after) && /claims nothing/.test(after), after);
  check("the Release action is gone", (await row.locator("button:has-text('Release')").count()) === 0);
  await page.screenshot({ path: `${W}/shots/03-released-${scheme}.png`, fullPage: true });
  await page.goto(`${BASE}/p/${billing}`);
  await settle(page);
  const activity = await page.locator("body").innerText();
  check("the overview activity names the release", /released an absent session from a room/i.test(activity));
  await context.close();
}
await browser.close();
console.log(results.join("\n"));
