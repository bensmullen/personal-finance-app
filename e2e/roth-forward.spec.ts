import { writeFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { expectForecastWindow, navigateOwner, openFinancialSection, saveCurrentModel, showStatusActions } from "./navigation.js";

const form = (page: Page) => page.getByRole("region",{name:"Saved payroll contributions"});
const pane = (page: Page) => page.getByRole("region",{name:"Planning assumptions",exact:true});
async function electRoth(page: Page, end: string) {
  await page.goto("/");
  await page.getByRole("button",{name:"Use synthetic example",exact:true}).click();
  await navigateOwner(page,"Plan","Current Plan");
  await page.getByLabel("Simulation end",{exact:true}).fill(end);
  await expect(page.getByLabel("Use projected current-law scenario",{exact:true})).toBeChecked();
  await navigateOwner(page,"Net Worth","Investments & retirement");
  await page.getByRole("button",{name:"Manage contributions to RETIREMENT-DEMO",exact:true}).first().click();
  const editor = form(page);
  await expect(editor.getByLabel("Payroll contribution character",{exact:true})).toHaveValue("roth_401k");
  await expect(editor.getByLabel("Payroll salary",{exact:true})).toHaveValue("90000000-0000-4000-8000-000000000005");
  await editor.getByLabel("Payroll contribution rate",{exact:true}).fill("5");
  await editor.getByLabel("Employer / plan group",{exact:true}).fill("Example sponsor");
  await expect(editor).toContainText("Plan pay: Base salary only · Modeled");
  await expect(editor).toContainText("Roth feature: Yes · Assumed");
  await editor.getByRole("button",{name:"Save payroll contribution",exact:true}).click();
  await expect(editor.getByText(/^Saved payroll: roth 401k/)).toBeVisible();
}

// Independent paycheck oracle. July 2026 is month zero. Convert the effective
// annual increase directly to cents, then apply half-even to the 5% election.
function usage2050() {
  let cents = 0;
  for(let month=282;month<294;month++) {
    const paycheck = Math.round(900000 * Math.pow(1.03,month/12));
    const whole = Math.floor(paycheck / 20), remainder = paycheck % 20;
    cents += whole + Number(remainder > 10 || remainder === 10 && whole % 2 === 1);
  }
  return String(cents / 100);
}

for (const width of [1440,390]) test.describe("Existing synthetic Roth " + width, () => {
  test.use({viewport:{width,height: width === 390 ? 844 : 900},hasTouch:width === 390});
  test("501 posts 2026 through 2050 without annual authoring",async({page},info)=>{
    test.setTimeout(180000);
    const metrics: { months:number; capacityBytes:number; rows:number; last:string; workplaceErrors:number }[] = [];
    page.on("console",event => {
      if (event.text().startsWith("Roth metrics ")) metrics.push(JSON.parse(event.text().slice("Roth metrics ".length)));
    });
    await page.addInitScript(() => {
      const post = Worker.prototype.postMessage;
      const watched = new WeakSet<Worker>();
      Worker.prototype.postMessage = function(message:any, options?:any) {
        if (!watched.has(this)) {
          watched.add(this);
          this.addEventListener("message",({data})=>{
            if (data.operation !== "baseline_forecast" || data.outcome !== "result") return;
            const rows = data.result?.contributionCapacities;
            if (rows?.some((r:any)=>r.modeledRoth)) console.info("Roth metrics " + JSON.stringify({
              months:data.result.points.length,capacityBytes:new TextEncoder().encode(JSON.stringify(rows)).length,
              rows:rows.length,workplaceErrors:data.result.diagnostics.filter((d:any)=>/PLAN_COMPENSATION|ROTH_FEATURE|ROTH_CATCHUP/.test(d.requirement)).length,
              last:rows.find((r:any)=>r.year===2050 && r.modeledRoth)?.forecastUsage,
            }));
          });
        }
        post.call(this,message,options);
      };
    });
    await electRoth(page,"2051-01-01");
    const summary = form(page).locator(".workplace-summary");
    await summary.evaluate(el=>el.scrollIntoView({block:"center"}));
    await summary.screenshot({path:info.outputPath("election.png")});
    const actions = await showStatusActions(page);
    const status = actions.getByRole("status",{name:"Household forecast status"});
    await expect(status).toHaveAttribute("data-modeled-periods","300",{timeout:110000});
    await expect(status).toHaveAttribute("data-pending","false",{timeout:90000});
    await expect(status).toHaveAttribute("data-lifecycle","completed");
    await expectForecastWindow(page,"2026-01-01","2051-01-01",300);
    if (await page.getByRole("button",{name:"More",exact:true}).getAttribute("aria-expanded",{timeout:500}).catch(()=>null) === "true")
      await page.getByRole("button",{name:"More",exact:true}).click();
    await expect(page.locator("body")).not.toContainText(/Annual pay eligible for this plan is not established|Plan has a Roth feature is not established/);
    await openFinancialSection(page,"Annual contribution allowance");
    const table = page.getByRole("region",{name:"Contribution capacity"});
    const additions = table.getByRole("row").filter({hasText:"Modeled plan pay"});
    const elective = table.getByRole("row").filter({hasText:"Assumed Roth feature"});
    await expect(additions).toHaveCount(25);
    await expect(elective).toHaveCount(25);
    for(const [year,limit,used] of [[2026,"54334.04","2716.71"],[2050,"72000",usage2050()]] as const) {
      const row = additions.filter({hasText:"/ " + year});
      await expect(row.getByRole("cell").nth(2)).toHaveText(limit);
      await expect(row.getByRole("cell").nth(4)).toHaveText(used);
      await expect(elective.filter({hasText:"/ " + year}).getByRole("cell").nth(4)).toHaveText(used);
      await row.evaluate(el=>el.scrollIntoView({block:"center"}));
      await page.screenshot({path:info.outputPath("posted-"+year+".png")});
    }
    expect(usage2050()).toBe("10963.98");
    await expect(elective.filter({hasText:"/ 2050"}).getByRole("cell").nth(2)).toHaveText("24500");
    await expect(elective.filter({hasText:"/ 2050"}).getByRole("cell").nth(6)).toHaveText("13536.02");
    const measurement = metrics.find(row=>row.months===300);
    expect(measurement).toMatchObject({rows:50,last:usage2050(),workplaceErrors:0});
    expect(measurement!.capacityBytes).toBeLessThan(50 * 1024);
    await writeFile(info.outputPath("worker-summary.json"),JSON.stringify(measurement));
    await expect(elective.filter({hasText:"/ 2050"})).toContainText("Ordinary limit only");
  });

  test("forward changes, return, cancel, undo and reload at double text size",async({page},info)=>{
    test.setTimeout(150000);
    await electRoth(page,"2027-01-01");
    const review = form(page).getByRole("button",{name:"Review assumptions",exact:true});
    if(width === 390) await review.tap(); else await review.press("Enter");
    const panel = pane(page);
    const year = panel.getByLabel("Plan pay year",{exact:true});
    const roth = panel.getByLabel("Roth availability",{exact:true});
    const pay = panel.getByLabel("401(k) plan pay",{exact:true});
    await expect(pay).toBeFocused();
    await page.addStyleTag({content:"html {font-size:200%}"});
    await year.selectOption("2028");
    await roth.selectOption("verified");
    await roth.press("Escape");
    await expect(roth).toHaveValue("yes");
    await expect(pay).toBeFocused();
    await roth.selectOption("no");
    await panel.getByRole("button",{name:"Save from 2028"}).click();
    const undo = page.getByRole("button",{name:"Undo last local edit",exact:true});
    await undo.click();
    await expect(roth).toHaveValue("yes");
    await roth.selectOption("no");
    await panel.getByRole("button",{name:"Save from 2028"}).click();
    await year.selectOption("2027");
    await expect(roth).toHaveValue("yes");
    await year.selectOption("2030");
    await expect(roth).toHaveValue("no");
    await roth.selectOption("yes");
    await panel.getByRole("button",{name:"Save from 2030"}).click();
    await year.selectOption("2050");
    await expect(roth).toHaveValue("yes");
    await year.selectOption("2030");
    await panel.getByRole("button",{name:"Return to prior assumption"}).click();
    await expect(roth).toHaveValue("no");
    await roth.evaluate(node=>node.scrollIntoView({block:"center"}));
    await page.screenshot({path:info.outputPath("roth-200.png")});
    expect(await panel.evaluate(el=>el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await undo.click();
    await expect(roth).toHaveValue("yes");
    await panel.getByRole("button",{name:"Return to contribution"}).click();
    await expect(review).toBeFocused();
    await saveCurrentModel(page);
    await page.reload();
    await page.getByRole("button",{name:"Load saved model",exact:true}).click();
    await navigateOwner(page,"Plan","Assumptions");
    for (const [at,expected] of [["2027","yes"],["2029","no"],["2050","yes"]] as const) {
      await year.selectOption(at);
      await expect(roth).toHaveValue(expected);
    }
  });
});

test("recorded No takes precedence and opens the exact plan owner from Error Logs",async({page},info)=>{
  test.setTimeout(120000);
  await electRoth(page,"2027-01-01");
  await expectForecastWindow(page,"2026-01-01","2027-01-01",12);
  await form(page).getByRole("button",{name:"Review assumptions",exact:true}).click();
  await pane(page).getByText("Annual plan records · 2026").click();
  const owner = /Review 2026 plan has a roth feature · Example sponsor/i;
  await pane(page).getByRole("button",{name:owner}).click();
  const dialog = page.getByRole("dialog",{name:"Edit Plan has a Roth feature"});
  const select = dialog.getByLabel("Plan has a Roth feature",{exact:true});
  await select.selectOption("false");
  await dialog.getByRole("button",{name:"Confirm & save fact"}).click();
  await expect(pane(page)).toContainText("No · Recorded plan terms");
  const issue = page.locator(".priority-pane");
  await expect(issue).toContainText("Roth is unavailable",{timeout:30000});
  await issue.getByRole("button",{name:"Error Logs"}).click();
  const logs = issue.getByRole("region",{name:"Error investigation"});
  await logs.getByText("Technical evidence",{exact:true}).first().click();
  await expect(logs).toContainText("ROTH_FEATURE_UNAVAILABLE");
  await logs.screenshot({path:info.outputPath("recorded-no.png")});
  await logs.getByRole("button",{name:owner}).first().click();
  await expect(select).toBeFocused();
  await expect(select).toHaveValue("false");
  await select.selectOption("true");
  await dialog.getByRole("button",{name:"Confirm & save fact"}).click();
  await expectForecastWindow(page,"2026-01-01","2027-01-01",12);
  await expect(issue).toHaveCount(0);
});

for (const width of [1440,390]) test("New household selects modeled workplace assumptions " + width, async({page},info)=>{
  test.setTimeout(120000);
  await page.setViewportSize({width,height:width === 390 ? 844 : 900});
  await page.goto("/");
  for (const [name,value] of [["Household name","New scenario"],["Monthly income","6000"],["Opening cash balance","1000"],
    ["Asset cost basis","0"],["Current debt","0"],["Monthly spending","2000"]] as const) {
    await page.getByLabel(name,{exact:true}).fill(value);
    await page.getByRole("button",{name:"Continue",exact:true}).click();
  }
  await page.getByLabel("Projection start date",{exact:true}).fill("2026-01-01");
  await page.getByLabel("Projection horizon (years)",{exact:true}).fill("25");
  await page.getByRole("button",{name:"Finish setup",exact:true}).click();
  await navigateOwner(page,"Net Worth","Investments & retirement");
  await page.getByRole("button",{name:"+ Add Account",exact:true}).click();
  const account = page.getByRole("dialog",{name:"Create Account"});
  await account.getByLabel("Name",{exact:true}).fill("Workplace savings");
  await account.getByLabel("Account type",{exact:true}).selectOption("roth_401k");
  await account.getByLabel("Owner",{exact:true}).selectOption({index:1});
  await account.getByLabel("Account opened",{exact:true}).fill("2026-01-01");
  await account.getByLabel("Tax treatment",{exact:true}).selectOption("tax_free");
  await account.getByRole("button",{name:"Create Account",exact:true}).click();
  await page.getByRole("button",{name:"Review account Workplace savings",exact:true}).click();
  await page.getByRole("button",{name:"+ Add Investment",exact:true}).click();
  const holding = page.getByRole("dialog",{name:"Create Investment"});
  await holding.getByLabel("Investment type",{exact:true}).selectOption("fund");
  await holding.getByLabel("Symbol",{exact:true}).fill("SAVINGS");
  await holding.getByLabel("Opening unit price",{exact:true}).fill("100");
  await holding.getByRole("button",{name:"Create Investment",exact:true}).click();
  await page.getByRole("button",{name:"Manage contributions to SAVINGS",exact:true}).first().click();
  await form(page).getByLabel("Payroll contribution rate",{exact:true}).fill("5");
  await form(page).getByLabel("Employer / plan group",{exact:true}).fill("New employer");
  await form(page).getByRole("button",{name:"Save payroll contribution",exact:true}).click();
  await expect(form(page)).toContainText("Roth feature: Yes · Assumed");
  await form(page).getByRole("button",{name:"Review assumptions",exact:true}).click();
  await expect(pane(page)).toContainText("72,984.71 USD");
  await pane(page).getByLabel("Plan pay year",{exact:true}).selectOption("2050");
  await expect(pane(page)).toContainText("Roth available — Yes · Planning assumption");
  await expect(pane(page)).toContainText("148,362.9 USD");
  await pane(page).locator("fieldset").first().screenshot({path:info.outputPath("new-plan.png")});
});
