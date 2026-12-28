import { expect, test, type Page } from "@playwright/test";
import { expectForecastWindow, navigateOwner, openFinancialSection } from "./navigation.js";

async function roth(page: Page, rate: string, sponsor: string) {
  test.setTimeout(150_000);
  // Observe the actual final worker response, never substitute a result.
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    const watched = new WeakSet<Worker>();
    Worker.prototype.postMessage = function (message: any, options?: any) {
      if (!watched.has(this)) {
        watched.add(this);
        this.addEventListener("message", ({ data }) => {
          if (data.operation !== "baseline_forecast") return;
          for (const item of data.result?.diagnostics ?? []) {
            if (item.code === "RULE_INPUT_INVALID") console.info("Synthetic rule", item.code, item.entityType, item.message, item.taxYear, item.fieldPath, item.ruleKind, item.positionId, item.incomeId);
          }
        });
      }
      post.call(this, message, options);
    };
  });
  page.on("console", event => { if (event.text().startsWith("Synthetic rule")) console.log(event.text()); });
  await page.goto("/");
  await page.getByRole("button", { name: "Use synthetic example", exact: true }).click();
  await navigateOwner(page, "Plan", "Current Plan");
  await page.getByLabel("Simulation end", { exact: true }).fill("2027-01-01");
  await expectForecastWindow(page, "2026-01-01", "2027-01-01", 12);
  await navigateOwner(page, "Net Worth", "Investments & retirement");
  await page.getByRole("button", { name: "Manage contributions to RETIREMENT-DEMO", exact: true }).first().click();
  const form = page.getByRole("region", { name: "Saved payroll contributions" });
  await expect(form.getByLabel("Payroll contribution character", { exact: true })).toHaveValue("roth_401k");
  await form.getByLabel("Payroll salary", { exact: true }).selectOption({ label: "Example salary" });
  await form.getByLabel("Payroll contribution rate", { exact: true }).fill(rate);
  await form.getByLabel("Employer / plan group", { exact: true }).fill(sponsor);
  await expect(form.getByRole("button", { name: /Review 2026 annual pay eligible/ })).toBeVisible();
  await form.getByRole("button", { name: "Save payroll contribution", exact: true }).click();
  await expect(form.getByText(/^Saved payroll: roth 401k to RETIREMENT-DEMO/)).toBeVisible();
  return form;
}

const priority = (page: Page) => page.getByRole("alert", { name: "Priority correction" });
const annual = (page: Page) => priority(page).getByRole("button", { name: /Review 2026 annual pay eligible for this plan · Synthetic Tools/ });
const dialog = (page: Page) => page.getByRole("dialog", { name: "Edit Annual pay eligible for this plan" });
async function supply(page: Page, amount: string) {
  await annual(page).click();
  await expect(dialog(page)).toContainText("Taylor Example · 2026 · Synthetic Tools");
  const pay = dialog(page).getByLabel("Annual pay eligible for this plan", { exact: true });
  await expect(pay).toBeFocused();
  await pay.fill(amount);
  await dialog(page).getByText("Confirm & save fact").click();
}
for (const width of [1440, 390]) test.describe("Roth 401(k) " + width, () => {
  test.use({ viewport: { width, height: width === 390 ? 844 : 900 }, hasTouch: width === 390 });
  test("missing plan pay, exact links, optional log and financial recovery", async ({ page }, info) => {
    const evidence: string[] = [];
    page.on("console", event => { if (event.text().startsWith("Synthetic rule")) evidence.push(event.text()); });
    const form = await roth(page, "5", "Synthetic Tools");
    await expect(priority(page)).toContainText("Roth 401(k) contribution · 2026", { timeout: 30_000 });
    await expect(priority(page)).toContainText("Annual pay eligible for this plan is not established");
    expect(evidence.join(" ")).toContain("RULE_INPUT_INVALID contribution PLAN_COMPENSATION_REQUIRED 2026 facts 401k_additions 90000000-0000-4000-8000-000000000009 90000000-0000-4000-8000-000000000005");
    await expect(priority(page)).not.toContainText(/RULE_INPUT|PLAN_COMPENSATION|90000000-/);
    await page.evaluate(() => window.scrollTo(0,0));
    await page.screenshot({ path: info.outputPath("roth-blocked.png"), fullPage: true });
    await page.locator(".priority-pane").screenshot({ path: info.outputPath("cause.png") });
    const records = priority(page).locator(".record-group > summary");
    if (width === 390) await records.tap();
    else await records.press("Enter");
    for (const name of ["Taylor Example", "Example salary", "Workplace Roth retirement", "RETIREMENT-DEMO", "401(k) annual additions", "401(k) elective deferrals"])
      await expect(priority(page).getByText(name, { exact: true })).toBeVisible();
    const income = priority(page).getByRole("button", { name: "Example salary" });
    await income.press("Enter");
    await expect(page.getByRole("dialog", { name: "Edit Income" }).getByLabel("Amount", { exact: true })).toHaveValue("9000.00");
    await page.keyboard.press("Escape");
    await expect(income).toBeFocused();
    const logs = page.locator(".priority-pane").getByRole("button", { name: "Error Logs", exact: true });
    await logs.press("Enter");
    const panel = page.getByRole("region", { name: "Error investigation" });
    await expect(panel).toBeFocused();
    await expect(panel.getByRole("button", { name: "RETIREMENT-DEMO" })).toBeVisible();
    await panel.getByText("Technical evidence", { exact: true }).first().click();
    await expect(panel).toContainText("PLAN_COMPENSATION_REQUIRED");
    await panel.screenshot({ path: info.outputPath("investigation.png") });
    await page.screenshot({ path: info.outputPath("roth-logs.png"), fullPage: true });
    await page.keyboard.press("Escape");
    await expect(logs).toBeFocused();
    await annual(page).press("Enter");
    await page.keyboard.press("Escape");
    await expect(annual(page)).toBeFocused();
    if (width === 390) {
      await page.addStyleTag({ content: "html {font-size:200%}" });
      await page.screenshot({ path: info.outputPath("roth-200.png"), fullPage: true });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    }
    await supply(page, "54000");
    await expectForecastWindow(page, "2026-01-01", "2027-01-01", 12);
    await expect(form.getByLabel("Payroll contribution rate", { exact: true })).toHaveValue("5");
    await openFinancialSection(page, "Annual contribution allowance");
    const table = page.getByRole("region", { name: "Contribution capacity" });
    // The example starts July at $9,000 with 3% effective annual growth.
    // Each monthly paycheck is rounded to cents before applying 5%.
    const usageCents = 45000 + 45111 + 45222 + 45334 + 45446 + 45558;
    await expect(table.getByRole("row").filter({ hasText: "24500" }).getByRole("cell").nth(4)).toHaveText(String(Math.floor(usageCents / 100)) + "." + usageCents % 100);
    await table.screenshot({ path: info.outputPath("usage.png") });
    await page.screenshot({ path: info.outputPath("roth-corrected.png"), fullPage: true });
  });
});

test("a known annual limit rejects an excessive payroll request and opens that allocation", async ({ page }) => {
  const form = await roth(page, "40", "Synthetic Tools");
  await supply(page, "1000");
  await expect(priority(page)).toContainText("exceeds the remaining annual allowance", { timeout: 30_000 });
  await priority(page).getByRole("button", { name: "Fix this" }).click();
  const rate = form.getByLabel("Payroll contribution rate", { exact: true });
  await expect(rate).toBeFocused();
  await rate.fill("1");
  await form.getByRole("button", { name: "Save payroll contribution" }).click();
  await expectForecastWindow(page, "2026-01-01", "2027-01-01", 12);
});
