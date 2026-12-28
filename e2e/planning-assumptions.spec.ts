import { expect, test } from "@playwright/test";
import { expectForecastWindow, navigateOwner, openFinancialSection } from "./navigation.js";

for (const width of [1440,390]) test.describe("Scenario assumptions " + width, () => {
  test.use({ viewport: { width, height: width === 390 ? 844 : 900 }, hasTouch: width === 390 });
  test("new scenario presets, cancel and one-year override", async ({ page }, info) => {
    await page.goto("/");
    for (const [name, value] of [["Household name","Scenario example"],["Monthly income","6000"],["Opening cash balance","1000"],
      ["Asset cost basis","0"],["Current debt","0"],["Monthly spending","2000"]] as const) {
      await page.getByLabel(name,{ exact:true }).fill(value);
      await page.getByRole("button",{name:"Continue", exact:true}).click();
    }
    await page.getByLabel("Projection start date",{exact:true}).fill("2026-01-01");
    await page.getByLabel("Projection horizon (years)",{exact:true}).fill("2");
    await page.getByRole("button",{name:"Finish setup",exact:true}).click();
    await navigateOwner(page,"Plan","Current Plan");
    await expect(page.getByLabel("Use projected current-law scenario",{exact:true})).toBeChecked();
    await page.screenshot({path:info.outputPath("compact.png"),fullPage:true});
    const review = page.getByRole("button",{name:"Review assumptions",exact:true});
    if (width === 390) await review.tap(); else await review.press("Enter");
    const pane = page.getByRole("region",{name:"Planning assumptions",exact:true});
    await expect(pane).toContainText("Base salary only");
    await expect(pane.getByLabel("Wage growth",{exact:true})).toHaveValue("3");
    await expect(pane.getByLabel("Nominal expense growth",{exact:true})).toHaveValue("2.5");
    await page.screenshot({path:info.outputPath("defaults.png"),fullPage:true});
    await pane.getByRole("button",{name:"Override 2026",exact:true}).click();
    await pane.getByLabel("Monthly gross override",{exact:true}).fill("5000");
    await pane.getByLabel("Reason for override",{exact:true}).fill("Part time");
    await pane.getByRole("button",{name:"Save override",exact:true}).click();
    await expect(pane).toContainText("60,000 USD");
    await expect(pane).toContainText("Manually overridden");
    await page.addStyleTag({content:"html { font-size: 200% }"});
    await page.screenshot({path:info.outputPath("override-200.png"),fullPage:true});
    expect(await pane.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await pane.getByRole("button",{name:"Return to calculated",exact:true}).click();
    await expect(pane).not.toContainText("Manually overridden");
  });

  test("legacy example preserves its settings and recovers Roth payroll with modeled pay", async ({ page }, info) => {
    test.setTimeout(150_000);
    await page.goto("/");
    await page.getByRole("button",{name:"Use synthetic example",exact:true}).click();
    await navigateOwner(page,"Plan","Current Plan");
    await page.getByLabel("Simulation end",{exact:true}).fill("2027-01-01");
    await expectForecastWindow(page,"2026-01-01","2027-01-01",12);
    await navigateOwner(page,"Net Worth","Investments & retirement");
    await page.getByRole("button",{name:"Manage contributions to RETIREMENT-DEMO",exact:true}).first().click();
    const form = page.getByRole("region",{name:"Saved payroll contributions"});
    await form.getByLabel("Payroll salary",{exact:true}).selectOption({label:"Example salary"});
    await form.getByLabel("Payroll contribution rate",{exact:true}).fill("5");
    await form.getByLabel("Employer / plan group",{exact:true}).fill("Example sponsor");
    await form.getByRole("button",{name:"Save payroll contribution",exact:true}).click();
    await expect(page.getByRole("alert",{name:"Priority correction"})).toContainText("Annual pay eligible for this plan is not established",{timeout:30000});
    await navigateOwner(page,"Plan","Assumptions");
    const pane = page.getByRole("region",{name:"Planning assumptions",exact:true});
    await expect(pane).toContainText("Existing plan preserved");
    await page.screenshot({path:info.outputPath("preserved.png"),fullPage:true});
    await pane.getByRole("button",{name:"Model 401(k) pay from base salary",exact:true}).click();
    await expect(pane.getByLabel("401(k) plan pay",{exact:true})).toHaveValue("base");
    await pane.getByLabel("401(k) plan pay",{exact:true}).selectOption("bonus");
    await expect(pane).toContainText("No supported monthly component");
    await page.screenshot({path:info.outputPath("alternatives.png"),fullPage:true});
    await pane.getByRole("button",{name:"Cancel",exact:true}).click();
    await expectForecastWindow(page,"2026-01-01","2027-01-01",12);
    await navigateOwner(page,"Net Worth","Investments & retirement");
    await openFinancialSection(page,"Annual contribution allowance");
    const capacity = page.getByRole("region",{name:"Contribution capacity"});
    await expect(capacity.getByRole("row").filter({hasText:"24500"}).getByRole("cell").nth(4)).toHaveText("2716.71");
    await page.screenshot({path:info.outputPath("recovered-roth.png"),fullPage:true});
  });
});
