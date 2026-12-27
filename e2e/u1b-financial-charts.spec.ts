import { expect, test, type Locator, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { addPersonalObject, createEmptyPersonalDraft, createGoldenHouseholdExampleDraft, exportPersonalModelJson } from "../src/application/personalMvp.js";
import { clickFinancialDestination, navigateOwner, openFinancialSection, expectForecastWindow, showStatusActions } from "./navigation.js";

import { selectForecastChartData, type ForecastChartValue } from "../src/application/forecastChartData.js";
import type { PersonalHouseholdForecastReadModel } from "../src/application/householdProjection.js";
import type { ForecastWorkerResponse } from "../src/application/interactiveForecast.js";
import { Money, USD } from "../src/values/index.js";
import { formatExactMoney } from "../ui/entityPresentation.js";

const cashTitle = "Total Cash Balance";
const wealthTitle = "Household financial outlook chart";
const statementTitle = "Modeled statement income versus expenses";
const pageErrors = new WeakMap<Page, string[]>();

// Sample paths and the matching zero line together, in screen coordinates.
// CI 2baa16aa: statement path 230.75 + 131.25 = line y=362 (1440px),
// 155.75 + 86.25 = line y=242 (390px); negative cash ends at line y=12.
// The former cross-call boundingBox origin comparison reported 4.5px despite
// those coincident SVG edges. getBBox excludes stroke; getScreenCTM accounts
// for each element's transforms. Keep stroke extents separately in diagnostics.
async function barGeometry(chart: Locator) {
  return chart.evaluate(figure => {
    const line = figure.querySelector<SVGLineElement>(".recharts-reference-line-line");
    const axis = figure.querySelector<SVGLineElement>(".recharts-xAxis .recharts-cartesian-axis-line");
    if (!line || !axis) throw new Error("Missing chart zero line or period axis");
    const matrix = line.getScreenCTM();
    const axisMatrix = axis.getScreenCTM();
    if (!matrix || !axisMatrix) throw new Error("Missing chart screen transform");
    const start = new DOMPoint(line.x1.baseVal.value, line.y1.baseVal.value).matrixTransform(matrix);
    const end = new DOMPoint(line.x2.baseVal.value, line.y2.baseVal.value).matrixTransform(matrix);
    const axisStart = new DOMPoint(axis.x1.baseVal.value, axis.y1.baseVal.value).matrixTransform(axisMatrix);
    const axisEnd = new DOMPoint(axis.x2.baseVal.value, axis.y2.baseVal.value).matrixTransform(axisMatrix);
    const lineBox = line.getBoundingClientRect();
    return {
      zero: { start: start.y, end: end.y, svgY1: line.y1.baseVal.value, svgY2: line.y2.baseVal.value,
        boundingTop: lineBox.y, boundingHeight: lineBox.height,
        strokeHalfWidth: Number.parseFloat(getComputedStyle(line).strokeWidth) * Math.hypot(matrix.c, matrix.d) / 2 },
      plotWidth: Math.abs(axisEnd.x - axisStart.x),
      bars: Array.from(figure.querySelectorAll<SVGGraphicsElement>(".recharts-bar-rectangle .recharts-rectangle")).map(path => {
        const bounds = path.getBBox();
        const transform = path.getScreenCTM();
        if (!transform) throw new Error("Missing bar screen transform");
        const top = new DOMPoint(bounds.x, bounds.y).matrixTransform(transform);
        const bottom = new DOMPoint(bounds.x + bounds.width, bounds.y + bounds.height).matrixTransform(transform);
        const screenBox = path.getBoundingClientRect();
        return { series: path.closest(".recharts-bar")?.getAttribute("class") ?? "",
          top: Math.min(top.y, bottom.y), bottom: Math.max(top.y, bottom.y), width: Math.abs(bottom.x - top.x),
          svgTop: bounds.y, svgBottom: bounds.y + bounds.height,
          boundingTop: screenBox.y, boundingHeight: screenBox.height,
          strokeHalfWidth: Number.parseFloat(getComputedStyle(path).strokeWidth) * Math.hypot(transform.c, transform.d) / 2 };
      }).filter(bar => bar.width > 0 && bar.bottom > bar.top),
    };
  });
}

function expectBarAtZero(bar: Awaited<ReturnType<typeof barGeometry>>["bars"][number], zero: number, positive: boolean) {
  // Recharts serializes path coordinates to four decimals. 0.01 CSS px allows
  // that rounding after transforms, while still rejecting a misplaced baseline.
  expect(Math.abs((positive ? bar.bottom : bar.top) - zero)).toBeLessThanOrEqual(0.01);
  if (positive) expect(bar.top).toBeLessThan(zero);
  else expect(bar.bottom).toBeGreaterThan(zero);
}

test.beforeEach(async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on("pageerror", error => errors.push(error.message));
});

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) {
    for (const [index, chart] of (await page.getByRole("figure").filter({ has: page.locator(".recharts-bar") }).all()).entries()) {
      await testInfo.attach(`chart-bar-geometry-${index}`, {
        body: JSON.stringify(await barGeometry(chart).catch(error => ({ error: String(error) })), null, 2), contentType: "application/json",
      });
    }
    // CI-only, bounded diagnostics separate missing DOM, closed ancestors,
    // label wiring and accessible names without dumping the household document.
    const dom = await page.locator(".financial-charts").evaluateAll(containers => containers.map(container => ({
      status: container.getAttribute("data-chart-status"),
      months: container.getAttribute("data-supported-months"),
      figures: Array.from(container.querySelectorAll("figure")).map(figure => ({
        name: figure.getAttribute("aria-label"),
        visible: figure.getClientRects().length > 0 && getComputedStyle(figure).visibility !== "hidden",
        closedAncestors: (() => {
          const closed: string[] = [];
          for (let parent = figure.parentElement; parent; parent = parent.parentElement) {
            if (parent instanceof HTMLDetailsElement && !parent.open) closed.push(parent.querySelector("summary")?.textContent ?? "details");
          }
          return closed;
        })(),
        controls: Array.from(figure.querySelectorAll("select")).map(select => ({
          id: select.id, labels: Array.from(select.labels ?? []).map(label => label.textContent),
          ariaLabel: select.getAttribute("aria-label"), labelledBy: select.getAttribute("aria-labelledby"),
          visible: select.getClientRects().length > 0, disabled: select.disabled, value: select.value,
        })),
      })),
    })));
    await testInfo.attach("chart-control-dom", { body: JSON.stringify(dom, null, 2), contentType: "application/json" });
    await testInfo.attach("chart-tooltip-containment", {
      body: JSON.stringify(await page.locator(".financial-chart .chart-compact-readout").evaluateAll(readouts => readouts.map(readout => {
        const bounds = (element: Element | null) => element?.getBoundingClientRect().toJSON();
        return { readout: bounds(readout), wrapper: bounds(readout.parentElement),
          chart: bounds(readout.closest(".chart")), viewport: innerWidth,
          documentWidth: document.documentElement.scrollWidth,
          visibility: getComputedStyle(readout.parentElement!).visibility };
      })), null, 2), contentType: "application/json",
    });
    await testInfo.attach("chart-keyboard-selection", {
      body: JSON.stringify(await page.locator(".financial-chart").evaluateAll(charts => charts.map(chart => ({
        focused: chart.contains(document.activeElement) ? document.activeElement?.getAttribute("role") ?? document.activeElement?.tagName : null,
        period: chart.querySelector<HTMLSelectElement>('select[id$="-period"]')?.value,
        readout: chart.querySelector(".chart-compact-readout")?.textContent ?? null,
        tooltipVisibility: chart.querySelector(".recharts-tooltip-wrapper") ? getComputedStyle(chart.querySelector(".recharts-tooltip-wrapper")!).visibility : null,
        series: Array.from(chart.querySelectorAll(".chart-legend button")).map(button => ({ label: button.textContent, pressed: button.getAttribute("aria-pressed") })),
        lines: Array.from(chart.querySelectorAll(".recharts-line")).map(line => line.getAttribute("class")),
        bars: Array.from(chart.querySelectorAll(".recharts-bar")).map(bar => bar.getAttribute("class")),
      }))), null, 2), contentType: "application/json",
    });
    await testInfo.attach("chart-keyboard-events", {
      body: JSON.stringify(await page.evaluate(() => (window as unknown as { __chartKeys?: unknown[] }).__chartKeys ?? []), null, 2), contentType: "application/json",
    });
    await testInfo.attach("chart-horizontal-overflow", {
      body: JSON.stringify(await page.locator(".financial-charts").evaluateAll(containers => containers.flatMap(container =>
        Array.from(container.querySelectorAll("*")).filter(element => {
          const box = element.getBoundingClientRect();
          // Table cells may extend within their own accessible scroll region.
          return box.width > 0 && (box.right > innerWidth || box.left < 0) && !element.closest(".table-scroll");
        }).slice(0, 24).map(element => ({
          tag: element.tagName, class: element.getAttribute("class"),
          bounds: element.getBoundingClientRect().toJSON(),
          parent: element.parentElement?.getAttribute("class"),
          parentBounds: element.parentElement?.getBoundingClientRect().toJSON(),
          minWidth: getComputedStyle(element).minWidth, width: getComputedStyle(element).width,
        })))), null, 2), contentType: "application/json",
    });
    const charts = page.locator(".financial-charts");
    if (await charts.count() === 1) await testInfo.attach("chart-accessibility", {
      body: (await charts.ariaSnapshot()).slice(0, 12_000), contentType: "text/plain",
    });
  }
  expect(pageErrors.get(page)).toEqual([]);
});

const grouping = (chart: Locator) => chart.getByRole("combobox", { name: "Period", exact: true });
const wealthChart = (page: Page) => page.getByRole("figure", { name: wealthTitle, exact: true });

test.describe("Shared charts with touch and enlarged text", () => {
  test.use({ hasTouch: true });
  test("Investing touch selection keeps the shared compact readout in the mobile viewport", async ({ page }) => {
    await boundedGolden(page, 390);
    await clickFinancialDestination(page, "Investing");
    const chart = page.getByRole("figure", { name: "Total investment balance", exact: true });
    const plot = chart.locator(".chart");
    await plot.scrollIntoViewIfNeeded();
    const box = await plot.boundingBox();
    if (!box) throw new Error("Investment chart has no touch target");
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    const readout = chart.locator(".recharts-tooltip-wrapper .chart-compact-readout");
    await expect(readout).toBeVisible();
    await expect(readout).toContainText("Investment value:");
    const bounds = await readout.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
  });
  for (const width of [390, 1440]) for (const period of ["annual", "monthly"]) test(`Cash compact tap selection and local exact details at ${width}px with 200% text · ${period}`, async ({ page }, info) => {
    await boundedGolden(page, width);
    await clickFinancialDestination(page, "Cash");
    await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
    const cash = page.getByRole("figure", { name: cashTitle, exact: true });
    const details = cash.locator(".cash-chart-details");
    await expect(details).not.toHaveAttribute("open");
    await grouping(cash).selectOption(period);
    const graph = cash.getByRole("application");
    await graph.scrollIntoViewIfNeeded();
    const box = await graph.boundingBox();
    const readout = cash.locator(".chart-compact-readout");
    const assertContained = async () => {
      await expect(readout).toBeVisible();
      expect(await readout.evaluate(element => {
        const box = element.getBoundingClientRect();
        const chart = element.closest(".chart")!.getBoundingClientRect();
        const wrapper = element.closest(".chart-keyboard-readout, .recharts-tooltip-wrapper")!.getBoundingClientRect();
        return box.left >= chart.left && box.right <= chart.right && box.left >= 0 && box.right <= innerWidth
          && box.top >= chart.top && box.bottom <= chart.bottom
          && wrapper.left >= chart.left && wrapper.right <= chart.right && element.scrollWidth <= element.clientWidth;
      })).toBe(true);
    };
    const axis = await cash.locator(".recharts-xAxis .recharts-cartesian-axis-line").boundingBox();
    for (const fraction of [0.01, 0.99]) {
      await page.touchscreen.tap(axis!.x + axis!.width * fraction, box!.y + box!.height / 2);
      await assertContained();
    }
    await info.attach(`shared-chart-touch-${width}-${period}-200-percent`, { body: await graph.screenshot({ animations: "disabled" }), contentType: "image/png" });
    await expect(cash.locator(".recharts-line-dots circle, .recharts-active-dot")).toHaveCount(0);
    await details.locator(":scope > summary").tap();
    await expect(cash.locator(".chart-selected")).toBeVisible();
    await cash.locator(".chart-table > summary").tap();
    await expect(cash.getByRole("table")).toBeVisible();
    await cash.locator(".chart-table").scrollIntoViewIfNeeded();
    await expect(readout).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await graph.scrollIntoViewIfNeeded();
    const reentered = await graph.boundingBox();
    const reenteredAxis = await cash.locator(".recharts-xAxis .recharts-cartesian-axis-line").boundingBox();
    for (const fraction of [0.01, 0.99]) {
      await graph.hover({ position: { x: reenteredAxis!.x - reentered!.x + reenteredAxis!.width * fraction, y: reentered!.height / 2 } });
      await assertContained();
    }
    await page.mouse.move(0, 0);
    await expect(readout).toHaveCount(0);
    await graph.focus(); await page.keyboard.press("Home");
    await assertContained();
    await page.keyboard.press("End"); await assertContained();
    await grouping(cash).focus();
    await expect(readout).toHaveCount(0);
    await cash.locator(".chart-table > summary").tap();
    await cash.locator(".chart-table > summary").tap();
    await expect(cash.getByRole("table")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
});

// Observe real Worker responses without delaying, replacing or modifying them.
// Match both identities on a miss. An explicit cache hit reuses a previous
// response with the same economic fingerprint under a new request ID.
async function observeBaseline(page: Page) {
  await page.addInitScript(() => {
    const observed = window as typeof window & { __chartBaselines: ForecastWorkerResponse[] };
    observed.__chartBaselines = [];
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        this.addEventListener("message", (event: MessageEvent<ForecastWorkerResponse>) => {
          if (event.data.operation === "baseline_forecast" && event.data.outcome === "result") {
            observed.__chartBaselines = [...observed.__chartBaselines.slice(-3), event.data];
          }
        });
      }
    };
  });
}

async function appliedSource(page: Page, status: Locator) {
  const requestId = await status.getAttribute("data-request-id");
  const fingerprint = await status.getAttribute("data-fingerprint");
  const cacheHit = await status.getAttribute("data-cache-state") === "hit";
  const result = await page.evaluate(({ requestId, fingerprint, cacheHit }) => {
    const observed = window as typeof window & { __chartBaselines: ForecastWorkerResponse[] };
    const response = [...observed.__chartBaselines].reverse().find(item => item.fingerprint === fingerprint && (cacheHit || String(item.requestId) === requestId));
    return response?.outcome === "result" ? response.result as PersonalHouseholdForecastReadModel : undefined;
  }, { requestId, fingerprint, cacheHit });
  if (!result || result.status === "unavailable") throw new Error("Missing supported applied baseline Worker result");
  return result;
}

const expectedValue = (value: ForecastChartValue, signed = false) => {
  if (value.amount === null || value.status === "unavailable") return "Unavailable";
  const direction = Money.parse(value.amount, USD).compare(Money.zero(USD));
  return `${signed ? direction < 0 ? "Decrease · " : direction > 0 ? "Increase · +" : "No change · " : ""}${formatExactMoney(value.amount, value.currency)}${value.status === "incomplete" ? " · Incomplete" : ""}${value.closingAt ? ` · closing ${value.closingAt.slice(0, 10)}` : ""}`;
};

const expectedCompact = (value: ForecastChartValue, signed = false) => {
  if (value.amount === null || value.status === "unavailable") return "Unavailable";
  const number = Number(value.amount); // Display expectation only; exact source assertions remain below.
  const magnitude = Math.abs(number);
  const scale = magnitude >= 1e9 ? 1e9 : magnitude >= 1e6 ? 1e6 : magnitude >= 1e3 ? 1e3 : 1;
  const suffix = scale === 1e9 ? "B" : scale === 1e6 ? "M" : scale === 1e3 ? "k" : "";
  return `${number < 0 ? "−" : signed && number > 0 ? "+" : ""}$${(magnitude / scale).toFixed(2).replace(/\.00$/, "")}${suffix}${value.status === "incomplete" ? " · incomplete" : ""}`;
};

async function openOverview(page: Page) {
  await clickFinancialDestination(page, "Overview");
  await expect(page.getByRole("heading", { name: "Know where you stand.", exact: true, level: 1 })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Primary navigation" }).getByRole("button", { name: "Overview", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(wealthChart(page)).toBeVisible();
  const controls = wealthChart(page).locator(".cash-chart-details");
  if (await controls.getAttribute("open") === null) await controls.locator(":scope > summary").click();
}

async function runAppliedBaseline(page: Page, onPending?: () => Promise<void>) {
  await page.getByRole("button", { name: "Apply setup & run forecast", exact: true }).click();
  await onPending?.();
  const status = page.locator('.forecast-status[aria-label="Household forecast status"]');
  const priorRequest = await status.getAttribute("data-request-id");
  await showStatusActions(page);
  await page.getByRole("button", { name: "Update forecast", exact: true }).click();
  await expect(status).not.toHaveAttribute("data-request-id", priorRequest ?? "");
  await expect(status).toHaveAttribute("data-lifecycle", /^(completed|incomplete)$/, { timeout: 30_000 });
  await expect(status).toHaveAttribute("data-pending", "false");
  await expectForecastWindow(page, "2026-01-01", "2026-04-01", 3);
  return status;
}

async function boundedGolden(page: Page, width: number, monthlySpending?: string, onPending?: () => Promise<void>) {
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  await page.goto("/");
  await page.getByRole("button", { name: "Use synthetic example", exact: true }).click();
  // Geometry and signed-cash regressions retain the original short NY fixture.
  // The independently runnable U1B suite covers the new full-horizon flagship.
  await navigateOwner(page, "Settings", "Import / Export");
  await page.locator('input[type="file"]').setInputFiles({ name: "bounded-golden.json", mimeType: "application/json", buffer: Buffer.from(exportPersonalModelJson(createGoldenHouseholdExampleDraft())) });
  await page.getByRole("button", { name: "Import into session", exact: true }).click();
  await navigateOwner(page, "Money", "Income");
  await page.getByLabel("Income receiving account", { exact: true }).selectOption("90000000-0000-4000-8000-000000000004");
  await clickFinancialDestination(page, "Debt");
  await page.getByLabel("Debt owner", { exact: true }).selectOption("90000000-0000-4000-8000-000000000003");
  const loan = page.getByRole("group", { name: "Example mortgage", exact: true });
  await loan.getByLabel("First monthly payment", { exact: true }).fill("2022-02-01");
  await loan.getByLabel("Number of monthly payments", { exact: true }).fill("360");
  await loan.getByLabel("Mortgage payment account", { exact: true }).selectOption("90000000-0000-4000-8000-000000000004");
  await loan.getByLabel("Same-day mortgage order", { exact: true }).fill("1");
  if (monthlySpending) {
    await navigateOwner(page, "Money", "Spending");
    await page.getByRole("button", { name: /Living costs/ }).click();
    const editor = page.getByRole("dialog", { name: "Edit Expense", exact: true });
    await editor.getByLabel("Amount", { exact: true }).fill(monthlySpending);
    await editor.getByRole("button", { name: "Save changes", exact: true }).click();
    await expect(editor).toHaveCount(0);
  }
  await navigateOwner(page, "Plan", "Current Plan");
  await page.getByLabel("Investment owner", { exact: true }).selectOption("90000000-0000-4000-8000-000000000003");
  await page.getByLabel("Simulation start", { exact: true }).fill("2026-01-01");
  await page.getByLabel("Simulation end", { exact: true }).fill("2026-04-01");
  await openFinancialSection(page, "Tax payments & refunds");
  const taxes = page.getByRole("region", { name: "Tax payments & refunds", exact: true });
  await expect(taxes).toBeVisible();
  await taxes.getByLabel("Tax payment account", { exact: true }).selectOption({ label: "Everyday checking" });
  await taxes.getByLabel("Tax refund account", { exact: true }).selectOption({ label: "Everyday checking" });
  for (const name of ["Federal income tax", "New York"]) {
    const section = taxes.locator("summary").filter({ hasText: name }).first();
    await expect(section).toBeVisible();
    if (await section.locator("..").getAttribute("open") === null) await section.click();
    await taxes.getByRole("button", { name: `Suggest April 15 for ${name}`, exact: true }).click();
  }
  for (const checkbox of await taxes.getByRole("checkbox").all()) await checkbox.check();
  await page.locator('[data-repair="lawScenario"]').check();
  const status = await runAppliedBaseline(page, onPending);
  await openOverview(page);
  const charts = page.locator(".financial-charts");
  await expect(charts).toBeVisible();
  await expect(charts).toHaveAttribute("data-chart-status", /^(complete|incomplete)$/);
  await expect(charts).toHaveAttribute("data-supported-months", "3");
  await expect(charts.locator(".chart-coverage")).toContainText("Forecast starts January 1, 2026; available results end before April 1, 2026.");
  const range = charts.locator(".chart-range");
  await expect(range).not.toHaveAttribute("open");
  await range.locator(":scope > summary").click();
  await expect(range.getByText("Requested start (inclusive)", { exact: true }).locator("xpath=following-sibling::dd[1]")).toHaveText(/^2026-01-01(?:T.*)?$/);
  await expect(range.getByText("Requested end (exclusive)", { exact: true }).locator("xpath=following-sibling::dd[1]")).toHaveText(/^2026-04-01(?:T.*)?$/);
  await expect(range.getByText("Available results end (exclusive)", { exact: true }).locator("xpath=following-sibling::dd[1]")).toHaveText(/^2026-04-01(?:T.*)?$/);
  await range.locator(":scope > summary").click();
  return status;
}
async function exportedBytes(page: Page) {
  await navigateOwner(page, "Settings", "Import / Export");
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export current model", exact: true }).click();
  return readFile((await (await pending).path())!, "utf8");
}

for (const width of [1440, 390]) {
  test(`Investing exact sourced balance and bounded period selection at ${width}px`, async ({ page }) => {
    await observeBaseline(page);
    const status = await boundedGolden(page, width);
    const source = await appliedSource(page, status);
    const annual = selectForecastChartData(source, { granularity: "annual" });
    await clickFinancialDestination(page, "Investing");
    const chart = page.getByRole("figure", { name: "Total investment balance", exact: true });
    await expect(chart).toBeVisible();
    await chart.locator('.cash-chart-details > summary').click();
    await expect(chart.getByRole("status", { name: "Total investment balance exact selected period" }).locator("dd")).toHaveText([expectedValue(annual.points.at(-1)!.metrics.totalInvestmentValue)]);
    await expect(chart).toContainText("not earnings, realized return");
    await grouping(chart).selectOption("monthly");
    const monthly = selectForecastChartData(source);
    await chart.getByRole("combobox", { name: "Selected projected period", exact: true }).selectOption(monthly.points[0]!.periodStart);
    await expect(chart.getByRole("status", { name: "Total investment balance exact selected period" }).locator("dd")).toHaveText([expectedValue(monthly.points[0]!.metrics.totalInvestmentValue)]);
    await chart.getByRole("application").focus();
    await page.keyboard.press("Home");
    await expect(chart.locator(".chart-compact-readout")).toContainText(expectedCompact(monthly.points[0]!.metrics.totalInvestmentValue));
    const legend = chart.getByRole("button", { name: "Investment value", exact: true });
    await legend.click();
    await expect(chart.getByText(/All series hidden/)).toBeVisible();
    await legend.click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
  test(`Shared chart pending, completion and worker failure at ${width}px`, async ({ page }, info) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.addInitScript(() => {
      const control = { hold: true, queued: [] as (() => void)[], fail: false };
      Object.assign(window, { __chartDelivery: control });
      const NativeWorker = window.Worker;
      window.Worker = class extends NativeWorker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options);
          this.addEventListener("message", (event: MessageEvent<ForecastWorkerResponse>) => {
            if (!control.hold || event.data.operation !== "baseline_forecast" || event.data.outcome !== "result") return;
            event.stopImmediatePropagation();
            // Hold delivery by reference, leaving the real controller pending.
            control.queued.push(() => control.fail
              ? this.dispatchEvent(new ErrorEvent("error", { message: "Controlled worker transport failure", cancelable: true }))
              : this.dispatchEvent(new MessageEvent("message", { data: event.data })));
          });
        }
      };
    });
    const status = await boundedGolden(page, width, undefined, async () => {
      const sourceStatus = page.locator('.forecast-status[aria-label="Household forecast status"]');
      await expect(sourceStatus).toHaveAttribute("data-pending", "true");
      for (const destination of ["Overview", "Cash", "Debt"] as const) {
        await clickFinancialDestination(page, destination);
        // Count the currently selected chart owner, not hidden or sibling page frames.
        const frames = destination === "Debt"
          ? page.getByRole("region", { name: "Debt outlook", exact: true }).locator(".chart-pending")
          : page.locator("#main-content .chart-pending");
        await expect(frames).toHaveCount(destination === "Overview" ? 1 : destination === "Cash" ? 3 : 2);
        for (const frame of await frames.all()) {
          await expect(frame).toHaveText("Calculating Forecast");
          await expect(frame.locator(".status-pending")).toHaveCount(1);
          await expect(frame.locator("svg, .chart-compact-readout")).toHaveCount(0);
        }
      }
      await page.evaluate(() => { const state = (window as unknown as { __chartDelivery: { hold: boolean; queued: (() => void)[] } }).__chartDelivery; state.hold = false; state.queued.splice(0).forEach(deliver => deliver()); });
    });
    const chart = wealthChart(page);
    const toggle = chart.getByRole("button", { name: "Total assets", exact: true });
    // Each committed salary edit changes the economic fingerprint and starts
    // real worker computation. Re-submitting unchanged setup can hit the cache.
    for (const [index, failure] of [false, true, false].entries()) {
      const priorRequest = await status.getAttribute("data-request-id");
      const priorFingerprint = await status.getAttribute("data-fingerprint");
      const retainedFingerprint = await chart.locator(".chart-basis code").textContent();
      const retainedValues = await chart.locator(".chart-selected dd").allTextContents();
      await page.evaluate(fail => { const state = (window as unknown as { __chartDelivery: { hold: boolean; fail: boolean } }).__chartDelivery; state.hold = true; state.fail = fail; }, failure);
      await navigateOwner(page, "Money", "Income");
      await page.getByRole("button", { name: /Example salary/ }).click();
      const editor = page.getByRole("dialog", { name: "Edit Income", exact: true });
      await editor.getByLabel("Amount", { exact: true }).fill(String(10000 + index * 1000));
      await editor.getByRole("button", { name: "Save changes", exact: true }).click();
      await expect(editor).toHaveCount(0);
      await expect(status).toHaveAttribute("data-pending", "true");
      await expect(status).not.toHaveAttribute("data-request-id", priorRequest!);
      await expect(status).not.toHaveAttribute("data-fingerprint", priorFingerprint!);
      await openOverview(page);
      await toggle.click();
      await expect(chart).toHaveAttribute("aria-busy", "true");
      await expect(chart.locator(".chart-basis code")).toHaveText(retainedFingerprint!);
      await expect(chart.locator(".chart-selected dd")).toHaveText(retainedValues);
      await expect(chart.locator(".forecast-progress")).toHaveCount(1);
      await expect(chart.locator(".chart > .forecast-progress")).toHaveText("Calculating Forecast");
      await expect(chart.locator(".status-pending")).toHaveCSS("animation-name", "none");
      await expect(chart.locator("svg.recharts-surface, .chart-crosshair, .chart-compact-readout")).toHaveCount(0);
      const frame = await chart.locator(".chart").boundingBox();
      const progress = await chart.locator(".forecast-progress").boundingBox();
      expect(Math.abs(progress!.x + progress!.width / 2 - frame!.x - frame!.width / 2)).toBeLessThan(2);
      expect(Math.abs(progress!.y + progress!.height / 2 - frame!.y - frame!.height / 2)).toBeLessThan(2);
      const path = info.outputPath(`shared-charts-${index}-${failure ? "failure-pending" : "updating"}-${width}.png`);
      await chart.screenshot({ path, animations: "disabled" });
      await info.attach(`shared-chart-pending-${index}-${failure}-${width}`, { path, contentType: "image/png" });
      await expect.poll(() => page.evaluate(() => (window as unknown as { __chartDelivery: { queued: unknown[] } }).__chartDelivery.queued.length)).toBeGreaterThan(0);
      await page.evaluate(() => { const state = (window as unknown as { __chartDelivery: { hold: boolean; queued: (() => void)[] } }).__chartDelivery; state.hold = false; state.queued.splice(0).forEach(deliver => deliver()); });
      await expect(status).toHaveAttribute("data-pending", "false");
      await expect(chart).toHaveAttribute("aria-busy", "false");
      await expect(chart.locator(".forecast-progress")).toHaveCount(0);
      await expect(chart.locator("svg.recharts-surface")).toBeVisible();
      await expect(toggle).toHaveAttribute("aria-pressed", "false");
      if (failure) {
        await expect(status).toHaveAttribute("data-lifecycle", "error");
        await expect(chart.locator(".chart-status")).toContainText("Out of date retained result");
      } else {
        await expect(status).toHaveAttribute("data-lifecycle", /^(completed|incomplete)$/);
        await expect(chart.locator("figcaption")).not.toContainText("out of date");
        await expect(chart.locator(".chart-basis code")).toHaveText((await status.getAttribute("data-fingerprint"))!);
      }
    }
  });

  test(`Cash exact tooltips stay inside the chart on hover and keyboard at ${width}px`, async ({ page }) => {
    await observeBaseline(page);
    const status = await boundedGolden(page, width);
    const source = await appliedSource(page, status);
    await clickFinancialDestination(page, "Cash");
    const cash = page.getByRole("figure", { name: cashTitle, exact: true });
    const graph = cash.getByRole("application");
    const readout = cash.locator(".chart-compact-readout");
    for (const granularity of ["annual", "monthly"] as const) {
      await grouping(cash).selectOption(granularity);
      const points = selectForecastChartData(source, { granularity }).points;
      const assertReadout = async () => {
        await expect(readout).toBeVisible();
        const label = await readout.locator("small").textContent();
        const point = points.find(point => label?.startsWith(point.periodStart.slice(0, granularity === "annual" ? 4 : 7)));
        expect(point, "Tooltip must identify a real period with its coverage qualification").toBeDefined();
        if (!point) throw new Error("Tooltip period missing from the applied source");
        await expect(readout.locator(":scope > div")).toHaveText([
          `Total: ${expectedCompact(point.metrics.totalModeledCash)}`, `Change: ${expectedCompact(point.metrics.totalModeledCashChange, true)}`,
        ]);
        if (point.coverage === "partial_year") await expect(readout).toContainText("partial");
        await expect(cash.locator(".recharts-line-dots circle, .recharts-active-dot")).toHaveCount(0);
        // Exact containment is the product requirement. Keep page overflow
        // strict and also detect clipped text inside an otherwise fitting box.
        expect(await readout.evaluate(element => {
          const box = element.getBoundingClientRect();
          const chart = element.closest(".chart")!.getBoundingClientRect();
          return { insideChart: box.left >= chart.left && box.right <= chart.right && box.top >= chart.top && box.bottom <= chart.bottom,
            insideViewport: box.left >= 0 && box.right <= innerWidth,
            contentFits: element.scrollWidth <= element.clientWidth,
            pageFits: document.documentElement.scrollWidth <= innerWidth };
        })).toEqual({ insideChart: true, insideViewport: true, contentFits: true, pageFits: true });
      };
      await graph.scrollIntoViewIfNeeded();
      const graphBox = await graph.boundingBox();
      const axisBox = await cash.locator(".recharts-xAxis .recharts-cartesian-axis-line").boundingBox();
      if (!graphBox || !axisBox) throw new Error("Missing chart hover target");
      // First/last category centers exercise both edges of the plotted range.
      for (const fraction of [1 / (2 * points.length), 1 - 1 / (2 * points.length)]) {
        await graph.hover({ position: { x: axisBox.x - graphBox.x + axisBox.width * fraction, y: graphBox.height / 2 } });
        await assertReadout();
      }
      await grouping(cash).focus();
      await page.mouse.move(0, 0);
      await graph.focus();
      await expect(graph).toBeFocused();
      await page.keyboard.press("ArrowRight");
      await assertReadout();
    }
  });

  for (const granularity of ["annual", "monthly"] as const) test(`Cash keyboard selection survives series toggles · ${granularity} at ${width}px`, async ({ page }, info) => {
    await observeBaseline(page);
    const status = await boundedGolden(page, width);
    const source = await appliedSource(page, status);
    const points = selectForecastChartData(source, { granularity }).points;
    await clickFinancialDestination(page, "Cash");
    const cash = page.getByRole("figure", { name: cashTitle, exact: true });
    await grouping(cash).selectOption(granularity);
    const graph = cash.getByRole("application");
    const change = cash.getByRole("button", { name: "Cash Balance Change", exact: true });
    const total = cash.getByRole("button", { name: "Total Cash Balance", exact: true });
    const readout = cash.locator(".chart-compact-readout");
    const assertSelection = async (withChange: boolean) => {
      await expect(graph).toBeFocused();
      await expect(readout).toBeVisible(); // Absence cannot satisfy hidden-series assertions.
      const label = await readout.locator("small").textContent();
      const point = points.find(point => label?.startsWith(point.periodStart.slice(0, granularity === "annual" ? 4 : 7)));
      if (!point) throw new Error(`Keyboard selected a period absent from the applied source: ${label}`);
      await expect(readout.locator("small")).toHaveText(`${point.periodStart.slice(0, granularity === "annual" ? 4 : 7)} · projected${point.coverage === "partial_year" ? " · partial" : ""}`);
      await expect(readout.locator(":scope > div")).toHaveText([
        `Total: ${expectedCompact(point.metrics.totalModeledCash)}`,
        ...(withChange ? [`Change: ${expectedCompact(point.metrics.totalModeledCashChange, true)}`] : []),
      ]);
      await expect(total).toHaveAttribute("aria-pressed", "true");
      await expect(change).toHaveAttribute("aria-pressed", String(withChange));
      // Recharts propagates this series class to its group AND individual SVG
      // rectangles. The old substring selector counted 2 groups + 1 annual
      // rectangle (or +3 monthly rectangles), not 2 distinct series.
      const changeGroups = cash.locator(
        ".recharts-bar.chart-bar-totalModeledCashChange-complete, " +
        ".recharts-bar.chart-bar-totalModeledCashChange-incomplete",
      );
      await expect(changeGroups).toHaveCount(withChange ? 2 : 0);
      const geometry = await barGeometry(cash);
      const renderedChangeBars = geometry.bars.filter(bar =>
        bar.series.split(" ").some(name => name.startsWith("chart-bar-totalModeledCashChange-")));
      // Count only actual nonzero, source-supported bar geometry: hidden series
      // must lose its bars, while toggling it back restores every sourced bar.
      const expectedBars = points.filter(point => {
        const value = point.metrics.totalModeledCashChange;
        return (value.status === "complete" || value.status === "incomplete") &&
          value.amount !== null && Money.parse(value.amount, USD).compare(Money.zero(USD)) !== 0;
      }).length;
      expect(renderedChangeBars).toHaveLength(withChange ? expectedBars : 0);
      for (const capability of ["complete", "incomplete"] as const) {
        const supported = points.filter(point => {
          const value = point.metrics.totalModeledCashChange;
          return value.status === capability && value.amount !== null &&
            Money.parse(value.amount, USD).compare(Money.zero(USD)) !== 0;
        }).length;
        expect(renderedChangeBars.filter(bar =>
          bar.series.split(" ").includes(`chart-bar-totalModeledCashChange-${capability}`)))
          .toHaveLength(withChange ? supported : 0);
      }
      await expect(cash.locator(".recharts-line-dots circle, .recharts-active-dot")).toHaveCount(0);
    };
    await page.evaluate(() => {
      const state = window as unknown as { __chartKeys: unknown[] };
      state.__chartKeys = [];
      for (const type of ["focusin", "keydown"]) document.addEventListener(type, event => {
        const target = event.target as Element | null;
        const chart = target?.closest(".financial-chart");
        if (!chart) return;
        state.__chartKeys.push({ type, key: event instanceof KeyboardEvent ? event.key : null,
          role: target?.getAttribute("role"), readout: chart.querySelector(".chart-compact-readout")?.textContent ?? null,
          pressed: Array.from(chart.querySelectorAll(".chart-legend button")).map(button => button.getAttribute("aria-pressed")) });
        state.__chartKeys = state.__chartKeys.slice(-16);
      }, true);
    });
    // No preceding hover: focus, singleton payloads and legend changes stand alone.
    await graph.scrollIntoViewIfNeeded();
    await graph.focus(); await page.keyboard.press("ArrowRight");
    await assertSelection(true);
    await change.click();
    await graph.scrollIntoViewIfNeeded();
    await graph.focus(); await page.keyboard.press("ArrowRight");
    await assertSelection(false);
    await info.attach(`cash-keyboard-total-only-${granularity}-${width}`, { body: await graph.screenshot({ animations: "disabled" }), contentType: "image/png" });
    await change.click();
    await graph.scrollIntoViewIfNeeded();
    await graph.focus(); await page.keyboard.press("ArrowLeft");
    await assertSelection(true);
    await page.keyboard.press("Home");
    await expect(readout.locator("small")).toContainText(points[0]!.periodStart.slice(0, granularity === "annual" ? 4 : 7));
    await page.keyboard.press("End");
    await expect(readout.locator("small")).toContainText(points.at(-1)!.periodStart.slice(0, granularity === "annual" ? 4 : 7));
  });

  // Each journey owns a fresh three-month run; a V1 control failure cannot
  // prevent Cash, export/stale recovery or H04 coverage from executing in CI.
  test(`Overview V1 visible controls, keyboard and exact periods at ${width}px`, async ({ page }) => {
    const status = await boundedGolden(page, width);
    const wealth = wealthChart(page);
    await expect(grouping(wealth)).toBeVisible();
    await expect(grouping(wealth)).toHaveValue("annual");
    await expect(wealth.getByLabel("Period", { exact: true })).toHaveValue("annual");
    await grouping(wealth).focus();
    await expect(grouping(wealth)).toBeFocused();
    await expect(wealth.getByRole("group", { name: "Assets, liabilities and net worth legend" }).getByRole("button")).toHaveCount(3);
    await expect(page.locator(".financial-charts > .chart-coverage")).toContainText("No past account history is included.");
    await expect(page.locator(".financial-charts .chart-range")).not.toHaveAttribute("open");
    await expect(wealth).toContainText("snapshot, separate from projected periods");
    const graph = wealth.getByRole("application");
    await expect(graph).toHaveAttribute("tabindex", "0");
    await graph.focus();
    await expect(graph).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(wealth.locator(".chart-compact-readout")).toContainText("2026 · projected · partial");
    await expect(wealth.locator(".chart-selected")).toContainText("Projected 2026-01-01 → 2026-04-01 (exclusive) · partial year, 3 months");
    await expect(wealth.locator(".chart-compact-readout")).not.toContainText("Month starting");
    const request = await status.getAttribute("data-request-id");
    await grouping(wealth).selectOption("monthly");
    const range = wealth.getByRole("combobox", { name: "Monthly range starting", exact: true });
    await expect(wealth.getByLabel("Monthly range starting", { exact: true })).toBeVisible();
    await range.selectOption({ index: 1 });
    const selected = wealth.getByRole("combobox", { name: "Selected projected period", exact: true });
    await expect(selected.locator("option")).toHaveText([
      "2026-02-01 → 2026-03-01 (exclusive)",
      "2026-03-01 → 2026-04-01 (exclusive)",
    ]);
    await selected.focus();
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(selected).toHaveValue("2026-03-01T00:00:00.000Z");
    const selectedLabel = await selected.locator("option:checked").innerText();
    const readout = wealth.getByRole("status", { name: /exact selected period/ });
    await expect(readout).toContainText(`Projected ${selectedLabel}`);
    await graph.focus();
    await page.keyboard.press("ArrowRight");
    await expect(wealth.locator(".chart-compact-readout")).toContainText("projected");
    const legend = wealth.getByRole("button", { name: "Total assets", exact: true });
    await legend.focus(); await page.keyboard.press("Enter");
    await expect(legend).toHaveAttribute("aria-pressed", "false");
    await page.keyboard.press("Enter");
    await expect(legend).toHaveAttribute("aria-pressed", "true");
    const legendButtons = wealth.getByRole("group", { name: "Assets, liabilities and net worth legend" }).getByRole("button");
    for (const button of await legendButtons.all()) await button.click();
    await expect(wealth.getByText(/All series hidden/)).toBeVisible();
    for (const button of await legendButtons.all()) await button.click();
    await expect(wealth.getByText(/All series hidden/)).toHaveCount(0);
    await wealth.locator(".chart-table > summary").focus();
    await page.keyboard.press("Enter");
    const data = wealth.getByRole("region", { name: "Assets, liabilities and net worth exact data" });
    await expect(data).toBeVisible();
    await data.focus(); await expect(data).toBeFocused();
    expect(await data.locator("tbody tr").count()).toBeLessThanOrEqual(12);
    const selectedRow = data.getByRole("row").filter({ has: page.getByRole("rowheader", { name: selectedLabel, exact: true }) });
    const exactValues = await readout.locator("dd").allTextContents();
    await expect(selectedRow.getByRole("cell")).toHaveText(exactValues);
    await expect(status).toHaveAttribute("data-request-id", request!);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });

  test(`Cash V2/V3 stock, signed flows and dense responsive bars at ${width}px`, async ({ page }) => {
    // Stress the real source without assuming recognized expenses or cash change
    // have a particular sign: unmet funding can affect the modeled result.
    await observeBaseline(page);
    const status = await boundedGolden(page, width, "20000.00");
    const source = await appliedSource(page, status);
    const request = await status.getAttribute("data-request-id");
    const fingerprint = await status.getAttribute("data-fingerprint");
    const monthly = selectForecastChartData(source);
    const annual = selectForecastChartData(source, { granularity: "annual" });
    expect(monthly.points).toHaveLength(3);
    expect(annual.points).toHaveLength(1);
    await clickFinancialDestination(page, "Cash");
    await expect(page.getByRole("heading", { name: "Your cash, coming in and going out.", exact: true, level: 1 })).toBeVisible();
    const cash = page.getByRole("figure", { name: cashTitle, exact: true });
    const statements = page.getByRole("figure", { name: statementTitle, exact: true });
    await expect(cash).toBeVisible();
    await expect(statements).toBeVisible();
    await expect(page.getByText(/No past account history is included/)).toHaveCount(1);
    await expect(grouping(cash)).toHaveValue("annual");
    await expect(cash.locator(".chart-subtitle")).toHaveCount(0);
    await expect(cash.locator(".cash-chart-details")).toContainText("(Including cash in investment accounts)");
    await expect(cash.locator("figcaption")).toHaveText(cashTitle);
    await expect(cash.locator(".chart-status")).toContainText("Partial coverage");
    await expect(grouping(statements)).toHaveValue("monthly");
    await expect(statements).toContainText("not bank receipts/disbursements or disposable wages");
    await expect(cash.locator(".recharts-yAxis")).toHaveCount(1);
    await expect(statements.locator(".recharts-yAxis")).toHaveCount(1);
    const cashBox = await cash.boundingBox(), statementsBox = await statements.boundingBox();
    expect(cashBox!.y).toBeLessThan(statementsBox!.y);
    await expect(cash).toContainText("Incomplete");
    const cashDisclosure = cash.locator(".cash-chart-details");
    const statementDisclosure = statements.locator(".cash-chart-details");
    await expect(cashDisclosure).not.toHaveAttribute("open");
    await expect(statementDisclosure).not.toHaveAttribute("open");
    await statementDisclosure.locator(":scope > summary").focus();
    await page.keyboard.press("Enter");
    await expect(cashDisclosure).not.toHaveAttribute("open");
    await cashDisclosure.locator(":scope > summary").click();
    const statementEvidence = statementDisclosure.getByRole("region", { name: `${statementTitle} chart details`, exact: true });
    const cashEvidence = cashDisclosure.getByRole("region", { name: `${cashTitle} chart details`, exact: true });
    await statementEvidence.locator(".chart-table > summary").click();
    await expect(statementEvidence.getByRole("table")).toBeVisible();
    await expect(statementEvidence.getByRole("table").locator("tbody tr")).toHaveCount(3);
    const statementPeriod = statements.getByRole("combobox", { name: "Selected projected period", exact: true });
    await expect(statements.getByLabel("Monthly range starting", { exact: true })).toHaveValue(monthly.points[0]!.periodStart);
    for (const [index, point] of monthly.points.entries()) {
      const raw = source.points[index]!;
      expect(point.metrics.modeledStatementIncome.amount).toBe(raw.statementIncome.amount);
      expect(point.metrics.modeledStatementExpenses.amount).toBe(raw.statementExpenses.amount);
      expect(point.metrics.modeledStatementIncome.status).toBe(raw.outputCapabilities!.statementIncome!.status);
      expect(point.metrics.modeledStatementExpenses.status).toBe(raw.outputCapabilities!.statementExpenses!.status);
      await statementPeriod.selectOption(point.periodStart);
      const values = [expectedValue(point.metrics.modeledStatementIncome), expectedValue(point.metrics.modeledStatementExpenses)];
      await expect(statementEvidence.getByRole("table").locator("tbody tr").nth(index).getByRole("cell")).toHaveText(values);
      await expect(statements.getByRole("status", { name: `${statementTitle} exact selected period`, exact: true }).locator("dd")).toHaveText(values);
    }
    const statementGeometry = await barGeometry(statements);
    expect(statementGeometry.plotWidth).toBeGreaterThan(0);
    expect(statementGeometry.zero.start).toBe(statementGeometry.zero.end);
    let visibleBars = 0;
    let expectedBars = 0;
    for (const key of ["modeledStatementIncome", "modeledStatementExpenses"] as const) {
      for (const capability of ["complete", "incomplete"] as const) {
        const values = monthly.points.map(point => point.metrics[key]).filter(value =>
          value.status === capability && value.amount !== null && Money.parse(value.amount, USD).compare(Money.zero(USD)) !== 0);
        expectedBars += values.length;
        const boxes = statementGeometry.bars.filter(bar => bar.series.split(" ").includes(`chart-bar-${key}-${capability}`));
        expect(boxes).toHaveLength(values.length);
        for (const [index, box] of boxes.entries()) {
          visibleBars++;
          // Two semantic stacks occupy the three monthly bands; complete and
          // incomplete Bar elements must not create four narrow series slots.
          expect(box.width).toBeGreaterThan(statementGeometry.plotWidth / 3 * 0.3);
          const positive = Money.parse(values[index]!.amount!, USD).compare(Money.zero(USD)) > 0;
          expectBarAtZero(box, statementGeometry.zero.start, positive);
        }
        const bars = statements.locator(`.chart-bar-${key}-${capability} .recharts-rectangle`);
        for (const bar of await bars.all()) {
          await expect(bar).toHaveAttribute("fill", key === "modeledStatementIncome" ? "#3e5f8a" : "#9b5b2d");
          await expect(bar).toHaveAttribute("fill-opacity", capability === "incomplete" ? "0.5" : "1");
          await expect(bar).toHaveAttribute("stroke-opacity", capability === "incomplete" ? "0.5" : "1");
          await expect(bar).not.toHaveAttribute("stroke-dasharray");
        }
      }
    }
    expect(expectedBars).toBeGreaterThan(0);
    expect(visibleBars).toBe(expectedBars);
    expect(statementGeometry.bars).toHaveLength(expectedBars);
    await cashEvidence.locator(".chart-table > summary").click();
    await expect(cashEvidence.getByRole("table").locator("tbody tr")).toHaveCount(1);
    const closingCash = source.points.at(-1)!.cash.amount;
    const change = Money.parse(closingCash, USD).minus(Money.parse(source.openingSnapshot.cash.amount, USD)).amount.toString();
    expect(annual.points[0]!.metrics.totalModeledCash.amount).toBe(closingCash);
    expect(annual.points[0]!.metrics.totalModeledCashChange.amount).toBe(change);
    for (const [index, point] of monthly.points.entries()) {
      expect(point.metrics.totalModeledCash.status).toBe(source.points[index]!.outputCapabilities!.cash!.status);
      const previous = index === 0 ? source.openingSnapshot : source.points[index - 1]!;
      expect(point.metrics.totalModeledCashChange.status).toBe(
        point.metrics.totalModeledCash.status === "complete" && previous.outputCapabilities!.cash!.status === "complete" ? "complete" : "incomplete",
      );
    }
    // A three-month annual group is explicitly incomplete even if its closes
    // are supported; readouts/tables must retain that qualification.
    expect(annual.points[0]!.metrics.totalModeledCash.status).toBe("incomplete");
    expect(annual.points[0]!.metrics.totalModeledCashChange.status).toBe("incomplete");
    const cashValues = [expectedValue(annual.points[0]!.metrics.totalModeledCash), expectedValue(annual.points[0]!.metrics.totalModeledCashChange, true)];
    await expect(cash.getByRole("status", { name: `${cashTitle} exact selected period`, exact: true }).locator("dd")).toHaveText(cashValues);
    await expect(cashEvidence.getByRole("table").locator("tbody td")).toHaveText(cashValues);
    const cashGeometry = await barGeometry(cash);
    expect(cashGeometry.zero.start).toBe(cashGeometry.zero.end);
    const changeDirection = Money.parse(change, USD).compare(Money.zero(USD));
    for (const bar of cashGeometry.bars) {
      expect(bar.series).toContain("chart-bar-totalModeledCashChange-incomplete");
      expectBarAtZero(bar, cashGeometry.zero.start, changeDirection > 0);
    }
    const changeBars = cash.locator(".recharts-bar-rectangle .recharts-rectangle");
    for (const bar of await changeBars.all()) {
      await expect(bar).toHaveAttribute("fill", changeDirection < 0 ? "#a43d3d" : changeDirection > 0 ? "#1e6756" : "#66726d");
      await expect(bar).toHaveAttribute("fill-opacity", "0.5");
      await expect(bar).toHaveAttribute("stroke-opacity", "0.5");
      await expect(bar).toHaveAttribute("aria-label", /partial year, 3 months/);
    }
    expect(cashGeometry.bars).toHaveLength(changeDirection === 0 ? 0 : 1);
    const cashLegend = cash.getByRole("button", { name: "Cash Balance Change", exact: true });
    await cashLegend.focus(); await page.keyboard.press("Enter");
    await expect(cashLegend).toHaveAttribute("aria-pressed", "false");
    await page.keyboard.press("Enter");
    await expect(cashLegend).toHaveAttribute("aria-pressed", "true");
    await cash.getByRole("application").focus(); await page.keyboard.press("ArrowRight");
    await expect(cash.locator(".chart-compact-readout > div")).toHaveText([
      `Total: ${expectedCompact(annual.points[0]!.metrics.totalModeledCash)}`,
      `Change: ${expectedCompact(annual.points[0]!.metrics.totalModeledCashChange, true)}`,
    ]);
    await grouping(statements).selectOption("annual");
    await expect(statementEvidence.getByRole("table").locator("tbody tr")).toHaveCount(1);
    await expect(statementEvidence.getByRole("table")).toContainText("partial year, 3 months");
    for (const [metric, field] of [["modeledStatementIncome", "statementIncome"], ["modeledStatementExpenses", "statementExpenses"]] as const) {
      const coveredSum = source.points.reduce((sum, point) => sum.plus(Money.parse(point[field].amount, USD)), Money.zero(USD)).amount.toString();
      expect(annual.points[0]!.metrics[metric].amount).toBe(coveredSum);
    }
    const statementValues = [expectedValue(annual.points[0]!.metrics.modeledStatementIncome), expectedValue(annual.points[0]!.metrics.modeledStatementExpenses)];
    await expect(statements.getByRole("status", { name: `${statementTitle} exact selected period`, exact: true }).locator("dd")).toHaveText(statementValues);
    await expect(statementEvidence.getByRole("table").locator("tbody td")).toHaveText(statementValues);
    await grouping(statements).selectOption("monthly");
    await expect(statementEvidence.getByRole("table").locator("tbody tr")).toHaveCount(3);
    await expect(status).toHaveAttribute("data-request-id", request!);
    await expect(status).toHaveAttribute("data-fingerprint", fingerprint!);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });

  test(`Read-only Overview to Cash export, retained stale result and edit recovery at ${width}px`, async ({ page }) => {
    const status = await boundedGolden(page, width);
    const before = await exportedBytes(page);
    await openOverview(page);
    const wealth = wealthChart(page);
    await grouping(wealth).selectOption("monthly");
    await wealth.locator(".chart-table > summary").click();
    await expect(wealth.getByRole("table")).toBeVisible();
    await clickFinancialDestination(page, "Cash");
    const cash = page.getByRole("figure", { name: cashTitle, exact: true });
    await expect(cash).toBeVisible();
    await grouping(cash).selectOption("monthly");
    await cash.getByRole("button", { name: "Cash Balance Change", exact: true }).click();
    await expect(cash.getByRole("button", { name: "Cash Balance Change", exact: true })).toHaveAttribute("aria-pressed", "false");
    expect(await exportedBytes(page)).toBe(before);

    // Block a replacement run with an invalid window, then commit a real income
    // edit. This makes the retained result observably stale without a timing race.
    await navigateOwner(page, "Plan", "Current Plan");
    await page.getByLabel("Simulation end", { exact: true }).fill("2026-01-01");
    await navigateOwner(page, "Money", "Income");
    const routing = page.getByRole("region", { name: "Income deposit routing", exact: true });
    await expect(routing).toBeVisible();
    await routing.getByLabel("Income receiving account", { exact: true }).selectOption("");
    await expect(routing.getByLabel("Income receiving account", { exact: true })).toHaveValue("");
    await page.getByRole("button", { name: /Example salary/ }).click();
    const editor = page.getByRole("dialog", { name: "Edit Income", exact: true });
    await editor.getByLabel("Amount", { exact: true }).fill("10000.00");
    await editor.getByRole("button", { name: "Save changes", exact: true }).click();
    await expect(editor).toHaveCount(0);
    const changed = JSON.parse(await exportedBytes(page));
    expect(changed.objects.Income.some((income: { amount: string }) => income.amount === "10000.00")).toBe(true);
    await openOverview(page);
    await expect(status).toHaveAttribute("data-lifecycle", "stale");
    await expect(page.locator(".chart-freshness")).toContainText("Out of date");
    await expect(wealth).toContainText("out of date");
    await page.screenshot({ path: test.info().outputPath("stale-overview-" + width + "-full.png"), fullPage: true });
    await expect(page.locator(".financial-charts")).toHaveAttribute("data-supported-months", "3");

    // Repair through the same visible owners and apply a replacement baseline.
    await navigateOwner(page, "Money", "Income");
    await routing.getByLabel("Income receiving account", { exact: true }).selectOption({ label: "Everyday checking" });
    await navigateOwner(page, "Plan", "Current Plan");
    await page.getByLabel("Simulation end", { exact: true }).fill("2026-04-01");
    await runAppliedBaseline(page);
    await openOverview(page);
    await expect(page.locator(".chart-freshness")).toHaveCount(0);
    await expect(wealth).not.toContainText("out of date");
    await expect(page.locator(".financial-charts")).toHaveAttribute("data-supported-months", "3");
    const recovered = JSON.parse(await exportedBytes(page));
    expect(recovered.objects.Income.some((income: { amount: string }) => income.amount === "10000.00")).toBe(true);
  });

  test(`H04 opening-only, zero-investments and no-result state at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    // Narrow H04 blueprint subset: recorded opening cash only. It deliberately
    // does not claim a fully authored/forecast-ready H04 household or assume enrollment.
    const id = (suffix: string) => `b0400000-0000-4000-8000-${suffix.padStart(12, "0")}`;
    let draft = createEmptyPersonalDraft(id("1"));
    draft = addPersonalObject(draft, "Household", id("2"), { name: "Rick Barlow · H04 opening only", members: [id("3")] });
    draft = addPersonalObject(draft, "Person", id("3"), { household_id: id("2"), first_name: "Rick", last_name: "Barlow", date_of_birth: "1981-01-01" });
    draft = addPersonalObject(draft, "Account", id("4"), { name: "H04 checking", account_type: "checking", owner_id: id("3"), currency: "USD", opening_date: "2026-01-01", opening_balance: "1350" });
    draft = addPersonalObject(draft, "Account", id("5"), { name: "H04 savings", account_type: "savings", owner_id: id("3"), currency: "USD", opening_date: "2026-01-01", opening_balance: "2400" });
    await page.goto("/");
    await page.getByRole("button", { name: "Use synthetic example", exact: true }).click();
    await navigateOwner(page, "Settings", "Import / Export");
    await page.locator('input[type="file"]').setInputFiles({ name: "h04-opening-only.json", mimeType: "application/json", buffer: Buffer.from(exportPersonalModelJson(draft)) });
    await page.getByRole("button", { name: "Import into session", exact: true }).click();
    await clickFinancialDestination(page, "Investing");
    await expect(page.getByRole("region", { name: "Investing outlook" })).toContainText("No investment holdings recorded");
    await expect(page.getByRole("figure", { name: "Total investment balance", exact: true })).toHaveCount(0);
    await clickFinancialDestination(page, "Overview");
    await expect(page.getByRole("figure", { name: "Household financial outlook chart" })).toHaveCount(0);
    await expect(page.locator('.forecast-status[aria-label="Household forecast status"]')).toHaveAttribute("data-lifecycle", "idle");
    await expect(page.getByRole("region", { name: "Your money over time", exact: true }).getByText("Your forecast is not ready yet", { exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "Your finances today", exact: true }).getByRole("article", { name: "Cash and savings", exact: true }).locator(".calm-metric-value")).toHaveText("$3750.00");
    const correction = page.getByRole("alert", { name: "Priority correction", exact: true });
    // This intentionally plan-less, opening-cash-only H04 fixture is blocked first by
    // the missing Current Plan—not by the later income-account setup dependency.
    await expect(correction).toContainText("Choose one enabled Current Plan");
    await expect(correction.getByRole("button", { name: "Review forecast dates", exact: true })).toBeVisible();
    await correction.getByRole("button", { name: "Review forecast dates", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Your current plan", exact: true })).toBeVisible();
    await clickFinancialDestination(page, "Cash");
    await expect(page.getByText(/No supported cash forecast yet/)).toBeVisible();
    await expect(page.locator(".financial-chart")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}
