import { expect, test, type Page } from "@playwright/test";
import { expectForecastWindow, navigateOwner } from "./navigation.js";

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
            if (item.code === "RULE_INPUT_INVALID") console.info("Synthetic rule", item.code, item.entityType, item.message, item.taxYear, item.fieldPath);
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
  await form.getByRole("button", { name: "Save payroll contribution", exact: true }).click();
  await expect(form.getByText(/^Saved payroll: roth 401k to RETIREMENT-DEMO/)).toBeVisible();
  return form;
}

for (const rate of ["5", "40"]) test("Roth 401(k) payroll at " + rate + "% with a new sponsor", async ({ page }, info) => {
  await roth(page, rate, "Synthetic Tools");
  const priority = page.getByRole("alert", { name: "Priority correction" });
  await expect(priority).toBeVisible({ timeout: 30_000 });
  await page.screenshot({ path: info.outputPath("roth-blocked.png"), fullPage: true });
  await expect(priority).toContainText("A calculation rule could not use the supplied facts.");
});
