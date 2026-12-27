import { test, expect, type Page } from "@playwright/test";
import { clickFinancialDestination, navigateOwner, saveCurrentModel } from "./navigation.js";

async function start(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Use synthetic example", exact: true }).click();
}
async function reloadPlan(page: Page) {
  await saveCurrentModel(page);
  await page.reload();
  await page.getByRole("button", { name: "Load saved model", exact: true }).click();
}

for (const width of [1440, 390]) test.describe("Plan benefits at " + width, () => {
  test.use({ viewport: { width, height: width === 390 ? 844 : 900 }, hasTouch: width === 390 });
  test("review and correct a dated quote, reopen, compare and withdraw it", async ({ page }, info) => {
    await start(page);
    await clickFinancialDestination(page, "Planning");
    const section = page.getByRole("region", { name: "Plan retirement income" });
    const open = section.getByText("What would you like to plan?", { exact: true });
    if (width === 390) await open.tap();
    else await open.press("Enter");
    await section.getByRole("button", { name: "Start Social Security" }).click();
    await expect(section.getByLabel("Who is this for?", { exact: true })).not.toHaveValue("");
    await section.getByLabel("Whose work record?", { exact: true }).selectOption("own");
    await section.getByLabel("Planned claim date", { exact: true }).fill("2055-02-01");
    const amount = section.getByLabel("Quoted monthly amount before deductions", { exact: true });
    await amount.fill("1000.011");
    await section.getByLabel("Quote date", { exact: true }).fill("2026-01-01");
    await section.getByText("Review request", { exact: true }).click();
    await expect(amount).toBeFocused();
    await amount.fill("1000.01");
    await section.getByText("Review request", { exact: true }).click();
    await section.getByRole("button", { name: "Back", exact: true }).click();
    await expect(amount).toHaveValue("1000.01");
    await section.getByText("Review request", { exact: true }).click();
    await expect(section).toContainText("1,000.01 USD");
    await section.screenshot({ path: info.outputPath("quote-" + width + ".png") });
    await section.getByText("Confirm request", { exact: true }).click();
    await reloadPlan(page);
    await clickFinancialDestination(page, "Planning");
    await section.locator(".saved-request summary").click();
    await expect(section).toContainText("1,000.01 USD");
    await expect(section).toContainText("Incomplete");
    await section.getByText("Explore What If").click();
    await expect(page.getByText(/Requests awaiting records/)).toBeVisible();
    await navigateOwner(page, "Plan", "Current Plan");
    await section.locator(".saved-request summary").click();
    await section.getByText("Remove request").click();
    await section.getByText("Confirm removal of request only").click();
    await expect(section.locator(".saved-request")).toHaveCount(0);
  });
});

test("Medicare no election and elected zero stay distinct at double text size", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await start(page);
  await navigateOwner(page, "Money", "Insurance & coverage");
  await page.addStyleTag({ content: "html {font-size: 200% !important}" });
  const section = page.getByRole("region", { name: "Plan health costs" });
  await section.getByText("What would you like to plan?").click();
  await section.getByText("Plan for Medicare", { exact: true }).click();
  await section.getByLabel("Month of coverage", { exact: true }).fill("2055-02-01");
  await section.getByLabel("Are you enrolled?", { exact: true }).selectOption("none");
  await section.getByText("Review request", { exact: true }).click();
  await expect(section).toContainText("No election");
  await section.getByText("Confirm request").click();
  await section.locator(".saved-request summary").click();
  await section.getByText("Edit request").click();
  await section.getByLabel("Are you enrolled?", { exact: true }).selectOption("enrolled");
  await section.getByLabel("Which premium?", { exact: true }).selectOption("B");
  await section.getByLabel("Monthly premium", { exact: true }).fill("0");
  await expect(section.getByLabel("How is it paid?", { exact: true })).toHaveCount(0);
  await section.getByText("Review request", { exact: true }).click();
  await expect(section).toContainText("0 USD");
  expect(await section.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await section.screenshot({ path: info.outputPath("medicare-large-text.png") });
  await section.getByText("Confirm request", { exact: true }).click();
  await reloadPlan(page);
  await navigateOwner(page, "Money", "Insurance & coverage");
  await section.locator(".saved-request summary").click();
  await expect(section).toContainText("Part B");
  await expect(section).toContainText("0 USD");
  await expect(section).not.toContainText("No election");
});
