import { expect, test, type Page } from "@playwright/test";
import { navigateOwner, showStatusActions } from "./navigation.js";

async function electRoth(page: Page) {
  await page.goto("/");
  await page.getByRole("button",{name:"Use synthetic example",exact:true}).click();
  await navigateOwner(page,"Plan","Current Plan");
  await page.getByLabel("Simulation end",{exact:true}).fill("2051-01-01");
  await page.getByLabel("Use projected current-law scenario",{exact:true}).check();
  await navigateOwner(page,"Net Worth","Investments & retirement");
  await page.getByRole("button",{name:"Manage contributions to RETIREMENT-DEMO",exact:true}).first().click();
  const form = page.getByRole("region",{name:"Saved payroll contributions"});
  await form.getByLabel("Payroll salary",{exact:true}).selectOption({label:"Example salary"});
  await form.getByLabel("Payroll contribution rate",{exact:true}).fill("5");
  await form.getByLabel("Employer / plan group",{exact:true}).fill("Example sponsor");
  await form.getByRole("button",{name:"Save payroll contribution",exact:true}).click();
}

test("501 baseline synthetic Roth through 2050", async ({page}, info) => {
  test.setTimeout(180000);
  await electRoth(page);
  const actions = await showStatusActions(page);
  await expect(actions.getByRole("status",{name:"Household forecast status"})).toHaveAttribute("data-pending","false",{timeout:90000});
  await page.screenshot({path:info.outputPath("baseline.png")});
  const pane = page.locator(".priority-pane");
  await pane.getByRole("button",{name:"Error Logs",exact:true}).first().click();
  const evidence = await page.locator("body").textContent();
  const count = (text:string) => evidence!.split(text).length - 1;
  await info.attach("baseline", {body:JSON.stringify({pay:count("Annual pay eligible for this plan is not established"),feature:count("Plan has a Roth feature is not established"), text:pane ? await pane.allTextContents() : []}), contentType:"application/json"});
  await page.screenshot({path:info.outputPath("baseline-logs.png")});
  expect(evidence).toContain("Annual pay eligible for this plan is not established");
  expect(evidence).toContain("Plan has a Roth feature is not established");
});
