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
  // Explicit verified-only remains the source-required negative branch.
  await navigateOwner(page, "Plan", "Assumptions");
  await page.getByRole("button", { name: "Require verified plan pay", exact: true }).click();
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
    await page.screenshot({ path: info.outputPath("first-screen.png") });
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
    await panel.evaluate(node => node.scrollIntoView({block:"start",behavior:"instant"}));
    await page.screenshot({ path: info.outputPath("investigation-screen.png") });
    await panel.screenshot({ path: info.outputPath("investigation.png") });
    await page.evaluate(() => window.scrollTo({top:0,behavior:"instant"}));
    await page.screenshot({ path: info.outputPath("roth-logs.png"), fullPage: true });
    await page.keyboard.press("Escape");
    await expect(logs).toBeFocused();
    await annual(page).press("Enter");
    await expect(dialog(page).getByLabel("Annual pay eligible for this plan",{exact:true})).toBeFocused();
    await dialog(page).screenshot({path:info.outputPath("annual-owner.png")});
    await page.keyboard.press("Escape");
    await expect(annual(page)).toBeFocused();
    if (width === 390) {
      await page.addStyleTag({ content: "html {font-size:200%}" });
      // A tall element screenshot composites fixed navigation over the
      // element. Inspect real viewports and hit-test the focused controls.
      await page.locator(".priority-pane").evaluate(node => node.scrollIntoView({block:"start",behavior:"instant"}));
      for (const [name,control] of [["cause",annual(page)],["records",income],["logs",logs]] as const) {
        if (name !== "cause") await control.evaluate(node => node.scrollIntoView({block:"center",behavior:"instant"}));
        await expect(control).toBeInViewport();
        expect(await control.evaluate(node => {
          const box = node.getBoundingClientRect();
          return node.contains(document.elementFromPoint(box.x+box.width/2, box.y+box.height/2));
        })).toBe(true);
        await page.screenshot({path:info.outputPath(name+"-200.png")});
      }
      await page.evaluate(() => window.scrollTo({top:0,behavior:"instant"}));
      await page.screenshot({ path: info.outputPath("roth-200.png"), fullPage: true });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    }
    await openFinancialSection(page, "Annual contribution allowance");
    const allowance = page.getByRole("region", { name: "Contribution capacity" });
    const missing = allowance.locator('[data-notification="capacity"]').filter({ hasText: "Annual pay eligible for this plan is not established" });
    await expect(missing).toHaveCount(1);
    const fromAllowance = missing.getByRole("button", { name: /Review 2026 annual pay eligible for this plan · Synthetic Tools/ });
    await fromAllowance.click();
    await expect(dialog(page).getByLabel("Annual pay eligible for this plan", { exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(fromAllowance).toBeFocused();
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
    await page.evaluate(() => window.scrollTo({top:0,behavior:"instant"}));
    await page.screenshot({ path: info.outputPath("roth-corrected.png"), fullPage: true });
  });
});

test("a known annual limit rejects an excessive payroll request and opens that allocation", async ({ page }) => {
  const form = await roth(page, "40", "Synthetic Tools");
  await supply(page, "1000");
  await expect(priority(page)).toContainText("exceeds the remaining annual allowance", { timeout: 30_000 });
  await expect(priority(page)).toContainText("for plan additions");
  await priority(page).getByRole("button", { name: "Fix this" }).click();
  const rate = form.getByLabel("Payroll contribution rate", { exact: true });
  await expect(rate).toBeFocused();
  await rate.fill("1");
  await form.getByRole("button", { name: "Save payroll contribution" }).click();
  await expectForecastWindow(page, "2026-01-01", "2027-01-01", 12);
});

test("import checks distinguish simultaneous canonical collection failures and hide arbitrary keys", async ({ page },info) => {
  const { createFlagshipHouseholdDraft, exportPersonalModelJson } = await import("../src/application/personalMvp.js");
  const model = JSON.parse(exportPersonalModelJson(createFlagshipHouseholdDraft()));
  await page.goto("/");
  await page.getByRole("button", { name: "Use synthetic example", exact: true }).click();
  await page.getByRole("button",{ name: "Settings", exact: true }).click();
  await page.getByRole("button",{ name: "Import / Export", exact: true }).click();
  const file = page.locator('input[type="file"]');
  const inspect = (text: string) => file.setInputFiles({ name: "model.json", mimeType: "application/json", buffer: Buffer.from(text) });
  await inspect(JSON.stringify({...model, objects:{Account: {}, Income: false, PRIVATE_COLLECTION: null}}));
  for (const name of ["Account","Income"]) {
    const pane = page.locator(".local-failure").filter({hasText: name + " records · The collection is not a list"});
    await expect(pane.getByRole("button",{ name: "Choose corrected file" })).toBeVisible();
    const logs = pane.getByRole("button",{ name: "Error Logs" });
    await logs.press("Enter");
    await pane.getByText("Technical evidence").click();
    await expect(pane).toContainText("objects." + name);
    await page.keyboard.press("Escape");
    await expect(logs).toBeFocused();
  }
  await expect(page.locator("body")).not.toContainText("PRIVATE_COLLECTION");
  await page.evaluate(() => window.scrollTo({top:0,behavior:"instant"}));
  await page.screenshot({ path: info.outputPath("import-collections.png"), fullPage:true });
  await inspect("{");
  await expect(page.getByRole("alert").filter({hasText: "not valid JSON"})).toBeVisible();
  await expect(page.getByText(/The collection is not a list/)).toHaveCount(0);
  await expect(page.getByRole("button",{name:"Import into session"})).toHaveCount(0);
  await inspect(JSON.stringify(model));
  await expect(page.getByRole("button",{name:"Import into session"})).toBeVisible();
  await expect(page.getByText(/not valid JSON/)).toHaveCount(0);
});

test("opening lot errors stay with their holding, date, units and basis", async ({page},info) => {
  await page.goto("/");
  await page.getByRole("button",{name:"Use synthetic example",exact:true}).click();
  await navigateOwner(page,"Net Worth","Investments & retirement");
  for (const summary of await page.locator(".account-holdings > summary").all())
    if (await summary.locator("..").getAttribute("open") === null) await summary.click();
  const panel = page.locator("[data-source-holding]").first();
  const section = panel.locator("xpath=ancestor::details[1]");
  if (await section.getAttribute("open") === null) await section.locator(":scope > summary").click();
  await panel.getByText("Opening investment lots",{exact:true}).click();
  const lot = panel.locator("details").filter({has: page.getByText("Opening investment lots",{exact:true})}).last();
  for (const [name, problem, value] of [
    ["Lot acquisition date","purchase date","2025-01-03"], ["Opening lot units","positive opening units","1"],
    ["Opening lot cost basis","nonnegative cost basis","0.01"],
  ] as const) {
    await lot.getByText("Add opening lot",{exact:true}).click();
    const error = lot.locator(".local-failure").filter({hasText:problem});
    await expect(error).toContainText("Opening lot ·");
    await expect(error.getByRole("button",{name:"Error Logs"})).toBeVisible();
    await error.getByRole("button",{name:"Review opening lot"}).click();
    const field = lot.getByLabel(name,{exact:true});
    await expect(field).toBeFocused();
    await expect(field).toHaveAttribute("aria-required","true");
    if (name === "Opening lot cost basis") {
      await error.locator(".record-group > summary").click();
      await expect(error.getByRole("button",{name:"RETIREMENT-DEMO",exact:true})).toBeVisible();
      await error.screenshot({path:info.outputPath("opening-lot-rejected.png")});
    }
    await field.fill(value);
    await expect(error).toHaveCount(0);
  }
  await expect(lot.getByLabel("Lot acquisition date",{exact:true})).toHaveValue("2025-01-03");
  await lot.screenshot({path:info.outputPath("opening-lot.png")});
});

test("prior usage identifies missing eligible pay and opens the saved historical scope", async ({page},info) => {
  test.setTimeout(120_000);
  await page.goto("/");
  await page.getByRole("button", { name:"Use synthetic example", exact:true }).click();
  await navigateOwner(page,"Net Worth","Investments & retirement");
  await openFinancialSection(page,"Contributions already made this year");
  const usage = page.getByRole("region",{name:"Prior year-to-date contributions"});
  const holding = usage.getByLabel("Historical holding",{exact:true});
  await holding.selectOption({label:"RETIREMENT-DEMO"});
  const sponsor = usage.getByLabel("Employer / plan group",{exact:true});
  await sponsor.fill("Former supplier");
  await usage.getByRole("button",{name:"Save historical scope",exact:true}).click();
  await expect(usage.getByText(/Historical eligibility saved/)).toBeVisible();
  await usage.getByLabel("YTD forecast boundary",{exact:true}).fill("2026-07-01");
  const issue = usage.locator("#prior-usage-next-step");
  await expect(issue).toContainText("Annual pay eligible for this plan is not established");
  await issue.getByRole("button",{name:"Error Logs"}).click();
  await expect(issue.getByRole("region",{name:"Error investigation"})).toContainText("PLAN_COMPENSATION_REQUIRED");
  await page.keyboard.press("Escape");
  const repair = issue.getByRole("button",{name:/Review 2026 annual pay eligible for this plan · Former supplier/});
  await repair.click();
  await expect(dialog(page).getByLabel("Annual pay eligible for this plan",{exact:true})).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(repair).toBeFocused();
  await issue.screenshot({path:info.outputPath("historical-eligibility.png")});
  await holding.selectOption("");
  await openFinancialSection(page,"Annual contribution allowance");
  const missing = page.getByRole("region",{name:"Contribution capacity"})
    .locator('[data-notification="capacity"]').filter({hasText:"Annual pay eligible for this plan is not established"});
  await missing.locator(".record-group > summary").click();
  await missing.getByRole("button",{name:/Prior contributions · Former supplier/}).click();
  await expect(usage.locator('[data-financial-field="taxYear"] input')).toBeFocused();
  await expect(sponsor).toHaveValue("Former supplier");
  await expect(usage.getByLabel("YTD forecast boundary",{exact:true})).toHaveValue("2026-07-01");
});
