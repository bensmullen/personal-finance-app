import { accountingTransactionId, createAccountingLeg, createAccountingTransaction,
  type AccountingLegDraft } from "../../../../src/accounting/index.js";
import { domainId, generatedOccurrenceKey } from "../../../../src/identity/index.js";
import { sha256 } from "../../../../src/rules/tax/t1b/contentIdentity.js";
import type { SsaDeductionSource } from "../../../../src/semantics/settlement.js";
import type { HouseholdBankEventContext } from "../../../../src/state/index.js";
import { canonicalSerialize, runId, scenarioId } from "../../../../src/simulation/run.js";
import { composeMedicareObligations, type MedicareCoordinationRequest } from "../../../../src/simulation/d2/health/medicare/coordination/index.js";
import { irmaaOriginalDigest, proposeOriginalIrmaa, type IrmaaOriginals, type OriginalQuery } from "../../../../src/simulation/d2/health/medicare/originalBinding/index.js";
import type { PremiumSource } from "../../../../src/simulation/d2/health/premiums/index.js";
import { registerHouseholdBankOriginalProvider, type HouseholdBankOriginalProvider } from "../../../../src/simulation/d2/integration/householdBank/index.js";
import type { HouseholdExpenseOriginal, HouseholdExpenseSourceRef } from "../../../../src/simulation/d2/integration/householdBank/expenses.js";
import * as expensePort from "../../../../src/simulation/d2/integration/householdBank/expenses.js";
import { irmaaPinKey, medicareBankIrmaaExpenseDigest, medicareBankNonIrmaaExpenseDigest, registerMedicareBankIrmaaExpensePublisher,
  registerMedicareBankNonIrmaaExpensePublisher, type MedicareBankIrmaaExpenseOriginal, type MedicareBankNonIrmaaExpenseOriginal,
  type MedicareBankPremiumFacts } from "../../../../src/simulation/d2/integration/medicareBank/originalSources.js";
import { medicareRouteRunScopeContent, medicareRouteRunScopeFreshnessVersion, medicareRouteRunScopeVersion,
  type MedicareRouteRunScopeFreshness, type MedicareRouteNativeMonthInput, type MedicareRouteOriginalDocument,
  type MedicareRouteRunScopeInventory, type MedicareRouteRunScopeOriginal,
  type MedicareRouteRunScopeQuery, type MedicareRouteQuery } from "../../../../src/simulation/d2/integration/medicareRoutes/index.js";
import { registerNativeSsaMedicareOriginalProviders, type MedicareInstallmentOriginal,
  type SsaInstallmentOriginal } from "../../../../src/simulation/d2/integration/ssaMedicare/nativeHouseholdOriginalBridge/index.js";
import { registerSsaMedicareOriginalSources } from "../../../../src/simulation/d2/integration/ssaMedicare/originalSources.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { calculationTraceId, calculationTraceRef, freezeTraceRefs } from "../../../../src/lineage/index.js";
import { money } from "../../../../src/values/index.js";
import { bank, household, payable, person, source, uuid } from "../medicareBank/scenario.js";
import { cutoff, publicationByteMeter, published, publishers } from "./scenario.js";

// The isolated portable-evidence process uses the same original inventory,
// without loading a test runner or wrapping production source registration.
const vi = process.env.PFM_MIXED_MEDICARE_PAYLOAD === undefined ? (await import("vitest")).vi : undefined;

type NativeProviders = Parameters<typeof registerNativeSsaMedicareOriginalProviders>[0];
type Inventory<K extends keyof NativeProviders> = NonNullable<ReturnType<NativeProviders[K]["readOriginals"]>>;
type BankInventory = NonNullable<ReturnType<HouseholdBankOriginalProvider["readOriginals"]>>;
type Expense = MedicareBankIrmaaExpenseOriginal | MedicareBankNonIrmaaExpenseOriginal;
type FixturePublishers = ReturnType<typeof publishers>;
type Options = NonNullable<Parameters<FixturePublishers["author"]>[1]>;
type MeterKey = "ssa" | "medicare" | "expense" | "bank";
const at = (date: string) => instant(`${date}T00:00:00.000Z`);
const memberIndex = (id: string) => Number(id.slice(-12)) - 10;
const bytes = (value: unknown) => Buffer.byteLength(canonicalSerialize(value));
const monthScenario = scenarioId(uuid(6));
const earlier = at("2025-12-03");
const before = <T extends { readonly context: HouseholdBankEventContext }>(stored: T, c: HouseholdBankEventContext) => {
  const key = ({ asOf: _asOf, dataCutoff: _dataCutoff, ...identity }: HouseholdBankEventContext) => canonicalSerialize(identity);
  return c.asOf >= stored.context.asOf && c.dataCutoff >= stored.context.dataCutoff && key(c) === key(stored.context);
};

function deductionSource(s: PremiumSource, ruleFamily: string, scopeId: string): SsaDeductionSource {
  return { ruleSnapshotId: s.ruleSnapshotId, sourcePublication: s.sourcePublication, asOf: at(s.asOf),
    version: s.version, jurisdiction: "US", status: "verified", effectiveStart: s.start, effectiveEndExclusive: s.endExclusive,
    publishedAt: at(s.asOf), knownAt: at(s.asOf), ruleFamily, scopeId };
}

// Independent journal oracle, following the standalone IRMAA fixture's ordering.
const sortFacts = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortFacts).sort((a, b) => canonicalSerialize(a).localeCompare(canonicalSerialize(b)));
  if (value && Object.getPrototypeOf(value) === Object.prototype)
    return Object.fromEntries(Object.entries(value).map(([key, fact]) => [key, sortFacts(fact)]));
  return value;
};

function expenseOriginal(facts: MedicareBankPremiumFacts, sourceRef: HouseholdExpenseSourceRef,
  context: HouseholdBankEventContext): HouseholdExpenseOriginal {
  const { expenseId, obligation, primitiveIds, payable } = facts;
  const { eventAt, eventId, asOf, dataCutoff } = context;
  const claimId = `obligation:recognition:expense:${expenseId}:${eventAt}`;
  const ordered = sortFacts({ ...facts, householdExpenseSource: sourceRef });
  const traceRefs = freezeTraceRefs([
    `d2:medicare-bank-key:${obligation.claimId}`,
    `d2:medicare-bank-binding:sha256:${sha256(canonicalSerialize(ordered))}`,
    ...obligation.traceRefs, obligation.claimId,
    facts.bank.evidence.ruleSnapshotId, payable.evidence.ruleSnapshotId,
    `vs2:expense:${expenseId}:base`, `vs2:expense:${expenseId}:inflation-assumption`,
    `vs2:expense:${expenseId}:inflation-index:0`, `vs2:expense:${expenseId}:inflation-linked`,
    `vs2:expense:${expenseId}:recurrence`]
    .map(ref => calculationTraceRef(calculationTraceId(ref))))!;
  const tx = (id: string, type: string, legs: readonly AccountingLegDraft[]) => createAccountingTransaction({
    id: accountingTransactionId(id), date: eventAt, type, traceRefs,
    legs: legs.map(leg => createAccountingLeg({ ...leg, traceRefs })),
  });
  const amount = obligation.memberObligation;
  return { version: "household-expense-original/v1", context, checkedAt: asOf, completeThrough: dataCutoff,
    completeness: "complete", expenseId, claimId,
    occurrenceId: generatedOccurrenceKey({ scenarioId: monthScenario, primitiveInstanceId: primitiveIds.recurrence,
      scheduledAt: eventAt, semanticEffectType: "expense-recognition", economicTargetId: expenseId }),
    period: { start: at(obligation.period.start), end: at(obligation.period.endExclusive) },
    witness: { original: sourceRef.original, source: { kind: "organization", id: "synthetic-expenses" },
      payer: { kind: "person", id: context.personId }, beneficiary: sourceRef.beneficiary },
    recognition: tx(`tx:recognition:recognition:expense:${expenseId}:${eventAt}`, "expense_recognition", [
      { type: "expense", posting: "debit", amount },
      { type: "liability", posting: "credit", entityId: payable.liabilityId, amount },
    ]),
    settlement: tx(`tx:${eventId}`, "expense_settlement", [
      { type: "liability", posting: "debit", entityId: payable.liabilityId, amount },
      { type: "cash", posting: "credit", amount, accountId: context.bankAccountId, cashFlowClass: "operating" },
    ]) };
}

export function nativeMonthBook(options: { readonly commonRunId?: ReturnType<typeof runId>; readonly publishRunScopes?: boolean;
  readonly routeObservation?: Pick<MedicareRouteQuery, "asOf" | "dataCutoff">;
  readonly sourceObservation?: Pick<HouseholdBankEventContext, "asOf" | "dataCutoff"> } = {}) {
  const routePublishers: FixturePublishers[] = [];
  const scopes = new Map<string, { readonly originals: readonly MedicareRouteRunScopeOriginal[];
    readonly content: readonly ReturnType<typeof medicareRouteRunScopeContent>[] }>();
  const scopeMeter = { reads: 0, bytes: 0, fullRows: 0, compactReads: 0, compactBytes: 0, lookups: 0, publishedRows: 0 };
  const emptyContent = () => medicareRouteRunScopeContent(routePublishers[0]!.route.publisherId, []);
  let absent: ReturnType<typeof emptyContent> | undefined;
  const publishScope = (id: string, records: readonly MedicareRouteRunScopeOriginal[]) => {
    const originals = Object.freeze(records.map(record => Object.freeze({ ...record, selection: Object.freeze({
      ...record.selection, months: Object.freeze(record.selection.months.map(row => Object.freeze({ ...row }))),
    }) })).sort((a, b) => a.knownAt.localeCompare(b.knownAt)));
    const content = Object.freeze(originals.map((_record, i) => {
      const prefix = originals.slice(0, i + 1);
      scopeMeter.publishedRows += prefix.reduce((count, row) => count + row.selection.months.length, 0);
      return medicareRouteRunScopeContent(routePublishers[0]!.route.publisherId, prefix);
    }));
    scopes.set(id, { originals, content });
  };
  const removeScope = (id: string) => scopes.delete(id);
  const visible = (query: MedicareRouteRunScopeQuery) => {
    const snapshot = scopes.get(query.runId);
    const count = snapshot?.originals.length ?? 0;
    let start = 0, end = count;
    while (start < end) {
      scopeMeter.lookups++;
      const middle = start + Math.floor((end - start) / 2);
      if (snapshot!.originals[middle]!.knownAt <= query.dataCutoff) start = middle + 1;
      else end = middle;
    }
    return { snapshot, visibleCount: start, futureOnly: start === 0 && count > 0 };
  };
  const readRunScope = (query: MedicareRouteRunScopeQuery): MedicareRouteRunScopeInventory | undefined => {
    const count = ++scopeMeter.reads;
    const { snapshot, visibleCount, futureOnly } = visible(query);
    if (futureOnly) return undefined;
    const originals = Object.freeze(snapshot?.originals.slice(0, visibleCount) ?? []);
    const last = originals.at(-1);
    const inventory: MedicareRouteRunScopeInventory = { version: medicareRouteRunScopeVersion,
      publisherId: routePublishers[0]!.route.publisherId, query, completeness: "complete", checkedAt: query.asOf,
      completeThrough: query.dataCutoff, activeRevisionId: last?.status === "active" ? last.revisionId : null, originals };
    const result = controls.runScope ? controls.runScope(inventory, count) : inventory;
    if (result) {
      scopeMeter.bytes += bytes(result);
      scopeMeter.fullRows += result.originals.reduce((total, row) => total + row.selection.months.length, 0);
    }
    return result;
  };
  const readRunScopeFreshness = (query: MedicareRouteRunScopeQuery): MedicareRouteRunScopeFreshness | undefined => {
    const count = ++scopeMeter.compactReads;
    const { snapshot, visibleCount, futureOnly } = visible(query);
    if (futureOnly) return undefined;
    const content = snapshot?.content[visibleCount - 1] ?? (absent ??= emptyContent());
    const observation: MedicareRouteRunScopeFreshness = Object.freeze({ version: medicareRouteRunScopeFreshnessVersion,
      publisherId: routePublishers[0]!.route.publisherId, query, completeness: "complete", checkedAt: query.asOf,
      completeThrough: query.dataCutoff, ...content });
    const result = controls.runScopeFreshness ? controls.runScopeFreshness(observation, count) : observation;
    if (result) scopeMeter.compactBytes += bytes(result);
    return result;
  };
  const legalBook = new Map<string, IrmaaOriginals>();
  const wire = publicationByteMeter();
  const monthForEvent = new Map<string, { count: (key: MeterKey, byteLength: number) => number }>();
  const paidExpenseForEvent = new Map<string, { reads: number; bytes: number }>();
  const nativeSsa = new Map<string, { context: HouseholdBankEventContext; originals: Inventory<"ssa">["originals"] }>();
  const nativeMedicare = new Map<string, { context: HouseholdBankEventContext; originals: Inventory<"medicare">["originals"] }>();
  const expectedExpenses = new Map<string, Expense>();
  const bankEvents = new Map<string, { context: HouseholdBankEventContext; originals: BankInventory["originals"] }>();
  const controls: {
    runScope?: (inventory: MedicareRouteRunScopeInventory, count: number) => MedicareRouteRunScopeInventory | undefined;
    runScopeFreshness?: (observation: MedicareRouteRunScopeFreshness, count: number) => MedicareRouteRunScopeFreshness | undefined;
    ssa?: (inv: Inventory<"ssa">, count: number) => Inventory<"ssa"> | undefined;
    medicare?: (inv: Inventory<"medicare">, count: number) => Inventory<"medicare"> | undefined;
    expense?: (doc: Expense, count: number) => Expense | undefined;
    paidExpense?: (original: HouseholdExpenseOriginal) => HouseholdExpenseOriginal | undefined;
    bank?: (inv: BankInventory, count: number) => BankInventory | undefined;
    nativeLegal?: (query: OriginalQuery, registered: IrmaaOriginals) => IrmaaOriginals | undefined;
    nativeObservation?: (kind: MeterKey, context: HouseholdBankEventContext) => void;
  } = {};
  const ssaPublisherId = "synthetic-native-month:ssa";
  const medicarePublisherId = "synthetic-native-month:medicare";
  const bankPublisherId = "synthetic-native-month:bank";
  const irmaaExpensePublisher = "synthetic-native-month:b-d-expenses";
  const otherExpensePublisher = "synthetic-native-month:other-expenses";
  const genericPublisher = "synthetic-native-month:generic-expenses";
  const getLegal = (query: OriginalQuery) => {
    const registered = legalBook.get(query.coverageId);
    return registered && (controls.nativeLegal ? controls.nativeLegal(query, registered) : registered);
  };
  const legal: IrmaaOriginals = {
    rules: q => getLegal(q)?.rules(q),
    enrollments: q => getLegal(q)?.enrollments(q),
    returns: (q, year) => getLegal(q)?.returns(q, year),
    determinations: q => getLegal(q)?.determinations(q),
    lifeEvents: (q, claim) => getLegal(q)?.lifeEvents(q, claim),
  };
  const key = (c: HouseholdBankEventContext) => JSON.stringify([c.runId, c.eventId]);
  function envelope<T>(context: HouseholdBankEventContext, originals: readonly T[]) {
    const { householdId, personId, eventId, eventAt, asOf, dataCutoff } = context;
    return { event: { householdId, personId, eventId, eventAt }, checkedAt: asOf, completeThrough: dataCutoff,
      completeness: "complete" as const, originals };
  }
  const counted = (c: HouseholdBankEventContext, kind: MeterKey, byteLength: number) =>
    monthForEvent.get(key(c))!.count(kind, byteLength);

  function install({ controlPaidExpense = false } = {}) {
    registerSsaMedicareOriginalSources({ ssa: routePublishers.map(p => p.a1), irmaa: legal });
    registerNativeSsaMedicareOriginalProviders({
      ssa: { publisherId: ssaPublisherId, readOriginals: c => {
        controls.nativeObservation?.("ssa", c);
        const record = nativeSsa.get(key(c));
        if (!record || !before(record, c)) return undefined;
        const inv = envelope(c, record.originals);
        const count = counted(c, "ssa", wire.inventory(inv));
        return controls.ssa ? controls.ssa(inv, count) : inv;
      } },
      medicare: { publisherId: medicarePublisherId, readOriginals: c => {
        controls.nativeObservation?.("medicare", c);
        const record = nativeMedicare.get(key(c));
        if (!record || !before(record, c)) return undefined;
        const inv = envelope(c, record.originals);
        const count = counted(c, "medicare", wire.inventory(inv));
        return controls.medicare ? controls.medicare(inv, count) : inv;
      } },
    });
    registerHouseholdBankOriginalProvider({ publisherId: bankPublisherId, readOriginals: query => {
      const c = query.context, entry = bankEvents.get(key(c));
      controls.nativeObservation?.("bank", c);
      if (!entry || !before(entry, c) || query.sourceId !== `permission:${key(c)}`) return undefined;
      const inv: BankInventory = { version: "household-bank-original-inventory/v1", query, publisherId: bankPublisherId,
        checkedAt: c.asOf, completeThrough: c.dataCutoff, completeness: "complete", originals: entry.originals };
      const count = counted(c, "bank", wire.inventory(inv));
      return controls.bank ? controls.bank(inv, count) : inv;
    } });
    const readExpense = (ref: HouseholdExpenseSourceRef["original"], c: HouseholdBankEventContext) => {
      controls.nativeObservation?.("expense", c);
      const doc = expectedExpenses.get(ref.sourceId);
      if (!doc || !before(doc.original, c) || canonicalSerialize(ref) !== canonicalSerialize(doc.original.witness.original)) return undefined;
      wire.readOriginal(doc);
      const observed = { ...doc, original: { ...doc.original, checkedAt: c.asOf, completeThrough: c.dataCutoff,
        context: { ...doc.original.context, asOf: c.asOf, dataCutoff: c.dataCutoff } } };
      const count = counted(c, "expense", bytes(observed));
      return controls.expense ? controls.expense(observed, count) : observed;
    };
    // Intercept registration only. The dedicated readers keep their original
    // closures while the generic expense port can independently refuse a read.
    const register = expensePort.registerHouseholdExpenseOriginalProvider;
    const registration = controlPaidExpense ? vi!.spyOn(expensePort, "registerHouseholdExpenseOriginalProvider")
      .mockImplementation(provider => register({ ...provider, readOriginal: (ref, c) => {
        const original = provider.readOriginal(ref, c);
        const meter = paidExpenseForEvent.get(key(c));
        if (meter && original) { meter.reads++; meter.bytes += bytes(original); }
        return original && controls.paidExpense ? controls.paidExpense(original) : original;
      } })) : undefined;
    try {
      registerMedicareBankIrmaaExpensePublisher({ publisherId: irmaaExpensePublisher, readOriginal: (ref, c) => {
        const doc = readExpense(ref, c);
        return doc && "pin" in doc ? doc : undefined;
      } });
      registerMedicareBankNonIrmaaExpensePublisher({ publisherId: otherExpensePublisher, readOriginal: (ref, c) => {
        const doc = readExpense(ref, c);
        return doc && "version" in doc ? doc : undefined;
      } });
    } finally {
      registration?.mockRestore();
    }
    register({ family: "medicare", publisherId: genericPublisher, requiresPaidExpenseBinding: true,
      readOriginal: (ref, c) => readExpense(ref, c)?.original });
  }

  function author(month = "2026-06", settings?: Options, modify?: (request: MedicareCoordinationRequest) => MedicareCoordinationRequest,
    creditAccount = (n: number) => bank(n + 4), personOwnedCredits: readonly number[] = [],
    commonRunId = options.commonRunId) {
    const p = publishers({ namespaceCoverages: true,
      ...(options.routeObservation === undefined ? {} : { routeObservation: options.routeObservation }),
      ...(options.publishRunScopes && routePublishers.length === 0 ? { readRunScope, readRunScopeFreshness } : {}) });
    routePublishers.push(p);
    const f = p.author(month, settings);
    let document: MedicareRouteOriginalDocument = f.doc.document;
    if (modify) document = { ...document, request: modify(document.request) };
    const reference = modify ? f.republish(document) : f.ref;
    for (const pin of document.irmaaPins) legalBook.set(pin.query.coverageId, p.legal);
    const r = commonRunId ?? runId(uuid(700 + routePublishers.length));
    const meter = Object.fromEntries((["ssa", "medicare", "expense", "bank"] as const)
      .map(k => [k, { reads: 0, bytes: 0 }])) as Record<MeterKey, { reads: number; bytes: number }>;
    const paidExpenseMeter = { reads: 0, bytes: 0 };
    const eventReads = new Map<string, Record<MeterKey, number>>();
    const makeContext = (personId: HouseholdBankEventContext["personId"], bankAccountId: HouseholdBankEventContext["bankAccountId"],
      direction: HouseholdBankEventContext["direction"], eventId: string, eventAt: HouseholdBankEventContext["eventAt"]): HouseholdBankEventContext => ({
      runId: r, householdId: household, personId, bankAccountId, direction, eventId, eventAt, ...(options.sourceObservation ?? { asOf: cutoff, dataCutoff: cutoff }),
    });
    const authorBank = (c: HouseholdBankEventContext) => {
      const id = key(c), sourceId = `permission:${id}`;
      const reads: Record<MeterKey, number> = { ssa: 0, medicare: 0, expense: 0, bank: 0 };
      eventReads.set(c.eventId, reads);
      if (c.direction === "debit") paidExpenseForEvent.set(id, paidExpenseMeter);
      const owner = c.direction === "credit" && personOwnedCredits.includes(memberIndex(c.personId))
        ? { kind: "person" as const, id: c.personId } : { kind: "household" as const, id: household };
      const common = { revisionId: "v1", knownAt: published, publishedAt: published, status: "active" as const,
        effectiveFrom: at("2026-01-01"), effectiveUntil: at("2030-01-01") };
      const originals: BankInventory["originals"] = [
        { ...common, kind: "account", sourceId: `account:${c.bankAccountId}`, bankAccountId: c.bankAccountId,
          owner, accountKind: "checking" },
        { ...common, kind: "household", sourceId: "household", householdId: household },
        { ...common, kind: "membership", sourceId: `member:${c.personId}`, personId: c.personId, householdId: household },
        { ...common, kind: "permission", sourceId, personId: c.personId, bankAccountId: c.bankAccountId,
          direction: c.direction, householdId: household },
      ];
      bankEvents.set(id, { context: c, originals: originals.map(original => wire.publish(original)) });
      monthForEvent.set(id, { count: (kind, byteLength) => {
        reads[kind]++;
        meter[kind].bytes += byteLength;
        return ++meter[kind].reads;
      } });
      return { publisherId: bankPublisherId, sourceId };
    };
    const { request, ssaPins, irmaaPins } = document;
    const { obligations } = composeMedicareObligations(request);
    const ssa = f.members.flatMap(member => {
      const { payment, ssa } = member;
      if (!payment || !ssa) return [];
      const personId = domainId("person", payment.recipientPersonId), n = memberIndex(personId);
      const { claimId: paymentClaimId, quotedAward } = payment;
      const bankAccountId = creditAccount(n);
      const c = makeContext(personId, bankAccountId, "credit", `ssa-medicare:${paymentClaimId}`, at(payment.effectiveAt));
      const evidence = quotedAward.quote!.source;
      const payableEvidence: PremiumSource = { ...evidence, ...request.premiums.period, jurisdiction: "US",
        projectionStatus: "verified" };
      const taxWithholding = money(settings?.[n]?.taxWithholding ?? "0");
      const ssaOriginal: SsaInstallmentOriginal = { recipient: ssa.recipient, award: { ...ssaPins.find(pin => pin.recipientPersonId === personId)!,
        dataCutoff: civilDate(c.dataCutoff.slice(0, 10)) },
        payableSource: deductionSource(payableEvidence, "ssa_coordinated_payable", paymentClaimId),
        withholding: { awardId: quotedAward.awardId, workerRecordId: quotedAward.workerRecordPersonId,
          entitlementId: quotedAward.entitlementId, amount: taxWithholding, source: deductionSource(payableEvidence, "ssa_withholding", paymentClaimId),
          ...(taxWithholding.isPositive() ? { jurisdiction: "US:FEDERAL" as const, taxYear: c.eventAt.slice(0, 4), payeeId: "synthetic-tax-authority" } : {}) },
        bank: authorBank(c) };
      const originalPins = irmaaPins.filter(pin => pin.query.personId === personId);
      const surchargeOriginals = originalPins.map(pin => {
        const query = { ...pin.query, eventAt: c.eventAt, knownAt: c.dataCutoff };
        const candidate = proposeOriginalIrmaa({ events: [query], originals: p.legal, deaths: [] }).candidates[0];
        if (!candidate) throw new Error("Missing independently authored collection-date IRMAA");
        return { query, candidateDigest: irmaaOriginalDigest(candidate) };
      });
      const deductionTerms = member.authored.deductionTerms;
      const medicare: MedicareInstallmentOriginal = { premiums: { ...request.premiums, memberIds: [personId],
        coverages: request.premiums.coverages.filter(row => row.memberIds.includes(personId)),
        coordination: request.premiums.coordination.filter(row => row.memberId === personId) },
        inventories: member.authored.inventories, irmaa: member.authored.irmaa, deductionTerms, surchargeOriginals,
        instructions: deductionTerms.flatMap(term => {
          if (!term.permittedAmount.isPositive() || term.part !== "part_b" && term.part !== "part_d") return [];
          const row = obligations.find(o => o.personId === personId && o.part === term.part)!;
          return [{ part: term.part, premiumSource: deductionSource(row.base.source, "medicare_premium", `premium:${row.claimId}`),
            authorizationSource: deductionSource(term.source, "ssa_medicare_deduction", `authorization:${row.claimId}`) }];
        }) };
      const revisions = <T>(family: string, issuer: string, document: T) => {
        const active = { id: `${family}:${c.eventId}`, revision: "v2", issuer, knownAt: published,
          publishedAt: published, status: "active" as const, document };
        return [wire.publish({ ...active, revision: "v1", knownAt: earlier, publishedAt: earlier }), wire.publish(active)];
      };
      nativeSsa.set(key(c), { context: c, originals: revisions("ssa", "SSA", ssaOriginal) });
      nativeMedicare.set(key(c), { context: c, originals: revisions("medicare", "CMS", medicare) });
      return [{ paymentClaimId, ssaPublisherId, medicarePublisherId, bankAccountId }];
    });
    const bankAddresses = obligations.flatMap((obligation, index) => {
      const { intendedRoute, part, period, effectiveAt, payerId, personId, recipientId, quoteId, coverageId } = obligation;
      if (intendedRoute.kind !== "aftertax_bank" || !obligation.memberObligation.isPositive()) return [];
      const offset = 10_000 + routePublishers.length * 100 + index * 4;
      const expenseId = domainId("expense", uuid(offset)), payer = domainId("person", payerId);
      const bankAccountId = domainId("account", intendedRoute.sourceAccountId);
      const year = Number(effectiveAt.slice(0, 4)), eventAt = at(effectiveAt);
      const c = makeContext(payer, bankAccountId, "debit", `settlement:obligation:recognition:expense:${expenseId}:${eventAt}`, eventAt);
      const confirmation: MedicareBankPremiumFacts = { obligation, expenseId, settlementPriority: index,
        primitiveIds: { indexGrowth: domainId("primitive-instance", uuid(offset + 1)), inflationLink: domainId("primitive-instance", uuid(offset + 2)),
          recurrence: domainId("primitive-instance", uuid(offset + 3)) },
        bank: { accountId: bankAccountId, householdId: household, payerId, classification: "BANK", evidence: source("bank_ownership", year) },
        payable: { liabilityId: payable(part, memberIndex(personId)), householdId: household, payerId, coverageId,
          personId, part, recipientId, quoteId, period, evidence: source(`payable:${part}`, year) } };
      const pin = irmaaPins.find(p => irmaaPinKey(p.query) === irmaaPinKey(obligation));
      const peerPins = irmaaPins.filter(p => p !== pin && p.query.personId === personId);
      const address = { version: "household-economic-original/v1" as const, family: "medicare" as const,
        publisherId: pin ? irmaaExpensePublisher : otherExpensePublisher, sourceId: `source:${expenseId}`, revisionId: "v1" };
      const digest = pin ? medicareBankIrmaaExpenseDigest(address, pin, confirmation, peerPins)
        : medicareBankNonIrmaaExpenseDigest(address, confirmation);
      const ref: HouseholdExpenseSourceRef = { version: "household-expense-source/v1",
        original: { ...address, digest }, bank: authorBank(c), beneficiary: domainId("person", personId) };
      const original = expenseOriginal(confirmation, ref, c);
      expectedExpenses.set(address.sourceId, wire.publish<Expense>(pin ? { original, pin, peerPins, confirmation }
        : { version: "medicare-bank-non-irmaa-expense-original/v1", original, confirmation }));
      return [{ claimId: obligation.claimId, expenseId, source: ref }];
    });
    const input: MedicareRouteNativeMonthInput = { reference, runId: r, scenarioId: monthScenario, ssa, bank: bankAddresses };
    return { input, document, publishers: p, meter, paidExpenseMeter, eventReads, reset() {
      p.resetMeter();
      for (const item of Object.values(meter)) { item.bytes = 0; item.reads = 0; }
      Object.assign(paidExpenseMeter, { reads: 0, bytes: 0 });
      for (const reads of eventReads.values()) Object.assign(reads, { ssa: 0, medicare: 0, expense: 0, bank: 0 });
    } };
  }
  return { author, install, controls, expectedExpenses, genericPublisher, publishScope, removeScope, scopeMeter,
    immutableBytesRead: wire.immutableBytesRead };
}

// Positive non-B/D expenses can share an instant with an SSA installment only
// when a different BANK account is used.
export const bankOnCollectionDay = (request: MedicareCoordinationRequest): MedicareCoordinationRequest => ({
  ...request, premiums: { ...request.premiums, coverages: request.premiums.coverages.map(c =>
    c.medicare?.premiumFor === "part_a" ? { ...c, quote: { ...c.quote, schedule: { ...c.quote.schedule,
      anchor: civilDate(`${c.start.slice(0, 7)}-15`) } } } : c) },
});
