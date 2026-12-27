import { createHouseholdForecastRequest } from "../../../../src/application/householdProjection.js";
import { createSyntheticPersonalDraft } from "../../../../src/application/personalMvp.js";
import { domainId } from "../../../../src/identity/index.js";
import { scenarioId, runId, type RunContext } from "../../../../src/simulation/run.js";
import { qualifyRegularIraBankRoute, registerHouseholdBankOriginalProvider,
  type HouseholdBankOriginal, type RegularIraBankDebit } from "../../../../src/simulation/d2/integration/householdBank/index.js";
import { iraConversionDigest, registerIraConversionOriginals, type IraConversionOriginal } from "../../../../src/simulation/d2/integration/retirementLifecycle/iraConversion.js";
import type { ConversionRole, IraConversionSelection } from "../../../../src/simulation/d2/integration/retirementLifecycle/iraConversionSelection.js";
import { civilDate, instant, utcMonthlyPeriods } from "../../../../src/time/index.js";
import { money } from "../../../../src/values/index.js";
import { uuid } from "../retirementCash/scenario.js";

type Book = { readonly [K in ConversionRole]: IraConversionOriginal<K> };
export const conversionBooks = new Map<string, Book>();
type RegularBook = Book & { readonly compensation: IraConversionOriginal<"compensation"> };
type FixtureBook = { readonly [K in ConversionRole | "compensation"]?: IraConversionOriginal<K> };
export const regularIraBooks = new Map<string, RegularBook>();
export const regularIraBankBooks = new Map<string, readonly HouseholdBankOriginal[]>();
export const regularIraBankReads = new Map<string, number>();
export const regularIraBankWithdrawalAtRead = new Map<string, number>();
export const iraOriginalReads = new Map<string, number>();
const bankPublisherId = "synthetic-regular-ira-bank";
registerHouseholdBankOriginalProvider({
  publisherId: bankPublisherId,
  readOriginals: query => {
    const { runId, eventId, asOf, dataCutoff } = query.context;
    const readCount = (regularIraBankReads.get(runId) ?? 0) + 1;
    regularIraBankReads.set(runId, readCount);
    if (readCount >= (regularIraBankWithdrawalAtRead.get(runId) ?? Infinity)) return undefined;
    const originals = regularIraBankBooks.get(runId);
    if (originals === undefined || query.sourceId !== `${eventId}:bank`) return undefined;
    return { version: "household-bank-original-inventory/v1", publisherId: bankPublisherId, query,
      checkedAt: asOf, completeThrough: dataCutoff, completeness: "complete", originals };
  },
});
registerIraConversionOriginals({
  custody: (pin, scope, observation) => read("custody", scope.runId, pin.sourceId, observation),
  instruction: (pin, scope, observation) => read("instruction", scope.runId, pin.sourceId, observation),
  permission: (pin, scope, observation) => read("permission", scope.runId, pin.sourceId, observation),
  history: (pin, scope, observation) => read("history", scope.runId, pin.sourceId, observation),
  compensation: (pin, scope, observation) => read("compensation", scope.runId, pin.sourceId, observation),
});
function read<K extends ConversionRole | "compensation">(role: K, run: string, sourceId: string,
  { asOf, dataCutoff }: { asOf: ReturnType<typeof instant>; dataCutoff: ReturnType<typeof instant> }) {
  iraOriginalReads.set(run, (iraOriginalReads.get(run) ?? 0) + 1);
  const book: FixtureBook | undefined = sourceId.startsWith("synthetic-regular-ira:") ? regularIraBooks.get(run) : conversionBooks.get(run);
  const original = book?.[role];
  return original?.sourceId === sourceId ? { original, checkedAt: asOf, completeThrough: dataCutoff } : undefined;
}
const pin = <K extends ConversionRole | "compensation">(o: IraConversionOriginal<K>) => ({ publisherId: o.publisherId, sourceId: o.sourceId,
  revisionId: o.revisionId, digest: iraConversionDigest(o) });

type ConversionFixtureScope = {
  readonly context: Pick<RunContext, "runId" | "scenarioId" | "asOf" | "dataCutoff" | "simulationStart" | "simulationEnd">;
  readonly householdId: string;
  readonly personId: string;
  readonly bankId: string;
};

export function conversionModel(months = 1, publish = true, scope?: ConversionFixtureScope) {
  const modelBase = createSyntheticPersonalDraft();
  const template = (modelBase.objects.Account as readonly Record<string, unknown>[])[0]!;
  const householdId = scope?.householdId ?? "90000000-0000-4000-8000-000000000002";
  const personId = scope?.personId ?? "90000000-0000-4000-8000-000000000003";
  const bank = scope?.bankId ?? "90000000-0000-4000-8000-000000000004", sourceAccountId = uuid(318), destinationAccountId = uuid(319);
  const root = scope?.context.scenarioId ?? scenarioId("90000000-0000-4000-8000-000000000011");
  const start = instant("2026-01-01T00:00:00.000Z"), cutoff = instant("2026-01-28T00:00:00.000Z");
  const run = scope?.context ?? { runId: runId(uuid(320 + months)), scenarioId: root, asOf: cutoff, dataCutoff: cutoff,
    simulationStart: start, simulationEnd: utcMonthlyPeriods(start, months).at(-1)!.end };
  const event: Omit<IraConversionSelection, "originals"> = { scenarioId: root, householdId, personId, sourceAccountId, destinationAccountId,
    sourceFamily: "traditional_ira", effectiveAt: civilDate("2026-01-15"), operationId: `synthetic-ira-conversion-${months}` };
  const original = <K extends ConversionRole>(role: K, payload: IraConversionOriginal<K>["payload"]): IraConversionOriginal<K> => ({
    role, publisherId: `synthetic-${role}`, sourceId: `${event.operationId}:${role}`, revisionId: "v1", scope: { ...event, ...run },
    publishedAt: instant("2026-01-15T00:00:00.000Z"), knownAt: instant("2026-01-15T00:00:00.000Z"), status: "active", payload,
  });
  const book: Book = {
    custody: original("custody", { sourceOwnerId: personId, destinationOwnerId: personId, sourceFamily: "traditional_ira",
      destinationFamily: "roth_ira", sourceCashBefore: money("800.20"), destinationCashBefore: money("100.13"), cash: "settled_unencumbered" }),
    instruction: original("instruction", { authorizationId: "synthetic-conversion-order", claimId: "synthetic-custody-claim",
      gross: money("426.37"), withholding: money("0"), route: "direct_trustee", signedBy: "synthetic-instruction" }),
    permission: original("permission", { permission: "permitted", ruleId: "synthetic-direct-custody-rule", route: "direct_trustee" }),
    history: original("history", { coverage: "complete_person_year_conversion_usage", rows: [] }),
  };
  if (publish) conversionBooks.set(run.runId, book);
  const selection: IraConversionSelection = { ...event, originals: { custody: pin(book.custody), instruction: pin(book.instruction),
    permission: pin(book.permission), history: pin(book.history) } };
  const model = { ...modelBase, objects: { ...modelBase.objects, Account: [
    { ...template, account_id: bank, owner_id: personId, opening_date: "2026-01-01", opening_balance: "50.01" },
    { ...template, account_id: sourceAccountId, owner_id: personId, opening_date: "2026-01-01", opening_balance: "800.20",
      account_type: "traditional_ira", tax_treatment: "tax_deferred" },
    { ...template, account_id: destinationAccountId, owner_id: personId, opening_date: "2026-01-01", opening_balance: "100.13",
      account_type: "roth_ira", tax_treatment: "tax_free" },
  ] as never, Income: [], Expense: [], Investment: [], Liability: [], Asset: [], PrimitiveInstance: [] } };
  const request = createHouseholdForecastRequest({ baseCurrency: "USD", asOf: "2026-01-28", dataCutoff: "2026-01-28",
    simulationStart: "2026-01-01", simulationEnd: run.simulationEnd.slice(0, 10), selectedRootScenarioId: root,
    sameInstantCashFlowOrder: "income_before_expense", cashFlowExecutionAccountId: bank,
    investmentExecutionOwnerId: personId, investmentTransferInstructions: [], investmentPurchaseInstructions: [],
    liabilityExecutionOwnerId: personId, liabilityExecutionProfiles: [], retirementBindings: [], iraConversionSource: selection }, run.runId);
  return { run, book, selection, model, request, bank };
}

export function publishRegularIra(context: Pick<ReturnType<typeof conversionModel>["run"], "runId" | "scenarioId" |
  "asOf" | "dataCutoff" | "simulationStart" | "simulationEnd">,
  { householdId, personId, bank, destinationAccountId, effectiveAt, sourceCashBefore, destinationCashBefore, gross,
    annualMaximum, compensationMaximum, deductible, usage }: {
    householdId: string; personId: string; bank: string; destinationAccountId: string; effectiveAt: string;
    sourceCashBefore: string; destinationCashBefore: string; gross: string;
    annualMaximum: string; compensationMaximum: string; deductible?: string | undefined;
    usage: NonNullable<RegularBook["history"]["payload"]["regularUsage"]>;
  }) {
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = context;
  const run = { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd };
  const operationId = "synthetic-regular-ira:contribution";
  const event = { scenarioId, householdId, personId, sourceAccountId: bank, destinationAccountId,
    sourceFamily: "bank_cash", movement: "nondeductible_regular_contribution", effectiveAt: civilDate(effectiveAt), operationId } as const;
  const eventAt = instant(`${effectiveAt}T00:00:00.000Z`);
  const original = <K extends ConversionRole | "compensation">(role: K, payload: IraConversionOriginal<K>["payload"]): IraConversionOriginal<K> => ({
    role, publisherId: `regular-ira-${role}`, sourceId: `${operationId}:${role}`, revisionId: "1", scope: { ...event, ...run },
    publishedAt: eventAt, knownAt: eventAt, status: "active", payload,
  });
  const regular: RegularBook = {
    custody: original("custody", { sourceOwnerId: personId, destinationOwnerId: personId, sourceFamily: "bank_cash", bankKind: "checking",
      destinationFamily: "traditional_ira", sourceCashBefore: money(sourceCashBefore), destinationCashBefore: money(destinationCashBefore), cash: "settled_unencumbered" }),
    instruction: original("instruction", { authorizationId: "regular-order", claimId: "regular-deposit", gross: money(gross), withholding: money("0"),
      route: "own_bank_to_traditional_ira", signedBy: "regular-ira-instruction" }),
    permission: original("permission", { permission: "permitted", ruleId: "synthetic-ira-annual-rule", route: "own_bank_to_traditional_ira",
      regularCapacity: deductible === undefined ? { treatment: "nondeductible", maximum: money(annualMaximum) } :
        { treatment: "partially_deductible", maximum: money(annualMaximum), deductibleAmount: money(deductible) } }),
    history: original("history", { coverage: "complete_person_year_regular_ira_usage", rows: [], regularUsage: usage }),
    compensation: original("compensation", { coverage: "complete_person_year_eligible_compensation", maximum: money(compensationMaximum),
      used: usage.reduce((sum, row) => sum.plus(row.amount), money("0")),
      ruleSnapshotId: "synthetic-ira-eligible-compensation-rule" }),
  };
  const bankSourceId = `${operationId}:bank`;
  const bankContext = { runId: run.runId, asOf: run.asOf, dataCutoff: run.dataCutoff, eventId: operationId, eventAt,
    householdId: domainId("household", householdId), personId: domainId("person", personId),
    bankAccountId: domainId("account", bank), direction: "debit" } as const;
  const debit: RegularIraBankDebit = {
    purpose: "regular_ira_contribution", runId: run.runId, scenarioId, eventId: operationId, eventAt,
    destinationAccountId, authorizationId: "regular-order", claimId: "regular-deposit",
    gross: { amount: gross, currency: "USD" },
  };
  const published = { revisionId: "1", effectiveFrom: run.simulationStart, effectiveUntil: run.simulationEnd,
    publishedAt: eventAt, knownAt: eventAt, status: "active" } as const;
  regularIraBankBooks.set(run.runId, [
    { ...published, kind: "account", sourceId: "ira-checking", bankAccountId: bank, owner: { kind: "person", id: personId }, accountKind: "checking" },
    { ...published, kind: "household", sourceId: "ira-household", householdId },
    { ...published, kind: "membership", sourceId: "ira-membership", householdId, personId },
    { ...published, kind: "permission", sourceId: "ira-bank-permission", householdId, personId, bankAccountId: bank,
      direction: "debit", regularIraDebit: debit },
  ]);
  const bankFunding = qualifyRegularIraBankRoute(bankPublisherId, bankSourceId, bankContext, debit);
  const contribution = { ...event, originals: { custody: pin(regular.custody), instruction: pin(regular.instruction), permission: pin(regular.permission),
    history: pin(regular.history) }, compensationOriginal: pin(regular.compensation), bankFunding };
  regularIraBooks.set(run.runId, regular);
  return { contribution, bankContext };
}

export function backdoorModel(months = 1, deductible?: string, scope?: ConversionFixtureScope) {
  const base = conversionModel(months, false, scope);
  const { run, selection } = base;
  const { contribution, bankContext } = publishRegularIra(run, {
    householdId: selection.householdId, personId: selection.personId, bank: base.bank,
    destinationAccountId: selection.sourceAccountId, effectiveAt: "2026-01-10", sourceCashBefore: "50.01",
    destinationCashBefore: "800.20", gross: "23.18", annualMaximum: "100.04", compensationMaximum: "70.02", deductible, usage: [],
  });
  const { book } = base;
  const custody: Book["custody"] = { ...book.custody, payload: { ...book.custody.payload, sourceCashBefore: money("823.38") } };
  conversionBooks.set(run.runId, { ...book, custody });
  const conversion = { ...selection, originals: { ...selection.originals, custody: pin(custody) } };
  const request = { ...base.request, compiler: { ...base.request.compiler, iraConversionSource: conversion, iraContributionSource: contribution } };
  return { ...base, request, selection: conversion, contribution, bankContext };
}
