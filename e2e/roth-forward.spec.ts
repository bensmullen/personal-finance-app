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
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    const watched = new WeakSet<Worker>();
    Worker.prototype.postMessage = function(message:any, options?:any) {
      if (!watched.has(this)) {
        watched.add(this);
        this.addEventListener("message",({data})=>{
          if (data.operation !== "baseline_forecast") return;
          const pairs = (data.result?.diagnostics ?? []).map((d:any)=>[d.taxYear,d.requirement]).filter(([,r]:string[])=>r?.includes("PLAN_COMPENSATION") || r?.includes("ROTH_CATCHUP"));
          if (pairs.length) console.info("Roth baseline " + JSON.stringify([...new Set(pairs.map((pair:unknown)=>JSON.stringify(pair)))]));
        });
      }
      post.call(this,message,options);
    };
  });
  const issues: string[] = [];
  page.on("console",event=>{ if(event.text().startsWith("Roth baseline ")) issues.push(event.text()); });
  await electRoth(page);
  const actions = await showStatusActions(page);
  await expect(actions.getByRole("status",{name:"Household forecast status"})).toHaveAttribute("data-pending","false",{timeout:90000});
  await page.screenshot({path:info.outputPath("baseline.png")});
  const pane = page.locator(".priority-pane");
  await pane.getByRole("button",{name:"Error Logs",exact:true}).first().click();
  await page.screenshot({path:info.outputPath("baseline-logs.png")});
  await page.keyboard.press("Escape");
  await pane.getByRole("button",{name:/Review 2026 annual pay eligible/}).first().click();
  const dialog = page.getByRole("dialog",{name:"Edit Annual pay eligible for this plan"});
  await dialog.getByLabel("Annual pay eligible for this plan",{exact:true}).fill("54334.04");
  await dialog.getByText("Confirm & save fact").click();
  await expect.poll(()=>issues.join(" "),{timeout:110000}).toContain("ROTH_CATCHUP");
  await expect(actions.getByRole("status",{name:"Household forecast status"})).toHaveAttribute("data-pending","false",{timeout:30000});
  await pane.getByRole("button",{name:"Error Logs",exact:true}).first().click();
  const more = pane.getByRole("button",{name:"Show more log entries"});
  for(let i=0;i<5 && await more.isVisible();i++) await more.click();
  const logs = pane.getByRole("region",{name:"Error investigation"});
  await logs.getByText(/Plan has a Roth feature is not established/).first().scrollIntoViewIfNeeded();
  await page.screenshot({path:info.outputPath("future-errors.png")});
  await info.attach("future errors",{body:issues.join(" "),contentType:"text/plain"});
  await logs.screenshot({path:info.outputPath("annual-errors.png")});
  await expect(logs).toContainText("Annual pay eligible for this plan is not established");
  await expect(logs).toContainText("Plan has a Roth feature is not established");
});
