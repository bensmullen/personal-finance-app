import { addPersonalObject, createEmptyPersonalDraft } from "../../../../src/application/personalMvp.js";
import { createHouseholdForecastRequest } from "../../../../src/application/householdProjection.js";
import { calculationFingerprint } from "../../../../src/application/interactiveForecast.js";
import { registerHouseholdBankOriginalProvider } from "../../../../src/simulation/d2/integration/householdBank/index.js";
import { registerHouseholdPensionOriginals } from "../../../../src/simulation/d2/retirement/benefits/pensionOriginalBinding/household.js";
import { pensionPublisherFrontierVersion } from "../../../../src/simulation/d2/retirement/benefits/pensionOriginalBinding/index.js";
import { captureSourceData } from "../../../../src/simulation/r3/compiledHousehold.js";
import { instant } from "../../../../src/time/index.js";
import { runId } from "../../../../src/simulation/run.js";
import { money, Ratio } from "../../../../src/values/index.js";
import { book, ports, requestFor } from "../../retirement/benefits/pensionOriginalBinding/fixtures.js";
import { nativeMonthBook } from "../medicareRoutes/nativeMonthScenario.js";
import { bank, household, person, uuid } from "../medicareBank/scenario.js";
import { indexedPensionFixture } from "./pensionFrontierFixture.js";

const participant = person(), survivor = person(1), account = bank(), ssaAccount = bank(4), scenario = uuid(6);
const runIdentityFor = (months: number) => `45300000-0000-4000-8000-${String(months + 10).padStart(12, "0")}`;
const ssaBook = nativeMonthBook({ commonRunId: runId(runIdentityFor(1)), sourceObservation: {
  asOf: instant("2026-02-01T00:00:00.000Z"), dataCutoff: instant("2026-02-01T00:00:00.000Z") } });
const ssaMonth = ssaBook.author("2026-01", [{ ssaParts: ["part_b", "part_d"], taxWithholding: "100" }]);

function canonicalize<T>(value: T, suffix: string): T {
  if (typeof value === "string") {
    const ids: Readonly<Record<string, string>> = { household, [`participant${suffix}`]: participant, [`survivor${suffix}`]: survivor,
      [`account:participant${suffix}`]: account, [`account:survivor${suffix}`]: account };
    if (value.startsWith('["d2-quoted-benefit/v1",')) return JSON.stringify((JSON.parse(value) as string[]).map(item => ids[item] ?? item)) as T;
    return (ids[value] ?? value) as T;
  }
  if (Array.isArray(value)) return value.map(item => canonicalize(item, suffix)) as T;
  if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype)
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, canonicalize(item, suffix)])) as T;
  return value;
}
const originals = new Map<number, ReturnType<typeof book>>();
function pensionOriginal(months: number) {
  const cached = originals.get(months);
  if (cached !== undefined) return cached;
  const sourceBook = book(months, months > 1, `-${months}`);
  // The independent plan inventory records the death after it occurred.
  // Its original quote/election retain their earlier effective dates.
  const withObservedDeath = months === 1 ? sourceBook : { ...sourceBook, plan: { ...sourceBook.plan,
    publishedAt: sourceBook.plan.eventPeriod.endExclusive, knownAt: sourceBook.plan.eventPeriod.endExclusive } };
  const original = canonicalize(withObservedDeath, `-${months}`);
  const withCredit = months !== 1 ? original : { ...original, bank: { ...original.bank, payload: { ...original.bank.payload,
    confirmations: original.bank.payload.confirmations.map(row => ({ ...row, net: money("1184.56"),
      withholding: [{ jurisdiction: "US:FEDERAL", taxYear: "2026", payeeId: "synthetic-tax-authority", amount: money("50") }] })) } } };
  const award = original.plan.payload.award;
  // A separate synthetic cohort with a paid first occurrence and an explicitly
  // elected zero survivor share. The BANK independently reports zero thereafter.
  const electedForm = "synthetic joint zero percent";
  const sparse = months !== 3 ? withCredit : { ...original, plan: { ...original.plan, payload: { ...original.plan.payload,
    award: { ...award, election: { ...award.election!, form: electedForm,
      continuation: { ...award.election!.continuation!, factor: Ratio.parse("0") } } } } },
    bank: { ...original.bank, payload: { ...original.bank.payload, confirmations: original.bank.payload.confirmations.map((row, index) =>
      ({ ...row, electedForm, ...(index === 0 ? {} : { gross: money("0"), net: money("0") }) })) } },
    legal: { ...original.legal, payload: { ...original.legal.payload,
      instructions: original.legal.payload.instructions.map(row => ({ ...row, electedForm })) } } };
  const captured = captureSourceData(sparse);
  originals.set(months, captured);
  return captured;
}
export const pensionOriginalBookBytes = (months: number) => Buffer.byteLength(JSON.stringify(pensionOriginal(months)));
export function installPensionPublishers(options: { readonly months?: readonly number[]; readonly measurePayloadBytes?: boolean; readonly proportional?: boolean } = {}) {
  const controls = { revoked: false };
  // A cold one-run witness needs only its independently authored source book.
  // The parent keeps all four books for the separate growth checks.
  const horizons = options.months ?? [1, 2, 12, 24];
  const books = horizons.map(pensionOriginal);
  const source = ports(books, inventory => controls.revoked && inventory.query.role === "bank"
    ? { ...inventory, completeness: "unknown" } : inventory, options.measurePayloadBytes);
  const indexed = options.proportional ? indexedPensionFixture(books.map((book, index) => ({ book,
    runId: runIdentityFor(horizons[index]!), scenarioId: scenario })), options.measurePayloadBytes ?? true) : undefined;
  registerHouseholdPensionOriginals(source.providers, indexed?.ports);
  ssaBook.install();
  registerHouseholdBankOriginalProvider({ publisherId: "a1-test-household-bank", readOriginals: query => {
    const c = query.context;
    if (query.sourceId !== "pension-credit" || c.householdId !== household || c.bankAccountId !== account || c.direction !== "credit" || ![participant, survivor].includes(c.personId)) return undefined;
    const base = { revisionId: "1", publishedAt: instant("2025-12-01T00:00:00.000Z"), knownAt: instant("2025-12-01T00:00:00.000Z"),
      effectiveFrom: instant("2026-01-01T00:00:00.000Z"), effectiveUntil: instant("2030-01-01T00:00:00.000Z"), status: "active" as const };
    return { version: "household-bank-original-inventory/v1", publisherId: "a1-test-household-bank", query, checkedAt: c.asOf, completeThrough: c.dataCutoff, completeness: "complete",
      originals: [{ ...base, sourceId: "bank-account", kind: "account", bankAccountId: account, owner: { kind: "household", id: household }, accountKind: "checking" },
        { ...base, sourceId: "bank-household", kind: "household", householdId: household },
        { ...base, sourceId: `member:${c.personId}`, kind: "membership", householdId: household, personId: c.personId },
        { ...base, sourceId: `credit:${c.personId}`, kind: "permission", householdId: household, personId: c.personId, bankAccountId: account, direction: "credit" }] };
  } });
  const readCounts = () => ({ pension: [...source.calls.values()].reduce((sum, count) => sum + count, 0),
    nativeSsa: ssaMonth.meter.ssa.reads, nativeMedicare: ssaMonth.meter.medicare.reads, nativeBank: ssaMonth.meter.bank.reads,
    ssaAward: ssaMonth.publishers.meter.a1.reads });
  return { ...source, controls, readCounts, indexed };
}
export function pensionForecastRequest(months = 2, includeSsa = false, proportional = false) {
  const runIdentity = runIdentityFor(months);
  const original = pensionOriginal(months);
  const end = original.plan.eventPeriod.endExclusive;
  let model = createEmptyPersonalDraft(uuid(999));
  model = addPersonalObject(model, "Household", household, { name: "Synthetic household", members: [participant, survivor], household_type: "couple", filing_status: "married_joint", formation_date: "2020-01-01", primary_jurisdiction: "US-NY" });
  model = addPersonalObject(model, "Person", participant, { household_id: household, first_name: "Participant", last_name: "Example", date_of_birth: "1950-01-02", residence_jurisdiction: "US-NY" });
  model = addPersonalObject(model, "Person", survivor, { household_id: household, first_name: "Survivor", last_name: "Example", date_of_birth: "1960-01-01", residence_jurisdiction: "US-NY" });
  model = addPersonalObject(model, "Account", account, { name: "Pension checking", account_type: "checking", owner_id: household, opening_date: "2026-01-01", opening_balance: "5000.00" });
  if (includeSsa) model = addPersonalObject(model, "Account", ssaAccount, { name: "SSA checking", account_type: "checking", owner_id: household, opening_date: "2026-01-01", opening_balance: "0.00" });
  model = addPersonalObject(model, "Scenario", scenario, { name: "Original payments", start_date: "2026-01-01", end_date: "2036-01-01", timestep: "monthly", enabled: true,
    stochastic: false, assumption_ids: [], event_ids: [] });
  const request = createHouseholdForecastRequest({ baseCurrency: "USD", asOf: end, dataCutoff: end,
    simulationStart: "2026-01-01", simulationEnd: end, sameInstantCashFlowOrder: "income_before_expense",
    cashFlowExecutionAccountId: account, investmentExecutionOwnerId: participant, investmentTransferInstructions: [], investmentPurchaseInstructions: [],
    liabilityExecutionOwnerId: participant, liabilityExecutionProfiles: [], retirementBindings: [], selectedRootScenarioId: scenario,
    benefitSources: { pension: requestFor([original], months).claims.map(claim => ({ claim, bankPublisherId: "a1-test-household-bank", bankSourceId: "pension-credit",
      ...(proportional ? { sourceProtocol: pensionPublisherFrontierVersion } : {}) })),
      ...(includeSsa ? { ssa: ssaMonth.input.ssa.map(({ paymentClaimId, ...address }) => ({ ...address, eventId: `ssa-medicare:${paymentClaimId}`,
        personId: participant, eventAt: instant("2026-01-15T00:00:00.000Z") })) } : {}) } }, runIdentity);
  return { operation: "baseline_forecast" as const, requestId: 1, request, model, fingerprint: calculationFingerprint("baseline_forecast", model, request),
    performanceContext: { runId: runIdentity, dataClassification: "synthetic" as const, executionLocation: "browser_worker" as const, cacheState: "miss" as const, modelCounts: {} } };
}
