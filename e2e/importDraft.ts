import { exportPersonalModelJson } from "../src/application/personalMvp.js";

export const importDraft = async (
  page: import("@playwright/test").Page,
  draft: unknown,
) => {
  await page.goto("/");
  // Import-only journeys need a normal workspace, not an unrelated age-90
  // worker racing their bounded historical forecast. Keep flagship one-click
  // execution in its independent full-horizon acceptance cases.
  for (const [label, value] of [["Household name", "Import workspace"], ["Monthly income", "0"], ["Opening cash balance", "0"], ["Asset cost basis", "0"], ["Current debt", "0"], ["Monthly spending", "0"]] as const) {
    await page.getByLabel(label, { exact: true }).fill(value);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
  }
  await page.getByLabel("Projection horizon (years)", { exact: true }).fill("1");
  await page.getByRole("button", { name: "Finish setup", exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("button", { name: "Import / Export", exact: true })
    .click();
  await page.locator('input[type="file"]').setInputFiles({
    name: "fixture.json",
    mimeType: "application/json",
    buffer: Buffer.from(exportPersonalModelJson(draft as never)),
  });
  await page.getByRole("button", { name: "Import into session" }).click();
};
