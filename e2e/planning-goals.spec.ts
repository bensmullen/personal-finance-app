import { test, expect, type Page } from "@playwright/test";
import { clickFinancialDestination, navigateOwner, saveCurrentModel } from "./navigation.js";

// Capture the real mobile viewport on both sides of the scroll, including
// the fixed navigation. A tall element screenshot would paint it over content.
async function reviewEvidence(page: Page, name: string, info: import("@playwright/test").TestInfo) {
  await page.screenshot({ path: info.outputPath(name + "-full.png"), fullPage: true });
  const section = page.locator(".planning-goals");
  const action = section.locator(".controls button.primary").first();
  await expect(action).toBeVisible();
  // A transparent button with white text can still pass hit testing.
  expect(await action.evaluate(node => {
    const { color, backgroundColor } = getComputedStyle(node);
    const luminance = (css: string) => {
      const channels = css.match(/[\d.]+/g)?.map(Number) ?? [];
      if (channels.length !== 3) return NaN;
      return channels.reduce((sum, byte, index) => {
        const c = byte / 255;
        return sum + [0.2126, 0.7152, 0.0722][index]! * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      }, 0);
    };
    const a = luminance(color), b = luminance(backgroundColor);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  })).toBeGreaterThanOrEqual(4.5);
  if ((page.viewportSize()?.width ?? 0) > 900) return section.screenshot({ path: info.outputPath(name + ".png") });
  await section.evaluate(node => node.scrollIntoView({ block: "start", behavior: "instant" }));
  await page.screenshot({ path: info.outputPath(name + ".png") });
  await action.evaluate(node => node.scrollIntoView({ block: "center", behavior: "instant" }));
  expect(await action.evaluate(node => {
    const { x, y, width, height } = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  })).toBe(true);
  await page.screenshot({ path: info.outputPath(name + "-actions.png") });
}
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
    await page.screenshot({ path: info.outputPath("correction-full.png"), fullPage: true });
    await amount.fill("1000.01");
    await section.getByText("Review request", { exact: true }).click();
    await section.getByRole("button", { name: "Back", exact: true }).click();
    await expect(amount).toHaveValue("1000.01");
    await section.getByText("Review request", { exact: true }).click();
    await expect(section).toContainText("1,000.01 USD");
    await reviewEvidence(page, "quote-" + width, info);
    await section.getByText("Confirm request", { exact: true }).click();
    await reloadPlan(page);
    await clickFinancialDestination(page, "Planning");
    await section.locator(".saved-request > summary").click();
    await expect(section).toContainText("1,000.01 USD");
    await expect(section).toContainText("Incomplete");
    await section.getByText("Explore What If").click();
    await expect(page.getByText(/Requests awaiting records/)).toBeVisible();
    await navigateOwner(page, "Plan", "Current Plan");
    await section.locator(".saved-request > summary").click();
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
  await section.getByLabel("Month of coverage", { exact: true }).fill("2055-02");
  await section.getByLabel("Are you enrolled?", { exact: true }).selectOption("none");
  await section.getByText("Review request", { exact: true }).click();
  await expect(section).toContainText("No election");
  await section.getByText("Confirm request").click();
  await section.locator(".saved-request > summary").click();
  await section.getByText("Edit request").click();
  await section.getByLabel("Are you enrolled?", { exact: true }).selectOption("enrolled");
  await section.getByLabel("Which premium?", { exact: true }).selectOption("B");
  await section.getByLabel("Monthly premium", { exact: true }).fill("0");
  await expect(section.getByLabel("How is it paid?", { exact: true })).toHaveCount(0);
  await section.getByText("Review request", { exact: true }).click();
  await expect(section).toContainText("0 USD");
  expect(await section.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await reviewEvidence(page, "medicare-large-text", info);
  await section.getByText("Confirm request", { exact: true }).click();
  await reloadPlan(page);
  await navigateOwner(page, "Money", "Insurance & coverage");
  await section.locator(".saved-request > summary").click();
  await expect(section).toContainText("Part B");
  await expect(section).toContainText("0 USD");
  await expect(section).not.toContainText("No election");
});

test("monthly pension assumption reaches the forecast journal without creating an award", async ({ page }, info) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await start(page);
  await clickFinancialDestination(page, "Planning");
  const goals = page.getByRole("region", { name: "Plan retirement income" });
  await goals.getByText("What would you like to plan?").click();
  await goals.getByText("Model monthly pension income").click();
  const editor = page.getByRole("dialog", { name: "Create Income" });
  await expect(editor.getByLabel("Income type", { exact: true })).toHaveValue("pension");
  await editor.getByLabel("Source / name", { exact: true }).fill("Monthly pension estimate");
  await editor.getByLabel("Amount", { exact: true }).fill("123.45");
  await editor.getByLabel("Start", { exact: true }).fill("2026-01-14");
  await editor.getByRole("button", { name: "Create Income", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await clickFinancialDestination(page, "Cash");
  const panel = page.getByRole("region", { name: "Your Paycheck", exact: true });
  const disclosure = panel.locator(".cash-chart-details");
  await disclosure.locator(":scope > summary").click();
  await expect(disclosure).toContainText("Modeled pension", { timeout: 75_000 });
  await expect(disclosure).toContainText("123.45 USD to Everyday checking");
  await expect(disclosure).toContainText("No verified award");
  await page.screenshot({ path: info.outputPath("pension-cash-full.png"), fullPage: true });
  await disclosure.locator(".source-month").screenshot({ path: info.outputPath("pension-result.png") });
  await reloadPlan(page);
  await clickFinancialDestination(page, "Planning");
  await goals.getByText("What would you like to plan?").click();
  await expect(goals.getByText(/Review Monthly pension estimate/)).toContainText("123.45 USD monthly");
  await expect(page.getByRole("figure", { name: "Retirement income composition" })).toHaveAttribute("data-source-status", "unavailable");
});

import { importDraft } from "./importDraft.js";
import { createGoldenHouseholdDraft, addPersonalObject } from "../src/application/personalMvp.js";
import { GOLDEN_HOUSEHOLD_IDS as family } from "../src/application/goldenHousehold.js";

const key = (index: number) => "dc154124-0000-4000-8000-00000000000" + index;
const account = { owner_id: family.person, opening_date: "2026-01-01", opening_balance: "0", currency: "USD" };
const journeys = [
  ["Investing", "Check another workplace plan", "Employer", { payer: "employer", amount: "25.01" }],
  ["Investing", "Check an IRA transfer or tax basis", "Remaining after-tax basis", { kind: "basis", amount: "87.21" }],
  ["Planning", "Take money out of retirement", "Family bank", { amount: "751.01", withholding: "30.02" }],
  ["Debt", "Plan a loan or card payment", "Extra amount", { kind: "extra", amount: "301.25", priority: "2" }],
  ["Investing", "Review a Treasury bond", "Accrued interest", { kind: "accrual" }],
  ["Investing", "Use 529 savings", "Another 529 plan", { kind: "transfer", amount: "615" }],
  ["Cash", "Pay for health coverage", "Everyday checking", { route: "bank", bank: family.checking, end: "2027-01-01", amount: "47.61" }],
  ["Cash", "Use a health flexible spending account", "Example salary", { kind: "elect", amount: "901.02" }],
] as const;
for (const width of [1440, 390]) test.describe("Linked planning at " + width, () => {
  test.use({ viewport: { width, height: width === 390 ? 844 : 900 }, hasTouch: width === 390 });
  for (const [area, goal, evidence, answers] of journeys) test(goal + " keeps linked facts without claiming a payment", async ({ page }, info) => {
    test.setTimeout(60_000);
    let model = createGoldenHouseholdDraft();
    if (area === "Planning" || area === "Debt") model = addPersonalObject(model, "Account", key(1),
      { ...account, name: "Family bank", owner_id: family.household, account_type: "checking" });
    if ("payer" in answers) model = addPersonalObject(model, "Account", key(2),
      { ...account, name: "School savings", account_type: "403b", tax_treatment: "tax_deferred" });
    if (goal === "Use 529 savings") model = addPersonalObject(model, "Account", key(3),
      { ...account, name: "College", account_type: "529", tax_treatment: "tax_free" });
    if (area === "Debt") model = addPersonalObject(model, "Liability", key(4),
      { name: "Car", owner_id: family.household, liability_type: "auto", principal: "10000", current_balance: "8000",
        interest_rate: "0.05", origination_date: "2025-01-01", maturity_date: "2030-01-01" });
    await importDraft(page, model);
    const visit = () => area === "Cash" ? navigateOwner(page, "Money", "Insurance & coverage") : clickFinancialDestination(page, area);
    await visit();
    await page.screenshot({ path: info.outputPath("entry-full.png"), fullPage: true });
    const section = page.locator(".planning-goals");
    await section.getByText("What would you like to plan?").click();
    const task = section.getByRole("button", { name: goal, exact: true });
    if (width === 390) await task.tap();
    else await task.press("Enter");
    if (goal === "Review a Treasury bond") {
      await section.getByRole("button", { name: "Add investment", exact: true }).click();
      const creating = page.getByRole("dialog", { name: "Create Investment" });
      await creating.getByLabel("Investment account", { exact: true }).selectOption(family.brokerageAccount);
      await creating.getByLabel("Investment product", { exact: true }).selectOption("series_ee");
      await expect(creating.getByLabel("Quantity", { exact: true })).toHaveValue("1");
      await creating.getByLabel("Acquisition date", { exact: true }).fill("2025-11-01");
      await creating.getByLabel("Cost basis", { exact: true }).fill("250");
      await creating.getByLabel("Opening statement value", { exact: true }).fill("251.01");
      await creating.getByLabel("Custodian lot reference", { exact: true }).fill("Example-lot");
      await creating.getByRole("button", { name: "Create Investment", exact: true }).click();
      await expect(creating).toHaveCount(0);
      await section.getByLabel("Which Treasury lot?", { exact: true }).selectOption({ index: 1 });
    }
    for (const [name, answer] of Object.entries({ ...answers, date: "kind" in answers && answers.kind === "basis" ? "2026-12-31" : "2026-02-01" })) {
      if (["priority", "withholding"].includes(name)) await section.getByText("Review details", { exact: true }).click();
      const input = section.locator('[data-financial-field$=".' + name + '"]');
      if (["route", "kind", "bank", "payer"].includes(name)) await input.locator("select").selectOption(answer);
      else await input.locator(":scope > input").fill(answer);
    }
    await section.getByText("Review request", { exact: true }).click();
    await expect(section).toContainText(evidence);
    if ("withholding" in answers) await expect(section).toContainText("720.99 USD");
    await section.getByText("Confirm request", { exact: true }).click();
    await reloadPlan(page);
    await visit();
    await section.locator(".saved-request > summary").click();
    await expect(section).toContainText(evidence);
    if ("withholding" in answers || "kind" in answers && answers.kind === "basis") {
      await section.getByText("Annual tax details", { exact: true }).click();
      await expect(section.getByRole("button", { name: /Review 2026 filing status · Taylor Example/ })).toBeVisible();
      await section.getByText("Annual tax details", { exact: true }).click();
    }
    await expect(section.locator(".saved-request .goal-gap")).toHaveAttribute("data-status", goal === "Use 529 savings" ? "unsupported" : "incomplete");
    if (goal === "Review a Treasury bond") {
      await expect(section).toContainText("2025-11-01");
      await expect(section).toContainText("250");
    }
    await reviewEvidence(page, "saved-request", info);
    if (goal === "Pay for health coverage") {
      await section.getByText("Edit request").click();
      await section.getByText("Review request", { exact: true }).click();
      await section.getByText("Record an existing policy instead").click();
      await section.getByText("Confirm health policy").click();
      await expect(section.locator(".saved-request")).toHaveCount(0);
      await section.getByText(/Health policy · Taylor/).click();
      await expect(section.locator(".policy-actions")).toContainText("47.61 USD");
      await section.getByText("Change or remove this policy").click();
      await section.getByText("Move policy back to requests").click();
      await expect(section.getByLabel("Your share each month", { exact: true })).toHaveValue("47.61");
      await section.getByRole("button", { name: "Cancel", exact: true }).click();
      await section.locator(".saved-request > summary").click();
    }
    await section.getByText("Review published sources").click();
    await expect(page.locator("#published-sources")).toHaveAttribute("open", "");
  });

  test("correct a recorded policy, cancel safely and remove only from this plan", async ({ page }, info) => {
    test.setTimeout(90_000);
    await start(page);
    const visit = () => navigateOwner(page, "Money", "Insurance & coverage");
    await visit();
    const section = page.getByRole("region", { name: "Plan health costs" });
    const action = (name: string) => section.getByRole("button", { name, exact: true });
    const field = (name: string) => section.getByLabel(name, { exact: true });
    const policy = section.locator(":scope > .policy-actions");
    await section.getByText("What would you like to plan?").click();
    await action("Pay for health coverage").click();
    await field("Where does the premium come from?").selectOption("bank");
    await field("Checking or savings account").selectOption(family.checking);
    await field("Coverage starts").fill("2026-02-01");
    await field("First day without coverage").fill("2027-01-01");
    await field("Your share each month").fill("45.11");
    await action("Review request").click();
    await section.getByText("Record an existing policy instead").click();
    await action("Confirm health policy").click();
    await reloadPlan(page);
    await visit();
    await policy.locator(":scope > summary").press("Enter");
    await action("Edit health policy").click();
    const amount = field("Your share each month");
    await amount.fill("0.001");
    await action("Review policy changes").click();
    await expect(amount).toBeFocused();
    await page.screenshot({ path: info.outputPath("correction-full.png"), fullPage: true });
    await expect(section.locator(".repair-summary")).toContainText("two decimal places");
    await action("Cancel").click();
    await policy.locator(":scope > summary").click();
    await expect(policy).toContainText("45.11 USD");
    await action("Edit health policy").click();
    await amount.fill("45.12");
    await field("Coverage starts").fill("2026-08-01");
    await field("Where does the premium come from?").selectOption("payroll");
    await expect(field("Checking or savings account")).toHaveCount(0);
    await expect(field("Which paycheck?")).not.toHaveValue("");
    await action("Review policy changes").click();
    await reviewEvidence(page, "policy-correction-" + width, info);
    await action("Confirm policy changes").click();
    await reloadPlan(page);
    await visit();
    await policy.locator(":scope > summary").click();
    await expect(policy).toContainText("45.12 USD");
    await expect(policy).toContainText("2026-08-01");
    await expect(policy).toContainText("Paycheck");
    await expect(policy).not.toContainText("Everyday checking");
    await policy.getByText("Change or remove this policy").click();
    await action("Remove health policy").click();
    await action("Keep policy").click();
    await action("Remove health policy").click();
    await action("Confirm removal from plan").click();
    await expect(policy).toHaveCount(0);
    await reloadPlan(page);
    await visit();
    await expect(section).toBeVisible();
    await expect(policy).toHaveCount(0);
    await expect(section.locator(".saved-request")).toHaveCount(0);
  });

  test("model fixed service and an extra cent through the standalone debt worker", async ({ page }, info) => {
    test.setTimeout(90_000);
    const base = createGoldenHouseholdDraft();
    const name = width === 390 ? "Student loan" : "Car loan";
    const model = addPersonalObject({ ...base, objects: { ...base.objects, Liability: [] } }, "Liability", key(6), {
      name, owner_id: family.person, liability_type: width === 390 ? "student" : "auto",
      principal: "1000", current_balance: "1000", interest_rate: "0", rate_type: "fixed", payment_frequency: "monthly",
      origination_date: "2026-01-01", maturity_date: "2026-02-15",
    });
    await importDraft(page, model);
    await clickFinancialDestination(page, "Debt");
    await page.screenshot({ path: info.outputPath("entry-full.png"), fullPage: true });
    const section = page.locator(".planning-goals");
    await section.getByText("What would you like to plan?").click();
    await section.getByText("Model fixed auto or student payments").click();
    await section.getByLabel("First contractual payment", { exact: true }).fill("2026-01-15");
    await section.getByLabel("Checking or savings account", { exact: true }).selectOption(family.checking);
    await section.getByLabel("Payment order", { exact: true }).fill("1");
    await section.getByText("Review details", { exact: true }).click();
    await section.getByLabel("One extra principal payment", { exact: true }).fill("0.01");
    const extra = section.getByLabel("Pay extra on this scheduled date", { exact: true });
    await extra.fill("2026-01-16");
    await section.getByText("Review schedule", { exact: true }).click();
    await expect(extra).toBeFocused();
    await extra.fill("2026-01-15");
    await section.getByText("Review schedule", { exact: true }).click();
    await expect(section).toContainText("2 monthly payments");
    await reviewEvidence(page, "loan-" + width, info);
    await section.getByText("Confirm current loan and schedule").click();
    await reloadPlan(page);
    await clickFinancialDestination(page, "Debt");
    await section.getByText(/modeled payment schedule/).click();
    await expect(section).toContainText("0.01 USD");
    await page.getByRole("button", { name: /Accept named debt execution owner/ }).click();
    await page.getByRole("button", { name: "Run liability forecast" }).click();
    await page.getByRole("button", { name: "Show debt forecast details", exact: true }).click();
    const rows = page.getByRole("table", { name: "Detailed liability forecast" }).locator("tbody tr");
    await expect(rows.first()).toContainText(name);
    await expect(rows.first()).toContainText("$500.00");
    await expect(rows.first()).toContainText("$0.01");
    await expect(rows.first()).toContainText("$499.99");
    await expect(rows.nth(1)).toContainText("2026-02-15");
    await expect(rows.nth(1)).toContainText("$499.99");
  });

  test("switch from a reimbursement to a direct tuition request and return from Overview", async ({ page }, info) => {
    const college = addPersonalObject(createGoldenHouseholdDraft(), "Account", key(3),
      { ...account, name: "College", account_type: "529", tax_treatment: "tax_free" });
    const model = addPersonalObject(college, "Expense", key(5), { category: "Tuition", owner_id: family.household,
      amount: "612.08", frequency: "monthly", start_date: "2026-09-01", payment_account_id: family.checking });
    await importDraft(page, model);
    await clickFinancialDestination(page, "Investing");
    await page.screenshot({ path: info.outputPath("entry-full.png"), fullPage: true });
    const section = page.locator(".planning-goals");
    await section.getByText("What would you like to plan?").click();
    await section.getByText("Use 529 savings", { exact: true }).click();
    const purpose = section.getByLabel("What is the money for?", { exact: true });
    await purpose.selectOption("qualified");
    await section.getByLabel("Which recorded cost?", { exact: true }).selectOption(key(5));
    await section.getByLabel("Checking or savings account", { exact: true }).selectOption(family.checking);
    await purpose.selectOption("institution");
    await expect(section.getByLabel("Which tuition bill?", { exact: true })).toHaveValue(key(5));
    await expect(section.getByLabel("Checking or savings account", { exact: true })).toHaveCount(0);
    await section.getByLabel("When do you expect it?", { exact: true }).fill("2026-09-01");
    await section.getByLabel("Requested amount", { exact: true }).fill("612.08");
    await section.getByText("Review request", { exact: true }).click();
    await expect(section).toContainText("existing unpaid tuition bill");
    await section.getByText("Confirm request", { exact: true }).click();
    await reloadPlan(page);
    await clickFinancialDestination(page, "Overview");
    await page.getByText(/Requests awaiting records/).click();
    await page.getByRole("button", { name: /Review Use 529 savings/ }).click();
    await expect(section.locator(".saved-request > summary")).toBeFocused();
    await expect(section.getByText("Pay the school directly", { exact: true })).toBeVisible();
    await expect(section.locator(".saved-request")).toContainText("612.08 USD");
    await expect(section.locator(".saved-request")).not.toContainText("Everyday checking");
  });
});
