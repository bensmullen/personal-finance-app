import { importDraft } from "./importDraft.js";
import { GOLDEN_HOUSEHOLD_IDS } from "../src/application/goldenHousehold.js";
import { createFlagshipHouseholdDraft, patchPersonalObject } from "../src/application/personalMvp.js";
import { test, expect, type Page } from "@playwright/test";
import { clickFinancialDestination, navigateOwner, saveCurrentModel } from "./navigation.js";

const status = (page: Page) => page.locator('.forecast-status[aria-label="Household forecast status"]');
const recovery = (page: Page) => page.getByRole("region", { name: "Forecast recovery" });
const priority = (page: Page) => page.getByRole("alert", { name: "Priority correction" });
const undo = (page: Page) => page.getByRole("button", { name: "Undo last local edit" });
async function settled(page: Page, end: string) {
  const state = status(page);
  await expect(state).toHaveAttribute("data-lifecycle", /^(completed|incomplete)$/, { timeout: 90_000 });
  await expect(state).toHaveAttribute("data-pending", "false");
  await expect(state).toHaveAttribute("data-requested-end", end);
  const id = await state.getAttribute("data-fingerprint");
  expect(id).toBeTruthy();
  await expect(state).toHaveAttribute("data-result-fingerprint", id!);
  await expect(recovery(page)).not.toContainText("Out of date");
  return id;
}
async function start(page: Page) {
  test.setTimeout(180_000);
  await page.goto("/");
  await page.getByRole("button", { name: "Use synthetic example", exact: true }).click();
  await navigateOwner(page, "Plan", "Current Plan");
  await page.getByLabel("Simulation end", { exact: true }).fill("2027-01-01");
  return settled(page, "2027-01-01");
}

for (const width of [1440, 390]) test.describe("Synthetic forecast recovery " + width, () => {
  test.use({ viewport: { width, height: width === 390 ? 844 : 900 }, hasTouch: width === 390 });
  test("a bad edit keeps the result and other edits, then correction and undo rerun the right window", async ({ page }, info) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const original = await start(page);
    const law = page.locator('[data-repair="lawScenario"]');
    await law.uncheck();
    const end = page.getByLabel("Simulation end", { exact: true });
    await end.fill("2026-01-01");
    await clickFinancialDestination(page, "Overview");
    await expect(page.locator(".task-readiness")).not.toHaveAttribute("open");
    await expect(recovery(page)).toContainText("Forecast needs attention");
    await expect(recovery(page)).toContainText("Out of date — not current");
    await expect(status(page)).toHaveAttribute("data-result-fingerprint", original!);
    // One retained annual close cannot draw a line segment. Require actual
    // closing-balance geometry as well as the retained result identity.
    for (const series of ["netWorth", "totalAssets", "totalLiabilities"]) {
      await expect(page.locator(`.calm-outlook [class*="chart-bar-${series}-"] .recharts-bar-rectangle .recharts-rectangle`).first()).toBeVisible();
    }
    await expect(priority(page)).toContainText("Simulation start");
    await expect(recovery(page)).toBeInViewport();
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: info.outputPath("viewport-" + width + ".png") });
    await page.screenshot({ path: info.outputPath("blocked-" + width + ".png"), fullPage: true });
    const all = recovery(page).getByRole("button", { name: "See all 2 issues" });
    if (width === 390) await all.tap();
    else await all.press("Enter");
    await expect(page.locator("#forecast-issues .recovery-row")).toHaveCount(2);
    await expect(page.locator("#forecast-issues")).toContainText("projected current-law");
    await page.screenshot({ path: info.outputPath("issues-" + width + ".png") });
    await recovery(page).getByText("Hide issues").click();
    const fix = priority(page).getByRole("button", { name: "Review forecast dates" });
    if (width === 390) await fix.tap();
    else await fix.press("Enter");
    await expect(end).toBeFocused();
    await expect(end).toBeInViewport();
    await expect(law).not.toBeChecked();
    await end.fill("2027-01-01");
    await clickFinancialDestination(page, "Cash");
    await priority(page).getByRole("button", { name: "Review setup" }).click();
    await expect(law).toBeFocused();
    await law.check();
    expect(await settled(page, "2027-01-01")).toBe(original);
    await end.fill("2026-12-01");
    expect(await settled(page, "2026-12-01")).not.toBe(original);
    await expect(page.locator(".forecast-undo")).toContainText("Simulation end to 2027-01-01");
    await undo(page).click();
    await expect(end).toHaveValue("2027-01-01");
    await expect(undo(page)).toHaveCount(0);
    expect(await settled(page, "2027-01-01")).toBe(original);
    await expect(law).toBeChecked();
    await expect(page.locator(".undo-feedback")).toContainText("Undid");
    expect(errors).toEqual([]);
  });

  test("enlarged text and collapsed clock correction remain usable", async ({ page }, info) => {
    await start(page);
    await page.addStyleTag({ content: "html { font-size: 200%; }" });
    await page.locator("summary").filter({ hasText: /^Forecast clock & conventions/ }).first().click();
    const cutoff = page.locator('[data-repair="dataCutoff"]');
    await cutoff.fill("2026-02-01");
    await clickFinancialDestination(page, "Overview");
    await expect(priority(page)).toContainText("Data cutoff");
    expect(await priority(page).locator("p").evaluate(node => parseFloat(getComputedStyle(node).fontSize))).toBeGreaterThanOrEqual(28);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: info.outputPath("large-text-" + width + ".png"), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const fix = priority(page).getByRole("button");
    if (width === 390) await fix.tap();
    else await fix.press("Enter");
    await expect(cutoff).toBeFocused();
    await expect(cutoff).toHaveAttribute("aria-required", "true");
    await expect(cutoff).toHaveAttribute("aria-invalid", "true");
    await expect(cutoff).toBeInViewport();
    await page.screenshot({ path: info.outputPath("focus-" + width + ".png") });
    await undo(page).click();
    await settled(page, "2027-01-01");
  });
});

test("worker transport failure offers a real retry without recycling old guidance", async ({ page }) => {
  await start(page);
  await page.evaluate(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message: any, options?: any) {
      if (message.operation !== "baseline_forecast") return post.call(this, message, options);
      Worker.prototype.postMessage = post;
      // Trigger a native structured-clone exception for just this submission.
      post.call(this, { ...message, uncloneable: () => {} }, {});
    };
  });
  await page.getByLabel("Simulation end", { exact: true }).fill("2026-11-01");
  await expect(status(page)).toHaveAttribute("data-lifecycle", "error");
  await expect(recovery(page)).toContainText("Out of date");
  await recovery(page).getByText("Review 1 issue").click();
  await page.getByText("Technical recovery details", { exact: true }).click();
  await expect(page.locator("#forecast-issues")).toContainText("Worker execution is unavailable");
  await page.locator("#forecast-issues").getByText("Retry forecast").click();
  await expect(recovery(page)).toBeFocused();
  await settled(page, "2026-11-01");
});

test("missing publisher stays external and undo cannot restore provider choices across load", async ({ page }) => {
  await start(page);
  await page.getByText("Published financial sources", { exact: true }).click();
  await page.getByLabel("Publisher ID", { exact: true }).fill("unavailable-test-publisher");
  await page.getByLabel("Published run ID", { exact: true }).fill("a4830000-0000-4000-8000-000000000001");
  await page.getByRole("button", { name: "Use source set" }).click();
  await expect(priority(page)).toContainText("provider is unavailable", { timeout: 30_000 });
  await expect(undo(page)).toHaveCount(0);
  await clickFinancialDestination(page, "Overview");
  await priority(page).getByText("Check provider access").click();
  await expect(page.getByLabel("Publisher ID", { exact: true })).toBeFocused();
  await expect(page.locator("#published-sources")).toContainText("Actual funded required minimum distributions are unsupported");
  await saveCurrentModel(page);
  await page.reload();
  await page.getByRole("button", { name: "Load saved model", exact: true }).click();
  await expect(undo(page)).toHaveCount(0);
  await expect(status(page)).not.toHaveAttribute("data-result-fingerprint", /.+/);
});

test("a saved scalar survives a later correction, cancel and manual Save, while import clears undo", async ({ page }) => {
  await start(page);
  await navigateOwner(page, "Money", "Income");
  const salary = page.locator("button.card-main").filter({ hasText: "Example salary" });
  const editor = page.getByRole("dialog", { name: "Edit Income" });
  const amount = editor.getByLabel("Amount", { exact: true });
  await salary.click();
  await amount.fill("9200.01");
  await editor.getByRole("button", { name: "Save changes" }).click();
  await settled(page, "2027-01-01");
  await expect(page.locator(".forecast-undo")).toContainText("Amount");
  await salary.click();
  await amount.fill("9000.00");
  await editor.getByRole("button", { name: "Cancel" }).click();
  await editor.getByRole("button", { name: "Discard changes" }).click();
  await saveCurrentModel(page);
  await expect(undo(page)).toBeVisible();
  await navigateOwner(page, "Plan", "Current Plan");
  await page.getByLabel("Simulation end", { exact: true }).fill("2026-01-01");
  await priority(page).getByRole("button").click();
  await page.getByLabel("Simulation end", { exact: true }).fill("2027-01-01");
  await settled(page, "2027-01-01");
  await navigateOwner(page, "Money", "Income");
  await salary.click();
  await expect(amount).toHaveValue("9200.01");
  await page.keyboard.press("Escape");
  await navigateOwner(page, "Settings", "Import / Export");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export current model", exact: true }).click();
  await page.locator('input[type="file"]').setInputFiles((await (await download).path())!);
  await expect(undo(page)).toBeVisible();
  await page.getByRole("button", { name: "Import into session" }).click();
  await expect(undo(page)).toHaveCount(0);
  await expect(status(page)).toHaveAttribute("data-lifecycle", "idle");
});

test("keyboard repair of a saved invalid field returns to its issue on cancel", async ({ page }) => {
  const invalid = patchPersonalObject(createFlagshipHouseholdDraft(), "Income", GOLDEN_HOUSEHOLD_IDS.income, { amount: "" });
  await importDraft(page, invalid);
  await expect(priority(page)).toContainText("Amount");
  await recovery(page).getByRole("button", { name: /See all/ }).press("Enter");
  const fix = page.locator("#forecast-issues").getByRole("button", { name: "Fix this" }).first();
  await expect(page.locator("#forecast-issues")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(fix).toBeFocused();
  await page.keyboard.press("Enter");
  const field = page.getByRole("dialog", { name: "Edit Income" }).getByLabel("Amount", { exact: true });
  await expect(field).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(fix).toBeFocused();
  await page.keyboard.press("Enter");
  await field.fill("9000.01");
  await page.getByRole("dialog", { name: "Edit Income" }).getByText("Save changes").click();
  await expect(recovery(page)).toBeFocused();
  await expect(page.locator("#forecast-issues")).toBeHidden();
  await expect(priority(page)).toContainText("Investment owner");
  await expect(priority(page)).not.toContainText("Amount is missing");
  await expect(status(page)).toHaveAttribute("data-lifecycle", "idle");
});

test("paycheck choices prevent an overlapping election and fractional cents", async ({ page }) => {
  await start(page);
  await navigateOwner(page, "Money", "Income");
  const paycheck = page.getByRole("region", { name: "Source-bound paycheck withholding" });
  await paycheck.getByLabel("Salary source", { exact: true }).selectOption({ index: 1 });
  await expect(paycheck.getByLabel("Net paycheck receiving bank", { exact: true }).locator("option")).toHaveCount(2);
  await paycheck.getByLabel("Withholding jurisdiction", { exact: true }).selectOption("US:FEDERAL");
  await paycheck.getByLabel("Paycheck evidence starts", { exact: true }).fill("2026-07-01");
  await expect(paycheck.getByLabel("Paycheck evidence ends", { exact: true })).toHaveAttribute("aria-invalid", "true");
  await paycheck.getByLabel("Withholding per paycheck", { exact: true }).fill("1.001");
  await expect(paycheck.getByLabel("Withholding per paycheck", { exact: true })).toHaveAttribute("aria-invalid", "true");
  await expect(paycheck.getByText("Save accepted paycheck evidence")).toBeDisabled();
  const amount = paycheck.getByLabel("Withholding per paycheck", { exact: true });
  await amount.fill(" $1,200.01 ");
  await paycheck.getByText("Use normalized value", { exact: true }).click();
  await expect(amount).toHaveValue("1200.01");
  await expect(amount).toHaveAttribute("aria-invalid", "false");
  await paycheck.getByLabel("Withholding method", { exact: true }).selectOption("percent_gross");
  await amount.fill("100.01%");
  await expect(amount).toHaveAttribute("aria-invalid", "true");
  await amount.fill("0");
  await expect(amount).toHaveAttribute("aria-invalid", "false");
  await expect(paycheck.getByLabel("Confirm paycheck evidence", { exact: true })).not.toBeChecked();
});
