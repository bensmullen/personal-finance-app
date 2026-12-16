import { createSyntheticPersonalDraft } from "../../../../src/application/index.js";
import { calculationFingerprint, type ForecastWorkerRequest } from "../../../../src/application/interactiveForecast.js";
import { createHouseholdForecastRequest } from "../../../../src/application/householdProjection.js";
import type { ConsumerHelocDrawOriginal } from "../../../../src/simulation/d2/integration/b1Shared/helocDraw.js";
import { registerConsumerDebtPublisher } from "../../../../src/simulation/d2/integration/b1Shared/originals.js";
import type { ConsumerDebtOriginalQuery, ConsumerDebtSourceBinding } from "../../../../src/simulation/d2/integration/b1Shared/references.js";
import type { Source } from "../../../../src/simulation/d2/debt/heloc/index.js";
import { civilDate, instant, utcMonthlyPeriods } from "../../../../src/time/index.js";
import { money, USD } from "../../../../src/values/index.js";

export interface PackedReplayGraph {
  graph: string;
  strings: string[];
  wire: { d: [number, { o: [string | { s: number }, unknown][] }] };
}

export function packedReplayMeasurements(encoded: string) {
  const graph = JSON.parse(encoded) as PackedReplayGraph;
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const escapedBytes = (value: unknown) => bytes(JSON.stringify(value)) - 2;
  const key = (entry: string | { s: number }) => typeof entry === "string" ? entry : graph.strings[entry.s]!;
  const components = Object.fromEntries(graph.wire.d[1].o.map(entry => [key(entry[0]), escapedBytes(entry)]));
  const breakdown = { recordKeys: 0, tags: 0, stringReferences: 0, proofReferences: 0 };
  const proofKeys = new Set(["priorTransactionId", "issuerDigest", "obligationDigest", "inventoryDigest", "inputFingerprint", "commitment"]);
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (value === null || typeof value !== "object") return;
    if ("o" in value && Array.isArray(value.o)) {
      for (const [name, field] of value.o as PackedReplayGraph["wire"]["d"][1]["o"]) {
        breakdown.recordKeys += escapedBytes(name);
        if (proofKeys.has(key(name))) breakdown.proofReferences += escapedBytes(field);
      }
    }
    if ("s" in value) breakdown.stringReferences += escapedBytes(value);
    for (const [tag, child] of Object.entries(value)) {
      breakdown.tags += escapedBytes(tag);
      visit(child);
    }
  };
  visit(graph.wire);
  return { graph, key, sizes: { ...components, sharedStrings: escapedBytes(graph.strings), ...breakdown, escapedGraph: bytes(encoded) } };
}

const workerBinding: ConsumerDebtSourceBinding = { version: "b1-debt-source/v1", family: "heloc",
  liabilityId: "90000000-0000-4000-8000-000000000008", householdId: "90000000-0000-4000-8000-000000000002",
  personId: "90000000-0000-4000-8000-000000000003", legalOwnerId: "90000000-0000-4000-8000-000000000003",
  bankAccountId: "90000000-0000-4000-8000-000000000004", scenarioId: "90000000-0000-4000-8000-000000000011",
  issuerId: "worker-heloc-issuer", issuerAccountId: "signed-heloc-line",
  issuer: { publisherId: "synthetic-worker-issuer", locator: "line-original", revisionId: "1" },
  bank: { publisherId: "synthetic-worker-bank", locator: "bank-credit", revisionId: "1" } };
const identity = "94000000-0000-4000-8000-000000000091";
const date = civilDate;
const open = date("2026-01-01"), close = date("2026-02-01");
const at = instant("2026-01-10T15:00:00.000Z");
const opening = instant(`${open}T00:00:00.000Z`), end = instant(`${close}T00:00:00.000Z`);

export function installWorkerPublishers(binding = workerBinding, runIdentity = identity, horizonEnd = end,
  repeat: boolean | { readonly drawDay: string; readonly time: string } = false) {
  const source: Source = { householdId: binding.householdId, personId: binding.personId, lineId: binding.issuerAccountId,
    liabilityAccountId: binding.liabilityId, bankAccountId: binding.bankAccountId, ruleSnapshotId: "signed-worker-heloc/v1",
    jurisdiction: "US-test", sourcePublication: "Independent synthetic publisher fixture", publishedAt: date("2025-12-01"),
    asOf: date("2025-12-01"), version: "1", projectionStatus: "verified", start: date("2024-01-01"), endExclusive: date("2036-01-01") };
  const original: ConsumerHelocDrawOriginal = { version: "b1-heloc-draw-document/v1", issuerId: binding.issuerId,
    drawInstants: [{ operationId: "worker-draw-500", effectiveAt: at }], request: {
      period: { start: open, endExclusive: close }, evaluatedAsOf: date("2025-12-31"), householdId: binding.householdId, ownerId: binding.legalOwnerId,
      borrowerId: binding.personId, lineId: binding.issuerAccountId, liabilityAccountId: binding.liabilityId, bankAccountId: binding.bankAccountId,
      currency: USD, source, creditLimit: money("1000"), openingPrincipal: money("0"), openedAt: date("2024-01-01"), closedAt: date("2030-01-01"),
      maturityAt: date("2035-01-01"), revokedAt: null, drawWindow: { start: date("2024-01-01"), endExclusive: date("2030-01-01") },
      phases: [{ start: date("2024-01-01"), endExclusive: date("2030-01-01"), kind: "interest_only_draw" },
        { start: date("2030-01-01"), endExclusive: date("2035-01-01"), kind: "amortizing" }],
      rate: { source, indexId: "synthetic-index", spreadPpm: 20000n, lookbackDays: 2, resetIntervalDays: 31, priorResetAt: open,
        priorRatePpm: 60000n, nextResetOrdinal: 2, roundingIncrementPpm: 1000n, rounding: "half_up", initialCapPpm: 20000n,
        recurringCapPpm: 10000n, lifetimeFloorPpm: 30000n, lifetimeCeilingPpm: 120000n, legalMaximum: null, resets: [], observations: [] },
      interest: { source, dayCount: "actual_365_fixed", compounding: "simple", posting: "period_end_after_daily_activity", rounding: "half_up",
        dueAt: date("2026-02-15") }, events: [{ operationId: "worker-draw-500", authorizationId: "issuer-worker-draw-500", kind: "draw",
        effectiveAt: date("2026-01-10"), sequence: 0, actorId: binding.personId, bankAccountId: binding.bankAccountId,
        authorized: true, amount: money("500"), source, funding: null }],
    } };
  const matches = (query: ConsumerDebtOriginalQuery) => query.run.runId === runIdentity && query.run.scenarioId === binding.scenarioId &&
    query.binding.liabilityId === binding.liabilityId && query.run.asOf === opening && query.run.dataCutoff === opening &&
    query.run.simulationStart === opening && query.run.simulationEnd === horizonEnd;
  const revision = { status: "active" as const, revisionId: "1", effectiveFrom: opening, effectiveUntil: horizonEnd,
    publishedAt: instant("2025-12-02T14:00:00.000Z"), knownAt: instant("2025-12-02T14:01:00.000Z") };
  const byMonth = new Map([[opening.slice(0, 7), original]]);
  if (repeat) {
    const lastStart = new Date(horizonEnd);
    lastStart.setUTCMonth(lastStart.getUTCMonth() - 1);
    for (let index = 1, start = new Date(end); start <= lastStart; index++, start.setUTCMonth(start.getUTCMonth() + 1)) {
      const month = start.toISOString().slice(0, 7);
      const period = utcMonthlyPeriods(instant(start.toISOString()), 1)[0]!;
      const day = date(`${month}-${repeat === true ? "10" : repeat.drawDay}`);
      const first = date(period.start.slice(0, 10)), next = date(period.end.slice(0, 10));
      const operationId = `worker-draw-500:${month}`;
      byMonth.set(month, { ...original, drawInstants: [{ operationId, effectiveAt: instant(`${day}T${repeat === true ? "15:00:00.000Z" : repeat.time}`) }],
        request: { ...original.request, period: { start: first, endExclusive: next },
          creditLimit: money("20000"), openingPrincipal: money(String(index * 500)),
          rate: { ...original.request.rate!, priorResetAt: first }, interest: { ...original.request.interest, dueAt: next },
          events: [{ ...original.request.events[0]!, operationId, effectiveAt: day, authorizationId: `issuer:${operationId}` }],
        } });
    }
  }
  const counts = { issuer: 0, bank: 0 };
  const withdrawn = new Set<string>();
  registerConsumerDebtPublisher({ kind: "issuer", publisherId: binding.issuer.publisherId, read: query => {
    counts.issuer++;
    const original = byMonth.get(query.eventAt.slice(0, 7));
    if (!original || !matches(query) || query.binding.issuer.locator !== binding.issuer.locator || query.issuerPurpose !== undefined ||
        withdrawn.has(query.eventAt.slice(0, 7)) || (query.eventAt.slice(8) !== "01T00:00:00.000Z" &&
        query.eventAt !== original.drawInstants[0]!.effectiveAt)) return undefined;
    return { version: "b1-debt-original-inventory/v1", kind: "issuer", query, checkedAt: opening, completeThrough: opening,
      completeness: "complete", revisions: [{ ...revision, original }] };
  } });
  registerConsumerDebtPublisher({ kind: "bank", publisherId: binding.bank.publisherId, read: query => {
    counts.bank++;
    const draw = byMonth.get(query.eventAt.slice(0, 7))?.drawInstants[0];
    if (!draw || !matches(query) || query.binding.bank.locator !== binding.bank.locator ||
        query.eventAt !== draw.effectiveAt || query.bankEvent?.eventId !== draw.operationId) return undefined;
    return { version: "b1-debt-original-inventory/v1", kind: "bank", query, checkedAt: opening, completeThrough: opening, completeness: "complete",
      revisions: [{ ...revision, original: { householdId: binding.householdId, personId: binding.personId, accountId: binding.bankAccountId,
        accountOwnerId: binding.personId, accountKind: "checking", authorization: { authorizationId: `bank:${draw.operationId}`, eventId: draw.operationId,
          eventAt: draw.effectiveAt, direction: "credit", amount: money("500") } } }],
    };
  } });
  return { counts, originals: [...byMonth.values()], withdraw: (month: string) => { withdrawn.add(month); } };
}

export function workerRequest(months = 1, distinctPublishers = false,
  options?: { readonly start: string; readonly balance: string; readonly observeAtEnd: boolean; readonly bankOpening?: string }): ForecastWorkerRequest {
  const binding = distinctPublishers ? { ...workerBinding,
    issuer: { ...workerBinding.issuer, publisherId: `${workerBinding.issuer.publisherId}-${months}` },
    bank: { ...workerBinding.bank, publisherId: `${workerBinding.bank.publisherId}-${months}` } } : workerBinding;
  const start = options?.start ?? open;
  const horizonEnd = utcMonthlyPeriods(instant(`${start}T00:00:00.000Z`), months).at(-1)!.end;
  const asOf = options?.observeAtEnd ? horizonEnd.slice(0, 10) : start;
  const base = createSyntheticPersonalDraft();
  const bank = (base.objects.Account as readonly Record<string, unknown>[])[0]!;
  // Keep only the household, member, selected scenario and debt-related opening balances.
  const model = { ...base, objects: {
    Household: base.objects.Household!, Person: base.objects.Person!,
    Scenario: base.objects.Scenario!.map(scenario => ({ ...(scenario as object), assumption_ids: [], event_ids: [] })) as never,
    Account: [{ ...bank, opening_balance: options?.bankOpening ?? "2000" }] as never,
    Liability: [{ liability_id: binding.liabilityId, liability_type: "heloc", name: "Synthetic line", owner_id: binding.legalOwnerId,
      principal: options?.balance ?? "0", current_balance: options?.balance ?? "0", interest_rate: "0.06", rate_type: "indexed",
      payment_frequency: "monthly", origination_date: "2024-01-01" }] as never,
  } };
  const request = createHouseholdForecastRequest({ baseCurrency: "USD", asOf, dataCutoff: asOf, simulationStart: start, simulationEnd: horizonEnd.slice(0, 10),
    ...(options?.observeAtEnd ? { openingMode: "b1-historical-opening/v1" as const } : {}),
    sameInstantCashFlowOrder: "income_before_expense", cashFlowExecutionAccountId: binding.bankAccountId, investmentExecutionOwnerId: binding.personId,
    investmentTransferInstructions: [], investmentPurchaseInstructions: [], liabilityExecutionOwnerId: binding.personId, liabilityExecutionProfiles: [],
    consumerDebtSources: [binding], retirementBindings: [], selectedRootScenarioId: binding.scenarioId }, identity);
  return { operation: "baseline_forecast", requestId: 1, fingerprint: calculationFingerprint("baseline_forecast", model, request), model, request,
    performanceContext: { runId: identity, dataClassification: "synthetic", modelCounts: {}, executionLocation: "browser_worker", cacheState: "miss" } };
}
