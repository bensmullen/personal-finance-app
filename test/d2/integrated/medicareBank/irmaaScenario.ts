import { accountingTransactionId, createAccountingLeg, createAccountingTransaction, type AccountingLegDraft } from "../../../../src/accounting/index.js";
import { domainId, generatedOccurrenceKey } from "../../../../src/identity/index.js";
import { calculationTraceId, calculationTraceRef, freezeTraceRefs } from "../../../../src/lineage/index.js";
import { sha256 } from "../../../../src/rules/tax/t1b/contentIdentity.js";
import { createAuthoritativeState, type HouseholdBankEventContext } from "../../../../src/state/index.js";
import { civilDate, instant, utcMonthlyPeriods, type Instant } from "../../../../src/time/index.js";
import { money, USD } from "../../../../src/values/index.js";
import { compileHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { canonicalSerialize, type RunContext } from "../../../../src/simulation/run.js";
import { composeMedicareObligations, type MedicareCoordinationRequest } from "../../../../src/simulation/d2/health/medicare/coordination/index.js";
import { irmaaOriginalDigest, proposeOriginalIrmaa, type IrmaaOriginals, type Original, type OriginalInventory,
  type OriginalQuery, type OriginalDetermination, type OriginalLifeEvent } from "../../../../src/simulation/d2/health/medicare/originalBinding/index.js";
import type { PremiumSource } from "../../../../src/simulation/d2/health/premiums/index.js";
import { registerHouseholdBankOriginalProvider } from "../../../../src/simulation/d2/integration/householdBank/index.js";
import { medicareBankIrmaaExpenseDigest, registerMedicareBankIrmaaExpensePublisher, registerMedicareBankIrmaaOriginals,
  type ConfirmedMedicareBankPremium, type MedicareBankInput, type MedicareBankIrmaaPin } from "../../../../src/simulation/d2/integration/medicareBank/index.js";
import type { MedicareBankIrmaaExpenseOriginal } from "../../../../src/simulation/d2/integration/medicareBank/originalSources.js";
import { bank, confirmations, fixture, household, parts, payable, person, request, source } from "./scenario.js";

const legalId = "synthetic-independent-irmaa";
const expenseId = "synthetic-independent-irmaa-expense";
const bankAddress = { publisherId: "synthetic-independent-irmaa-bank", sourceId: "synthetic-account-directory" };
const published = instant("2025-12-08T00:00:00.000Z");
export const birthDate = civilDate("1950-01-02");
export const baseCutoff = instant("2026-01-01T00:00:00.000Z");
const key = (q: OriginalQuery) => JSON.stringify([q.householdId, q.personId, q.coverageId, q.part, q.period.start]);
export type LegalInventory = keyof IrmaaOriginals;
const kinds = ["rules", "enrollments", "returns", "determinations", "lifeEvents"] as const;
type SourceFacts = { [K in LegalInventory]: NonNullable<ReturnType<IrmaaOriginals[K]>>["originals"] };
const legal = new Map<string, SourceFacts>();
const expenses = new Map<string, (c: HouseholdBankEventContext) => MedicareBankIrmaaExpenseOriginal>();
const bankFacts = new Map<string, MedicareCoordinationRequest["banks"][number]>();
const counters = () => Object.fromEntries(kinds.map(k => [k, { reads: 0, bytes: 0 }])) as Record<LegalInventory, { reads: number; bytes: number }>;
export const control: { expenseReads: number; inventories: ReturnType<typeof counters>;
  legal?: (kind: LegalInventory, query: OriginalQuery, docs: readonly Original<unknown>[]) => readonly Original<unknown>[] | undefined;
  expense?: (v: MedicareBankIrmaaExpenseOriginal) => MedicareBankIrmaaExpenseOriginal | undefined;
} = { expenseReads: 0, inventories: counters() };
export function resetIrmaaReadCounts(): void {
  control.expenseReads = 0;
  control.inventories = counters();
}
export function resetIrmaaPublishers(): void {
  legal.clear();
  expenses.clear();
  bankFacts.clear();
  resetIrmaaReadCounts();
  delete control.legal;
  delete control.expense;
}

function inventory<K extends LegalInventory>(kind: K, query: OriginalQuery):
  { query: OriginalQuery; complete: true; originals: SourceFacts[K] } | undefined {
  const counter = control.inventories[kind];
  counter.reads++;
  const originals = legal.get(key(query))?.[kind];
  if (originals === undefined) return undefined;
  const visible = control.legal ? control.legal(kind, query, originals) : originals;
  if (!visible) return undefined;
  const result = { query, complete: true as const, originals: visible as SourceFacts[K] };
  counter.bytes += Buffer.byteLength(canonicalSerialize(result));
  return result;
}
const originals: IrmaaOriginals = {
  rules: q => inventory("rules", q),
  enrollments: q => inventory("enrollments", q),
  returns: (q, year) => {
    const result = inventory("returns", q);
    return result && { ...result, originals: result.originals.filter(doc => doc.value.income.taxYear === year) };
  },
  determinations: q => inventory("determinations", q),
  lifeEvents: (q, claim) => {
    const result = inventory("lifeEvents", q);
    return result && { ...result, originals: result.originals.filter(doc => doc.claimId === claim) };
  },
};

export function installIrmaaPublishers(options: { expense?: boolean; legal?: boolean } = {}): void {
  if (options.legal !== false) registerMedicareBankIrmaaOriginals(legalId, originals);
  registerHouseholdBankOriginalProvider({ publisherId: bankAddress.publisherId, readOriginals: query => {
    if (query.sourceId !== bankAddress.sourceId) return undefined;
    const c = query.context, common = { revisionId: "v1", publishedAt: published, knownAt: published,
      effectiveFrom: published, effectiveUntil: instant("2030-01-01T00:00:00.000Z"), status: "active" as const };
    const fact = bankFacts.get(JSON.stringify([c.bankAccountId, c.eventAt.slice(0, 7)]));
    if (!fact || fact.householdId !== c.householdId || !fact.ownerIds.includes(c.personId) || c.direction !== "debit")
      return undefined;
    return { version: "household-bank-original-inventory/v1", publisherId: bankAddress.publisherId,
      query, checkedAt: c.asOf, completeThrough: c.dataCutoff, completeness: "complete", originals: [
        { ...common, kind: "account", sourceId: "account", bankAccountId: c.bankAccountId,
          owner: { kind: "household", id: c.householdId }, accountKind: "checking" },
        { ...common, kind: "household", sourceId: "household", householdId: c.householdId },
        { ...common, kind: "membership", sourceId: "member", householdId: c.householdId, personId: c.personId },
        { ...common, kind: "permission", sourceId: "permission", personId: c.personId,
          householdId: c.householdId, bankAccountId: c.bankAccountId, direction: c.direction },
      ] };
  } });
  if (options.expense !== false) registerMedicareBankIrmaaExpensePublisher({ publisherId: expenseId, readOriginal: (ref, context) => {
    control.expenseReads++;
    const original = expenses.get(ref.sourceId)?.(context);
    if (!original) return undefined;
    return control.expense ? control.expense(original) : original;
  } });
}

const original = <T>(issuer: Original<T>["issuer"], s: PremiumSource, claimId: string, value: T): Original<T> =>
  ({ issuer, sourceId: s.ruleSnapshotId, version: s.version, claimId, publishedAt: published, knownAt: published,
    publication: s.sourcePublication, supersedes: [], value });

export const syntheticIrmaaRequest = (month = "2026-06", n = 0) =>
  request(month, ["part_b", "part_d"], n, { b: "23.47", d: "12.36" }, { part_b: "80.11", part_d: "120.07" });

export function withGrant(r: MedicareCoordinationRequest): MedicareCoordinationRequest {
  const h = r.irmaa.histories[0]!;
  const year = r.irmaa.taxYear;
  const { taxReturnRef: _taxReturnRef, ...income } = h;
  return { ...r, irmaa: { ...r.irmaa, histories: [], overrides: [{ ...income, ...r.irmaa.period,
    authority: "SSA", qualification: "verified_legal_determination", premiumTaxYear: year,
    determinationId: "synthetic-granted-determination", lifeEventRef: "synthetic-life-event",
    applicableRuleSnapshotId: r.irmaa.rules[0]!.source.ruleSnapshotId, incomeReference: "synthetic-revised-income",
    source: source("irmaa_override", year) }] } };
}

export function publishIrmaa(r: MedicareCoordinationRequest, context: RunContext, kernel: MedicareBankInput["kernel"]): MedicareBankInput {
  const rows = composeMedicareObligations(r).obligations;
  for (const row of rows) {
    const fact = r.banks.find(b => row.intendedRoute.kind === "aftertax_bank" && b.accountId === row.intendedRoute.sourceAccountId &&
      b.start <= row.period.start && row.period.endExclusive <= b.endExclusive);
    if (fact) bankFacts.set(JSON.stringify([fact.accountId, row.period.start.slice(0, 7)]), fact);
  }
  const irmaaPins = rows.flatMap(row => {
    const c = row.irmaa;
    if (!c) return [];
    const enrollment = r.irmaa.enrollments.find(e => e.coverageId === row.coverageId)!;
    const rule = r.irmaa.rules.find(rule => rule.source.ruleSnapshotId === c.ruleSnapshotId)!;
    const income = r.irmaa.histories.find(h => h.personId === row.personId && h.taxYear === rule.lookbackTaxYear);
    const override = r.irmaa.overrides.find(o => o.personId === row.personId && o.determinationId === c.determinationRef);
    const q: OriginalQuery = { householdId: row.householdId, personId: row.personId, coverageId: row.coverageId,
      birthDate, part: c.part, period: row.period, premiumTaxYear: c.taxYear, eventAt: instant(`${row.effectiveAt}T00:00:00.000Z`),
      knownAt: context.dataCutoff };
    legal.set(key(q), {
      rules: [original("CMS", rule.source, "cms:legislated-irmaa", { rule, permittedLifeEvents: ["retirement"] })],
      enrollments: [original("CMS", enrollment.source, `cms:coverage:${row.coverageId}`,
        { enrollment, birthDate, eligible: true, eligibility: row.period })],
      returns: income ? [original("IRS", income.source, `irs:filed:${income.taxReturnRef}`,
        { income, filedAt: published, status: "filed" })] : [],
      determinations: override ? [original<OriginalDetermination>(override.authority, override.source, "ssa:legal-grant",
        { override: { ...override, qualification: "unqualified" }, granted: true,
          legalBasis: "synthetic-qualifying-retirement", lifeEventClaimId: override.lifeEventRef! })] : [],
      lifeEvents: override ? [original<OriginalLifeEvent>(override.authority, override.source, override.lifeEventRef!,
        { householdId: row.householdId, personId: row.personId, kind: "retirement", occurredAt: published,
          legalEvidence: "synthetic-retirement-document" })] : [],
    });
    const proposal = proposeOriginalIrmaa({ events: [q], originals, deaths: [] });
    if (!proposal.candidates[0]) throw new Error(JSON.stringify(proposal.diagnostics));
    return [{ publisherId: legalId, query: q, candidateDigest: irmaaOriginalDigest(proposal.candidates[0]) }];
  });
  const confirmed = confirmations(r, member => r.premiums.memberIds.indexOf(domainId("person", member))).map((b): ConfirmedMedicareBankPremium => {
    const pin = irmaaPins.find(({ query: q }) => q.personId === b.obligation.personId && q.part === b.obligation.part &&
      q.period.start === b.obligation.period.start);
    if (!pin) return b;
    const address = { version: "household-economic-original/v1" as const, family: "medicare" as const,
      publisherId: expenseId, sourceId: `cms:expense:${b.expenseId}`, revisionId: "v1" };
    const peerPins = irmaaPins.filter(({ query: q }) => q.personId === pin.query.personId &&
      q.period.start === pin.query.period.start && q.part !== pin.query.part);
    const ref = { ...address, digest: medicareBankIrmaaExpenseDigest(address, pin, b, peerPins) };
    const source = { version: "household-expense-source/v1" as const, bank: bankAddress,
      beneficiary: domainId("person", pin.query.personId), original: ref };
    const confirmation = { ...b, householdExpenseSource: source };
    expenses.set(address.sourceId, observed => ({ pin, peerPins, confirmation: b,
      original: expenseJournal(confirmation, pin, context.scenarioId, observed) }));
    return confirmation;
  });
  return { version: "medicare-bank/v2", irmaaPins, request: r, confirmed, kernel, representations: [],
    asOf: civilDate(context.asOf.slice(0, 10)) };
}

const sortFacts = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(sortFacts).sort((a, b) => canonicalSerialize(a).localeCompare(canonicalSerialize(b)));
  if (v && Object.getPrototypeOf(v) === Object.prototype)
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sortFacts(x)]));
  return v;
};

function expenseJournal(b: ConfirmedMedicareBankPremium, pin: MedicareBankIrmaaPin, scenarioId: RunContext["scenarioId"],
  observed: HouseholdBankEventContext): MedicareBankIrmaaExpenseOriginal["original"] {
  const o = b.obligation, eventAt = pin.query.eventAt, claimId = `obligation:recognition:expense:${b.expenseId}:${eventAt}`;
  const date = instant(`${pin.query.period.start}T00:00:00.000Z`);
  const trace = `d2:medicare-bank-binding:sha256:${sha256(canonicalSerialize(sortFacts(b)))}`;
  const traces = [`vs2:expense:${b.expenseId}:base`, `vs2:expense:${b.expenseId}:inflation-assumption`,
    `vs2:expense:${b.expenseId}:inflation-index:0`,
    ...[...new Set([`d2:medicare-bank-key:${o.claimId}`, trace, ...o.traceRefs, o.claimId,
      b.bank.evidence.ruleSnapshotId, b.payable.evidence.ruleSnapshotId])].sort(),
    `vs2:expense:${b.expenseId}:inflation-linked`, `vs2:expense:${b.expenseId}:recurrence`];
  const traceRefs = freezeTraceRefs(traces.map(s => calculationTraceRef(calculationTraceId(s))))!;
  const tx = (id: string, type: string, legs: AccountingLegDraft[]) => createAccountingTransaction({ id: accountingTransactionId(id), date: eventAt,
    traceRefs, type, legs: legs.map(l => createAccountingLeg({ ...l, traceRefs })) });
  const occurrenceId = generatedOccurrenceKey({ scenarioId, primitiveInstanceId: b.primitiveIds.recurrence,
    scheduledAt: eventAt, semanticEffectType: "expense-recognition", economicTargetId: b.expenseId });
  const amount = o.memberObligation, payer = domainId("person", o.payerId), liability = b.payable.liabilityId;
  return { version: "household-expense-original/v1", context: { ...observed, eventAt, eventId: `settlement:${claimId}`,
    bankAccountId: b.bank.accountId, householdId: domainId("household", o.householdId), personId: payer, direction: "debit" },
    checkedAt: observed.asOf, completeThrough: observed.dataCutoff, completeness: "complete",
    expenseId: b.expenseId, occurrenceId, claimId, period: utcMonthlyPeriods(date, 1)[0]!,
    witness: { original: b.householdExpenseSource!.original, source: { kind: "organization", id: "synthetic-CMS" },
      payer: { kind: "person", id: payer }, beneficiary: domainId("person", o.personId) },
    recognition: tx(`tx:recognition:recognition:expense:${b.expenseId}:${eventAt}`, "expense_recognition", [
      { type: "expense", posting: "debit", amount }, { type: "liability", posting: "credit", entityId: liability, amount }]),
    settlement: tx(`tx:settlement:${claimId}`, "expense_settlement", [
      { type: "liability", posting: "debit", entityId: liability, amount },
      { type: "cash", posting: "credit", accountId: b.bank.accountId, amount, cashFlowClass: "operating" }]) };
}

export function nativeIrmaaFixture(months = 1, cash = "10000", members = 1, start = "2026-06", cutoff: Instant = baseCutoff) {
  const { context: base } = fixture(months, cash, members, start);
  const context = { ...base, asOf: cutoff, dataCutoff: cutoff };
  const state = createAuthoritativeState({ accounts: Object.fromEntries(Array.from({ length: members }, (_, i) =>
    [bank(i), { id: bank(i), ownerId: household, kind: "checking" as const, cash: money(cash) }])),
    liabilities: Object.fromEntries(Array.from({ length: members }, (_, i) => parts.map(p =>
      [payable(p, i), { id: payable(p, i), balance: money("0") }])).flat()) });
  const kernel = compileHouseholdKernel({ reconciledOpeningState: state, reconciledPrimitiveState: {}, executionMonths: months,
    scenarioIdentity: context.scenarioId, scenarioBindings: {}, cashFlowInput: { householdId: household,
      ownerId: person(), baseCurrency: USD, cashAccountId: bank(), expensePayableLiabilityId: payable("part_b"),
      incomes: [], expenses: [], events: [] } }, context.simulationStart);
  return { context, kernel, state };
}
