import { addPersonalObject, createEmptyPersonalDraft } from "../../../../../src/application/personalMvp.js";
import { createHouseholdForecastRequest } from "../../../../../src/application/householdProjection.js";
import { calculationFingerprint, type ForecastWorkerRequest } from "../../../../../src/application/interactiveForecast.js";
import { domainId } from "../../../../../src/identity/index.js";
import { registerHouseholdBankOriginalProvider, type HouseholdBankOriginal } from "../../../../../src/simulation/d2/integration/householdBank/index.js";
import { canonicalSerialize } from "../../../../../src/simulation/run.js";
import { civilDate, instant, utcMonthlyPeriods } from "../../../../../src/time/index.js";
import { bank, household, person, uuid } from "../../medicareBank/scenario.js";

// The existing Medicare fixture API uses these canonical roster identifiers.
// Each other publisher below is owned by this witness and has its own IDs.
export const family = {
  household, worker: person(), retiree: person(1), checking: bank(4), personal: bank(1), benefitBank: bank(5),
  brokerage: domainId("account", uuid(8701)), tips: domainId("position", uuid(8702)),
  ee: domainId("position", uuid(8703)), scenario: uuid(6),
};
export const date = civilDate;
export const at = (day: string) => instant(`${day}T00:00:00.000Z`);
export const start = "2026-01-01";
export const bytes = (value: unknown) => Buffer.byteLength(canonicalSerialize(value));

export function horizon(months: number) {
  const periods = utcMonthlyPeriods(at(start), months);
  const end = periods.at(-1)!.end.slice(0, 10);
  return { periods, end };
}

export function draft(opening = "421.19", personalOpening = "42.06") {
  let model = createEmptyPersonalDraft(uuid(8700));
  model = addPersonalObject(model, "Household", family.household, {
    name: "Cedar household", members: [family.worker, family.retiree], household_type: "couple",
    filing_status: "married_joint", formation_date: "2005-01-01", primary_jurisdiction: "US-NY",
  });
  model = addPersonalObject(model, "Person", family.worker, {
    household_id: family.household, first_name: "Robin", last_name: "Cedar",
    date_of_birth: "1961-01-20", residence_jurisdiction: "US-NY",
  });
  model = addPersonalObject(model, "Person", family.retiree, {
    household_id: family.household, first_name: "Lee", last_name: "Cedar",
    date_of_birth: "1957-08-14", residence_jurisdiction: "US-NY",
  });
  model = addPersonalObject(model, "Account", family.checking, {
    name: "Joint checking", owner_id: family.household, account_type: "checking",
    opening_date: start, opening_balance: opening,
  });
  model = addPersonalObject(model, "Account", family.personal, {
    name: "Lee checking", owner_id: family.retiree, account_type: "checking",
    opening_date: start, opening_balance: personalOpening,
  });
  model = addPersonalObject(model, "Account", family.benefitBank, {
    name: "Social Security checking", owner_id: family.household, account_type: "checking",
    opening_date: start, opening_balance: "0.00",
  });
  return addPersonalObject(model, "Scenario", family.scenario, {
    name: "Cedar financial witness", start_date: start, end_date: "2029-01-01",
    timestep: "monthly", enabled: true, stochastic: false, assumption_ids: [], event_ids: [],
  });
}

type Configuration = Parameters<typeof createHouseholdForecastRequest>[0];
export function request(model: ReturnType<typeof draft>, months: number, runIdentity: string,
  selection: Partial<Configuration> = {}): ForecastWorkerRequest {
  const { end } = horizon(months);
  const forecast = createHouseholdForecastRequest({
    baseCurrency: "USD", asOf: end, dataCutoff: end, simulationStart: start, simulationEnd: end,
    sameInstantCashFlowOrder: "income_before_expense", cashFlowExecutionAccountId: family.checking,
    investmentExecutionOwnerId: family.worker, investmentTransferInstructions: [], investmentPurchaseInstructions: [],
    liabilityExecutionOwnerId: family.worker, liabilityExecutionProfiles: [], retirementBindings: [],
    selectedRootScenarioId: family.scenario, ...selection,
  }, runIdentity);
  return { operation: "baseline_forecast", requestId: 1, model, request: forecast,
    fingerprint: calculationFingerprint("baseline_forecast", model, forecast),
    performanceContext: { runId: runIdentity, dataClassification: "synthetic", modelCounts: {},
      executionLocation: "browser_worker", cacheState: "miss" } };
}

export interface SourceWork {
  reads: number;
  returnedBytes: number;
  immutableBytesRead: number;
  uniqueBooks: number;
  uniqueBookBytes: number;
  seeds: number;
  frontiers: number;
  installments: number;
}

export function meter(enabled: boolean) {
  const work = new Map<string, SourceWork>();
  const measuredBooks = new WeakMap<object, number>();
  const seenByFamily = new Map<string, Set<object>>();
  return {
    read<T>(role: string, value: T, books: readonly object[], kind?: "seeds" | "frontiers" | "installments"): T {
      if (!enabled) return value;
      const row = work.get(role) ?? { reads: 0, returnedBytes: 0, immutableBytesRead: 0, uniqueBooks: 0,
        uniqueBookBytes: 0, seeds: 0, frontiers: 0, installments: 0 };
      const seen = seenByFamily.get(role) ?? new Set<object>();
      row.reads++;
      if (kind !== undefined) row[kind]++;
      row.returnedBytes += value === undefined ? 0 : bytes(value);
      for (const book of books) {
        const size = measuredBooks.get(book) ?? bytes(book);
        measuredBooks.set(book, size);
        row.immutableBytesRead += size;
        if (seen.has(book)) continue;
        seen.add(book);
        row.uniqueBooks++;
        row.uniqueBookBytes += size;
      }
      work.set(role, row);
      seenByFamily.set(role, seen);
      return value;
    },
    snapshot: () => Object.fromEntries([...work].map(([role, row]) => [role, { ...row }])),
    reset: () => { work.clear(); seenByFamily.clear(); },
  };
}

export function installBank(key: string, runIdentity: string, counter: ReturnType<typeof meter>) {
  const publisherId = `cedar-bank:${key}`;
  const common = { revisionId: "1", publishedAt: at("2025-12-05"), knownAt: at("2025-12-05"),
    effectiveFrom: at(start), effectiveUntil: at("2029-01-01"), status: "active" as const };
  const routes = new Map<string, { personId: string; accountId: string; direction: "debit" | "credit" | "both"; originals: HouseholdBankOriginal[] }>();
  const fault: { sourceId?: string; mode?: "withdrawn" | "wrong_owner" | "wrong_direction" } = {};
  registerHouseholdBankOriginalProvider({ publisherId, readOriginals: query => {
    const entry = routes.get(query.sourceId);
    const c = query.context;
    if (!entry || c.runId !== runIdentity || c.householdId !== family.household ||
        c.personId !== entry.personId || c.bankAccountId !== entry.accountId || entry.direction !== "both" && c.direction !== entry.direction ||
        c.dataCutoff < common.knownAt || (fault.sourceId === query.sourceId && fault.mode === "withdrawn"))
      return counter.read("householdBank", undefined, []);
    const eligible = entry.originals.filter(row => row.kind !== "permission" || row.direction === c.direction);
    const originals = fault.sourceId !== query.sourceId ? eligible : eligible.map(row => {
      if (row.kind === "account" && fault.mode === "wrong_owner")
        return { ...row, owner: { kind: "person" as const, id: family.worker } };
      if (row.kind === "permission" && fault.mode === "wrong_direction")
        return { ...row, direction: row.direction === "credit" ? "debit" as const : "credit" as const };
      return row;
    });
    return counter.read("householdBank", { version: "household-bank-original-inventory/v1", query, publisherId,
      checkedAt: c.asOf, completeThrough: c.dataCutoff, completeness: "complete", originals }, originals);
  } });
  return {
    fault,
    route(sourceId: string, personId: string, accountId: string, direction: "debit" | "credit" | "both") {
      const owner = accountId === family.personal
        ? { kind: "person" as const, id: family.retiree } : { kind: "household" as const, id: family.household };
      routes.set(sourceId, { personId, accountId, direction, originals: [
        { ...common, sourceId: `title:${accountId}`, kind: "account", bankAccountId: accountId, accountKind: "checking", owner },
        { ...common, sourceId: "cedar-household", kind: "household", householdId: family.household },
        { ...common, sourceId: `roster:${personId}`, kind: "membership", householdId: family.household, personId },
        ...(direction === "both" ? ["debit", "credit"] as const : [direction]).map(dir => ({
          ...common, sourceId: `${sourceId}:${dir}`, kind: "permission" as const,
          householdId: family.household, personId, bankAccountId: accountId, direction: dir,
        })),
      ] });
      return { publisherId, sourceId };
    },
  };
}
