import { accountingTransactionId, createAccountingLeg, createAccountingTransaction } from "../../../../../accounting/index.js";
import { ValidationError } from "../../../../../diagnostics/index.js";
import { domainId } from "../../../../../identity/index.js";
import { calculationTraceId, calculationTraceRef } from "../../../../../lineage/index.js";
import { sha256 } from "../../../../../rules/tax/t1b/contentIdentity.js";
import { applyHouseholdDomainTransactionAtomically, benefitWithholdingLeg, cloneAuthoritativeState,
  outstandingExpenseClaimsAmount, registerHouseholdCallbackOwner, registerHouseholdEconomicOriginalAuthority, type HouseholdBankEventContext,
  taxBalanceIds, type HouseholdEconomicOriginalReference, type HouseholdEconomicWitness, type PensionPostingIdentity } from "../../../../../state/index.js";
import { civilDate, instant } from "../../../../../time/index.js";
import { Money, USD, sumMoney } from "../../../../../values/index.js";
import { qualifyHouseholdBankRoute } from "../../../integration/householdBank/index.js";
import type { HouseholdKernelParticipant } from "../../../../householdExecution.js";
import { captureSourceData, immutableConfiguration, matchesCapturedSourceData } from "../../../../r3/compiledHousehold.js";
import { registerHouseholdParticipantCodec } from "../../../../r3/participantCodec.js";
import { SummaryOperationSink } from "../../../../r3/summarySink.js";
import { canonicalSerialize, type RunContext } from "../../../../run.js";
import { taxDiagnostic, taxOutputCapabilities } from "../../../../tax/contracts.js";
import { readPensionFrontier, verifyPensionFrontierSeed, verifyPensionInstallment, type PensionFrontierBook } from "./frontier.js";
import { bindPensionOriginals, pensionOriginalDigest } from "./index.js";
import { pensionPublisherFrontierVersion, type PensionBindingRequest, type PensionBindingResult, type PensionFrontierProvider, type PensionFrontierProviders,
  type PensionOriginalClaim, type PensionOriginalInventory, type PensionOriginalProvider, type PensionOriginalQuery, type PensionOriginalRole } from "./types.js";

const roles: readonly PensionOriginalRole[] = ["plan", "bank", "legal", "history"];
const fingerprint = (value: unknown) => `sha256:${sha256(canonicalSerialize(value))}`;
const frontierRevisionPrefix = `${pensionPublisherFrontierVersion}:`;
export const pensionFrontierUnavailable = "PENSION_PUBLISHER_FRONTIER_UNSUPPORTED";
function requireOriginal(ok: unknown): asserts ok {
  if (!ok) throw new ValidationError({ severity: "error", code: "PENSION_ORIGINAL_NOT_ADMITTED",
    entityType: "pension_payment", message: "Exact independently authenticated pension originals and BANK route required" });
}
const same = (a: unknown, b: unknown) => canonicalSerialize(a) === canonicalSerialize(b);
interface Book {
  readonly claim: PensionOriginalClaim;
  readonly inventories: readonly PensionOriginalInventory[];
  readonly result: PensionBindingResult;
  readonly revisionId: string;
  readonly intentDigests: ReadonlyMap<Intent, string>;
  readonly creditPositions: readonly string[];
  readonly byMonth: ReadonlyMap<string, readonly Intent[]>;
  readonly byEventId: ReadonlyMap<string, Intent>;
  readonly incompleteMonths: ReadonlySet<string>;
  readonly incompleteBook: boolean;
  readonly frontier?: PensionFrontierBook;
}
interface PublisherGroup {
  readonly providers: readonly PensionOriginalProvider[];
  readonly books: Map<string, Book>;
  readonly frontiers?: PensionFrontierProviders;
}
const publishers = new Map<string, PublisherGroup>();

/** The same original plan/BANK/legal/history readers, installed outside portable requests. */
export function registerHouseholdPensionOriginals(providers: readonly PensionOriginalProvider[], frontiers?: PensionFrontierProviders): void {
  requireOriginal(providers.length === roles.length && roles.every(role => providers.filter(p => p.role === role).length === 1));
  const id = providers.find(p => p.role === "plan")!.publisherId;
  requireOriginal(!publishers.has(id));
  const capturePort = <R extends "bank" | "history">(role: R, port: PensionFrontierProvider<R>): PensionFrontierProvider<R> => {
    requireOriginal(port.role === role && providers.find(provider => provider.role === role)!.publisherId === port.publisherId);
    return Object.freeze({ role: port.role, publisherId: port.publisherId, readOriginals: port.readOriginals.bind(port),
      readFrontier: port.readFrontier.bind(port), readInstallment: port.readInstallment.bind(port) });
  };
  if (frontiers !== undefined) requireOriginal(frontiers.bank.publisherId !== frontiers.history.publisherId);
  const group: PublisherGroup = { providers: Object.freeze([...providers].sort((a, b) => roles.indexOf(a.role) - roles.indexOf(b.role)).map(p => Object.freeze({ role: p.role,
    publisherId: p.publisherId, readOriginals: p.readOriginals.bind(p) }))), books: new Map(),
    ...(frontiers === undefined ? {} : { frontiers: { bank: capturePort("bank", frontiers.bank), history: capturePort("history", frontiers.history) } }) };
  registerHouseholdEconomicOriginalAuthority("pension", id, { qualify: (reference, context) => {
    try {
      const run = context.pensionRun;
      requireOriginal(run !== undefined);
      const book = observeBook(id, context.householdId, reference.sourceId, { runId: context.runId, scenarioId: run.scenarioId,
        asOf: context.asOf, dataCutoff: context.dataCutoff, horizon: { start: civilDate(run.start.slice(0, 10)), endExclusive: civilDate(run.end.slice(0, 10)) } },
      reference.revisionId.startsWith(frontierRevisionPrefix));
      const intent = book.byEventId.get(context.eventId);
      requireOriginal(intent !== undefined);
      const qualified = payment(book, intent, context);
      requireOriginal(same(reference, qualified.witness.original));
      observeInstallment(book, intent);
      return { ...qualified, context, requiredFamilies: ["pension"] };
    } catch { return undefined; }
  } });
  publishers.set(id, group);
}

type RunScope = NonNullable<PensionOriginalQuery["run"]>;
function observeBook(publisherId: string, householdId: string, entitlementId: string, run: RunScope, proportional = false): Book {
  const group = publishers.get(publisherId);
  const frontierPorts = proportional ? group?.frontiers : undefined;
  if (proportional && frontierPorts === undefined) throw new ValidationError({ severity: "error", code: pensionFrontierUnavailable,
    entityType: "pension_payment", message: "Proportional pension requires authenticated BANK and history publishers for the installment and complete since-commencement frontier contract." });
  requireOriginal(group !== undefined);
  const knownAt = civilDate(run.asOf.slice(0, 10)), dataCutoff = civilDate(run.dataCutoff.slice(0, 10));
  const query = (role: PensionOriginalRole): PensionOriginalQuery => ({ role, householdId, entitlementId, knownAt, dataCutoff, run });
  const key = canonicalSerialize({ householdId, entitlementId, run, proportional });
  const cached = group.books.get(key);
  const frontierQuery = { householdId, entitlementId, knownAt, dataCutoff, run };
  const readFrontiers = () => frontierPorts === undefined ? undefined : {
    bank: readPensionFrontier(frontierPorts.bank, { ...frontierQuery, role: "bank" }, requireOriginal),
    history: readPensionFrontier(frontierPorts.history, { ...frontierQuery, role: "history" }, requireOriginal),
  };
  const observed = readFrontiers();
  if (cached?.frontier !== undefined) requireOriginal(observed !== undefined &&
    matchesCapturedSourceData(cached.frontier.bank, observed.bank) && matchesCapturedSourceData(cached.frontier.history, observed.history));
  const captures = group.providers.map((provider, index) => {
    const port = provider.role === "bank" ? frontierPorts?.bank : provider.role === "history" ? frontierPorts?.history : undefined;
    if (port !== undefined && cached?.frontier !== undefined) return cached.inventories[index]!;
    const original = (port ?? provider).readOriginals(immutableConfiguration(query(provider.role)));
    requireOriginal(original !== undefined);
    // Compare the actual fresh reply before copying it. Each role must still
    // respond, and its data must match the previously admitted immutable book.
    // Check now, before another publisher callback could mutate this reply.
    const admitted = cached?.inventories[index];
    if (admitted !== undefined && matchesCapturedSourceData(admitted, original)) return admitted;
    return captureSourceData(original);
  });
  if (cached && cached.inventories.every((row, i) => row === captures[i])) return cached;
  const originals = captures.map(row => {
    requireOriginal(row.originals.length === 1);
    return row.originals[0]!;
  });
  const identity = originals[0]!.identity;
  requireOriginal(identity.householdId === householdId && identity.entitlementId === entitlementId);
  const plan = originals.find(row => row.role === "plan");
  const bank = originals.find(row => row.role === "bank");
  const history = originals.find(row => row.role === "history");
  let frontier: PensionFrontierBook | undefined;
  if (observed !== undefined) {
    requireOriginal(plan !== undefined && bank !== undefined && history !== undefined);
    verifyPensionFrontierSeed(observed.bank, captures[roles.indexOf("bank")]!, identity, plan.payload.award.commencement, requireOriginal);
    verifyPensionFrontierSeed(observed.history, captures[roles.indexOf("history")]!, identity, plan.payload.award.commencement, requireOriginal);
    frontier = { ...observed, planPublisherId: publisherId, bankByDate: new Map(bank.payload.confirmations.map(row => [row.effectiveAt, row])),
      historyByDate: new Map(history.payload.installments.map(row => [row.effectiveAt, row])) };
  }
  const claim = immutableConfiguration({ identity, pins: originals.map(original => ({ role: original.role,
    publisherId: original.publisherId, sourceId: original.sourceId, sourceVersion: original.version,
    originalId: original.originalId, digest: pensionOriginalDigest(original) })) });
  const readers = group.providers.map((provider, i) => {
    let first = true;
    return { ...provider, readOriginals: (requested: PensionOriginalQuery) => {
      requireOriginal(same(requested, query(provider.role)));
      if (first) { first = false; return captures[i]; }
      // The compact ports reattest the complete seed after binding below.
      if (frontier !== undefined && (provider.role === "bank" || provider.role === "history")) return captures[i];
      const fresh = provider.readOriginals(requested);
      requireOriginal(matchesCapturedSourceData(captures[i], fresh));
      return captures[i];
    } };
  });
  const request: PensionBindingRequest = { householdId, knownAt, dataCutoff, horizon: run.horizon, claims: [claim], run };
  const result = bindPensionOriginals(request, readers);
  requireOriginal(result.originals.length === 4);
  if (frontier !== undefined) {
    const after = readFrontiers();
    requireOriginal(after !== undefined && matchesCapturedSourceData(frontier.bank, after.bank) &&
      matchesCapturedSourceData(frontier.history, after.history));
  }
  const byMonth = new Map<string, Intent[]>();
  for (const intent of result.intents) {
    const key = intent.effectiveAt.slice(0, 7), rows = byMonth.get(key) ?? [];
    rows.push(intent); byMonth.set(key, rows);
  }
  const incompleteMonths = new Set(result.coverage.flatMap(row => row.coverage === "incomplete" && row.effectiveAt !== undefined ? [row.effectiveAt.slice(0, 7)] : []));
  const creditPositions = new Set<string>();
  for (const intent of result.intents) for (const credit of intent.withholding ?? [])
    creditPositions.add(taxBalanceIds(credit.jurisdiction, credit.taxYear!).creditPositionId);
  // The binder returns immutable intents. Their compact identities and credit
  // positions are properties of this admitted book, not of an observation.
  // A changed original creates a new book and necessarily recomputes them.
  const book = Object.freeze({ claim, inventories: captures, result, revisionId: frontier === undefined ? fingerprint(claim.pins)
    : `${frontierRevisionPrefix}${fingerprint({ pins: claim.pins, bank: frontier.bank, history: frontier.history })}`,
    ...(frontier === undefined ? {} : { frontier }),
    intentDigests: new Map(result.intents.filter(intent => intent.grossAmount.isPositive()).map(intent => [intent, fingerprint(intent)])),
    creditPositions: Object.freeze([...creditPositions]), byMonth,
    byEventId: new Map(result.intents.map(row => [`pension:${row.claimId}`, row])), incompleteMonths,
    incompleteBook: result.coverage.some(row => row.coverage === "incomplete" && row.effectiveAt === undefined) });
  if (group.books.size >= 128 && !group.books.has(key)) group.books.delete(group.books.keys().next().value!);
  group.books.set(key, book);
  return book;
}

type Intent = PensionBindingResult["intents"][number];
function observeInstallment(book: Book, intent: Intent): void {
  const frontier = book.frontier;
  if (frontier === undefined) return;
  const ports = publishers.get(frontier.planPublisherId)?.frontiers;
  const confirmation = frontier.bankByDate.get(intent.effectiveAt);
  requireOriginal(ports !== undefined && confirmation !== undefined);
  const occurrence = { effectiveAt: intent.effectiveAt, recipientPersonId: intent.actorId, claimId: intent.claimId };
  verifyPensionInstallment(ports.bank, frontier.bank, occurrence, confirmation, requireOriginal);
  verifyPensionInstallment(ports.history, frontier.history, occurrence, frontier.historyByDate.get(intent.effectiveAt) ?? null, requireOriginal);
}
function payment(book: Book, intent: Intent, context: HouseholdBankEventContext) {
  const { identity, pins } = book.claim;
  const digest = book.intentDigests.get(intent);
  requireOriginal(intent.actorId === context.personId && intent.householdId === context.householdId &&
    intent.destinationAccountId === context.bankAccountId && context.direction === "credit" && context.eventAt === instant(`${intent.effectiveAt}T00:00:00.000Z`) &&
    context.eventId === `pension:${intent.claimId}` && context.eventAt <= context.dataCutoff && intent.grossAmount.isPositive() &&
    intent.grossAmount.currency.equals(USD) && digest !== undefined);
  const pension: PensionPostingIdentity = { claimId: intent.claimId, paymentId: intent.paymentId, receiptId: intent.receiptId,
    ...(intent.basisRecovered === undefined ? {} : { basisRecovered: intent.basisRecovered }),
    ...(intent.basisLaw === undefined ? {} : { basisLaw: intent.basisLaw }),
    withholding: (intent.withholding ?? []).map(row => ({ jurisdiction: row.jurisdiction, taxYear: row.taxYear!, amount: row.amount })) };
  const witness: HouseholdEconomicWitness = { original: { version: "household-economic-original/v1", family: "pension",
    publisherId: pins.find(pin => pin.role === "plan")!.publisherId, sourceId: identity.entitlementId,
    revisionId: book.revisionId, digest }, source: { kind: "organization", id: identity.sponsorId },
    payer: { kind: "organization", id: identity.sponsorId }, beneficiary: context.personId };
  const traceRefs = intent.traceRefs.map(id => calculationTraceRef(calculationTraceId(id)));
  const transaction = createAccountingTransaction({ id: accountingTransactionId(context.eventId), type: "pension_income", date: context.eventAt,
    traceRefs, legs: [...(intent.netAmount.isPositive() ? [createAccountingLeg({ type: "cash", posting: "debit", amount: intent.netAmount,
      accountId: context.bankAccountId, cashFlowClass: "operating" })] : []),
      ...pension.withholding.map(row => benefitWithholdingLeg(row.jurisdiction, row.taxYear, row.amount)),
      createAccountingLeg({ type: "income", posting: "credit", amount: intent.grossAmount })] });
  return { pension, witness, transaction };
}

export interface HouseholdPensionSelection {
  readonly householdId: string;
  readonly canonicalTax?: true;
  readonly claims: readonly { readonly claim: PensionOriginalClaim; readonly bankPublisherId: string; readonly bankSourceId: string;
    readonly sourceProtocol?: typeof pensionPublisherFrontierVersion }[];
  readonly run: RunScope;
}
const owned = new WeakSet<object>();
export const ownsHouseholdPension = (candidate: object): boolean => owned.has(candidate);
const admittedBooks = new WeakMap<HouseholdPensionSelection, readonly Book[]>();
function readSelection(input: HouseholdPensionSelection): readonly Book[] {
  const prior = admittedBooks.get(input);
  const books = input.claims.map((selected, index) => {
    const plan = selected.claim.pins.find(pin => pin.role === "plan");
    requireOriginal(plan !== undefined && selected.claim.identity.householdId === input.householdId);
    const book = observeBook(plan.publisherId, input.householdId, selected.claim.identity.entitlementId, input.run,
      selected.sourceProtocol === pensionPublisherFrontierVersion);
    // Re-read every role above. Only the comparison against this same frozen
    // selection can be reused when the independently observed book is unchanged.
    if (prior?.[index] !== book) requireOriginal(same(book.claim.identity, selected.claim.identity) &&
      same([...book.claim.pins].sort((a, b) => a.role.localeCompare(b.role)), [...selected.claim.pins].sort((a, b) => a.role.localeCompare(b.role))));
    return book;
  });
  if (prior && prior.length === books.length && prior.every((book, index) => book === books[index])) return prior;
  const identities = new Map<string, string>();
  for (const book of books) {
    const add = (kind: string, id: string | undefined) => {
      if (id === undefined) return;
      const key = JSON.stringify([kind, id]), entitlement = book.claim.identity.entitlementId;
      const prior = identities.get(key);
      requireOriginal(prior === undefined || prior === entitlement);
      identities.set(key, entitlement);
    };
    for (const inventory of book.inventories) for (const publication of inventory.originals) {
      if (publication.role === "bank") for (const row of publication.payload.confirmations) {
        add("payment", row.paymentId); add("receipt", row.receiptId); add("confirmation", row.confirmationId); add("funding", row.fundingId);
      }
      if (publication.role === "history") for (const row of publication.payload.installments) { add("payment", row.paymentId); add("receipt", row.receiptId); }
    }
  }
  admittedBooks.set(input, books);
  return books;
}
export function observeHouseholdPensionSources(participants: readonly HouseholdKernelParticipant[] | undefined, context: RunContext): readonly string[] {
  const taxPositions = new Set<string>();
  for (const participant of participants ?? []) {
    if (!ownsHouseholdPension(participant)) continue;
    const input = participant.economicInputs as HouseholdPensionSelection;
    requireOriginal(input.run.runId === context.runId && input.run.scenarioId === context.scenarioId &&
      input.run.asOf === context.asOf && input.run.dataCutoff === context.dataCutoff &&
      `${input.run.horizon.start}T00:00:00.000Z` === context.simulationStart &&
      `${input.run.horizon.endExclusive}T00:00:00.000Z` === context.simulationEnd);
    for (const book of readSelection(input)) {
      for (const position of book.creditPositions) taxPositions.add(position);
    }
  }
  return Object.freeze([...taxPositions].sort());
}
export function createHouseholdPensionParticipant(raw: HouseholdPensionSelection): HouseholdKernelParticipant {
  const input = immutableConfiguration(raw);
  requireOriginal(input.claims.length > 0 && new Set(input.claims.map(row => row.claim.identity.entitlementId)).size === input.claims.length &&
    input.claims.every(row => row.sourceProtocol === undefined || row.sourceProtocol === pensionPublisherFrontierVersion));
  const proportional = input.claims.some(row => row.sourceProtocol === pensionPublisherFrontierVersion);
  const id = "d2_pension";
  const participant = Object.freeze({ id, version: proportional ? "pension-household/v2" : "pension-household/v1",
    portableCodec: proportional ? "d2-pension/v2" : "d2-pension/v1", economicInputs: input,
    prepare: (context: RunContext, period, _opening, _work, tier) => {
      requireOriginal(context.runId === input.run.runId && context.scenarioId === input.run.scenarioId &&
        context.asOf === input.run.asOf && context.dataCutoff === input.run.dataCutoff &&
        period.start >= `${input.run.horizon.start}T00:00:00.000Z` && period.end <= `${input.run.horizon.endExclusive}T00:00:00.000Z`);
      const operations: ReturnType<HouseholdKernelParticipant["prepare"]>["operations"][number][] = [];
      const books = readSelection(input);
      for (const [index, book] of books.entries()) {
        const selected = input.claims[index]!;
        const month = period.start.slice(0, 7), installments = book.byMonth.get(month) ?? [];
        if (book.incompleteBook || book.incompleteMonths.has(month)) {
          const diagnostics = [taxDiagnostic("pension_source_coverage", "The pension original inventory does not establish a complete funded installment for this period.", undefined, book.claim.identity.entitlementId)];
          operations.push({ descriptor: { id: `pension-incomplete:${book.claim.identity.entitlementId}:${period.start}`, domain: "pension",
            operationClass: "pension:incomplete", sequencingInstant: period.start, dependsOn: [], resourceAccesses: [], traceRefs: [] },
          execute: opening => {
            requireOriginal(readSelection(input)[index] === book);
            const incomplete = { dependency: "tax_independent" as const, status: "incomplete" as const, diagnostics };
            return { ...opening, facts: { taxDiagnostics: diagnostics, outputCapabilities: { ...taxOutputCapabilities(diagnostics),
              pensionGrossSchedule: incomplete, statementIncome: incomplete } } };
          } });
          continue;
        }
        if (installments.every(row => row.grossAmount.isZero())) {
          operations.push({ descriptor: { id: `pension-nonpayment:${book.claim.identity.entitlementId}:${period.start}`, domain: "pension",
            operationClass: "pension:nonpayment", sequencingInstant: period.start, dependsOn: [], resourceAccesses: [], traceRefs: [] },
          execute: opening => {
            const observed = readSelection(input)[index]!;
            requireOriginal(observed === book || same(observed.result, book.result));
            for (const installment of installments) observeInstallment(observed, installment);
            return { ...opening, facts: { outputCapabilities: { pensionGrossSchedule: { dependency: "tax_independent", status: "complete", diagnostics: [] } } } };
          } });
        }
        for (const intent of installments) {
          const at = instant(`${intent.effectiveAt}T00:00:00.000Z`);
          if (at < period.start || at >= period.end || !intent.grossAmount.isPositive()) continue;
          const bankAccountId = domainId("account", intent.destinationAccountId), eventId = `pension:${intent.claimId}`;
          const event: HouseholdBankEventContext = { runId: context.runId, asOf: context.asOf, dataCutoff: context.dataCutoff,
            householdId: domainId("household", input.householdId), personId: domainId("person", intent.actorId), bankAccountId,
            direction: "credit", eventId, eventAt: at, pensionRun: { scenarioId: context.scenarioId,
              start: instant(`${input.run.horizon.start}T00:00:00.000Z`), end: instant(`${input.run.horizon.endExclusive}T00:00:00.000Z`) } };
          const expected = payment(book, intent, event);
          const traceRefs = expected.transaction.traceRefs ?? [];
          operations.push({ descriptor: { id: eventId, domain: "pension", operationClass: "pension:payment", sequencingInstant: at,
            dependsOn: [], traceRefs, resourceAccesses: intent.netAmount.isPositive() ? [{ kind: "account_cash", accountId: bankAccountId, mode: "produce" }] : [] },
          execute: opening => {
            const route = qualifyHouseholdBankRoute(selected.bankPublisherId, selected.bankSourceId, event);
            const state = cloneAuthoritativeState(opening.state);
            applyHouseholdDomainTransactionAtomically(state, expected.transaction, { version: "household-domain-posting/v1", context: event,
              route, originals: [expected.witness], pension: expected.pension });
            const diagnostics = [taxDiagnostic("pension_tax_characterization", "Pension income and independently evidenced withholding are recorded; applicable annual pension tax characterization is unresolved.", undefined, intent.entitlementId)];
            const facts = { ...(input.canonicalTax === true ? {} : { taxDiagnostics: diagnostics, outputCapabilities: taxOutputCapabilities(diagnostics) }), traceRefs };
            const zero = Money.zero(context.baseCurrency);
            const cash = { recurringIncomeRecognized: intent.grossAmount, recurringExpenseRecognized: zero,
              expenseCashSettlement: zero, outstandingExpenseObligations: outstandingExpenseClaimsAmount(state, context.baseCurrency),
              diagnostics: [], constraintOutcomes: [], liquidityShortfalls: [] };
            if (tier === "summary") {
              const sink = new SummaryOperationSink(context.baseCurrency); sink.transaction(expected.transaction);
              return { ...opening, state, facts: { ...facts, summary: { evidence: sink.snapshot(), cash } } };
            }
            return { ...opening, state, facts: { ...facts, cash: { ...cash, period, transactions: [expected.transaction], traceRefs,
              endingCash: sumMoney(Object.values(state.accounts).map(account => account.cash), context.baseCurrency), recognitions: [],
              settlementProposals: [], settlements: [], effects: [], incomeOccurrences: [], expenseOccurrences: [] } } };
          } });
        }
      }
      return { id, operations };
    } } satisfies HouseholdKernelParticipant);
  owned.add(participant);
  return participant;
}
registerHouseholdCallbackOwner("pension", ownsHouseholdPension);
registerHouseholdParticipantCodec({ codec: "d2-pension/v1", restore: value => createHouseholdPensionParticipant(value as HouseholdPensionSelection), owns: ownsHouseholdPension });
registerHouseholdParticipantCodec({ codec: "d2-pension/v2", restore: value => createHouseholdPensionParticipant(value as HouseholdPensionSelection), owns: ownsHouseholdPension });
