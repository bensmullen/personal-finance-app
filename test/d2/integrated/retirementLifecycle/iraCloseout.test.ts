import { describe, expect, it } from "vitest";
import { domainId } from "../../../../src/identity/index.js";
import { createFundingPolicy, fundingPolicyId } from "../../../../src/funding/index.js";
import { applyIraConversionAtomically, createAuthoritativeState, taxBalanceIds } from "../../../../src/state/index.js";
import { civilDate, instant, type Instant } from "../../../../src/time/index.js";
import { USD, money } from "../../../../src/values/index.js";
import { createRunContext } from "../../../../src/simulation/run.js";
import { createPrimitiveRuntimeStateStore } from "../../../../src/simulation/period.js";
import { createHouseholdTaxParticipant } from "../../../../src/simulation/tax/participant.js";
import { compileHouseholdProjection } from "../../../../src/application/compiler/householdProjection.js";
import { createHouseholdIraCloseoutParticipant } from "../../../../src/application/compiler/retirementSources.js";
import { objects } from "../../../../src/application/compiler/shared.js";
import { iraConversionDigest } from "../../../../src/simulation/d2/integration/retirementLifecycle/iraConversion.js";
import type { ConversionRole } from "../../../../src/simulation/d2/integration/retirementLifecycle/iraConversionSelection.js";
import { createIraCloseoutParticipant, iraCloseoutDigest, qualifyIraCloseout, registerIraCloseoutOriginals, type IraCloseoutOriginal } from "../../../../src/simulation/d2/integration/retirementLifecycle/iraCloseout.js";
import { observeLifecycleCashSources } from "../../../../src/simulation/d2/integration/retirementLifecycle/observation.js";
import { portableHouseholdParticipant, restoreHouseholdParticipant } from "../../../../src/simulation/r3/participantCodec.js";
import type { IraOriginalReturnHistory } from "../../../../src/simulation/d2/retirement/conversions/yearChain/index.js";
import { annual, filing, fixture as filings, history, provider, source as annualEvidence } from "../../retirement/conversions/yearChain/fixtures.js";
import { backdoorModel, conversionBooks, conversionModel, regularIraBankBooks, regularIraBooks } from "./conversionFixture.js";
import { uuid } from "../retirementCash/scenario.js";
import { taxRule } from "../../../fixtures/t1aTaxRules.js";

function replaceFields<T>(value: T, replacements: Readonly<Record<string, string>>): T {
  if (typeof value === "string") return (replacements[value] ?? value) as T;
  if (Array.isArray(value)) return value.map(item => replaceFields(item, replacements)) as T;
  if (value && Object.getPrototypeOf(value) === Object.prototype)
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replaceFields(item, replacements)])) as T;
  return value;
}

let source: IraCloseoutOriginal | undefined;
const base = conversionModel(12, false);
const closedSepId = uuid(398);
const laterIraId = uuid(401);
const closedSep = { ...objects(base.model, "Account").find(row => row.account_id === base.selection.sourceAccountId)!,
  account_id: closedSepId, account_type: "sep_ira", opening_date: "2025-01-01", closing_date: "2025-12-31", opening_balance: "0.00" };
const laterIra = { ...closedSep, account_id: laterIraId, account_type: "traditional_ira",
  opening_date: "2027-01-01", closing_date: null, opening_balance: "0.01" };
let filingHistory = replaceFields(filings().facts, { person: base.selection.personId, "US:synthetic": "US" });
let readFiling = (taxYear: number) => filingHistory.find(row => row.query.taxYear === taxYear);
registerIraCloseoutOriginals({ read: () => source, returns: { ...provider(filingHistory),
  lookupOriginalReturn: query => readFiling(query.taxYear) } });

const equalCutoff = instant("2040-06-01T00:00:00.000Z");
const historicalCutoff = instant("2040-05-31T12:00:00.000Z");
const laterAsOf = instant("2040-06-02T00:00:00.000Z");
const cutoffDate = (cutoff: Instant) => civilDate(cutoff.slice(0, 10));
function filingBook(dataCutoff: Instant, carryforward: string): IraOriginalReturnHistory[] {
  const date = cutoffDate(dataCutoff);
  return [history(filing(2025, "200")), history(filing(2026, carryforward))].map(row => ({
    ...row, query: { ...row.query, asOf: date, knownAt: date, dataCutoff },
    source: { ...row.source, asOf: date },
    revisionInventory: { ...row.revisionInventory, completeThrough: date, checkedAt: date },
  }));
}

function withdrawnAmendment(book: IraOriginalReturnHistory, knownAt: ReturnType<typeof civilDate>): IraOriginalReturnHistory {
  const filing = book.original!;
  return { ...book, revisionInventory: { ...book.revisionInventory, revisions: [{
    personId: filing.personId, taxYear: filing.taxYear, filingId: "synthetic-amendment", filingVersion: "2",
    filingStatus: filing.filingStatus, filingKind: "amended", revisesFilingId: filing.filingId, status: "withdrawn",
    filedAt: civilDate("2040-05-30"), publishedAt: civilDate("2040-05-30"), knownAt, source: filing.source,
  }] } };
}

function historicalCloseout() {
  const { selection } = base;
  const run = { ...base.run, asOf: laterAsOf, dataCutoff: historicalCutoff };
  const date = cutoffDate(historicalCutoff);
  const identities = { person: selection.personId, "US:synthetic": "US" };
  const original: IraCloseoutOriginal = {
    publisherId: "synthetic-verified-custody-closeout", sourceId: "2026-closeout", revisionId: "v1",
    householdId: selection.householdId, run, publishedAt: instant("2027-04-01T00:00:00.000Z"),
    knownAt: instant("2027-04-01T00:00:00.000Z"), status: "active",
    year: replaceFields({ ...annual(2026, "200", "180"), asOf: date, knownAt: date }, identities),
  };
  const pin = (book: IraCloseoutOriginal) => ({
    scenarioId: selection.scenarioId, householdId: selection.householdId, personId: selection.personId,
    taxYear: 2026, publisherId: book.publisherId, sourceId: book.sourceId, revisionId: book.revisionId, digest: iraCloseoutDigest(book),
  });
  return { original, pin, context: createRunContext({ ...run, baseCurrency: USD }),
    facts: replaceFields(filingBook(historicalCutoff, "180"), identities) };
}

describe("Observed annual IRA basis at the canonical year end", () => {
  it.each([
    ["same-day later custody revision", /authenticated closeout book/],
    ["withdrawn custody book", /authenticated closeout book/],
    ["wrong annual year", /authenticated closeout book/],
    ["annual clocks after cutoff", /INVALID_CHAIN_CONTEXT/],
    ["same-day later filing inventory", /UNQUALIFIED_HISTORY_AUTHORITY/],
    ["filing known after cutoff", /UNQUALIFIED_ORIGINAL_FILING/],
    ["known amended and withdrawn return", /KNOWN_RETURN_REVISION/],
    ["withdrawn original return", /UNQUALIFIED_ORIGINAL_FILING/],
    ["wrong filing year", /UNQUALIFIED_ORIGINAL_FILING/],
    ["changed filing inventory", /ORIGINAL_HISTORY_CHANGED/],
  ] as const)("rejects %s at a historical cutoff", (variant, message) => {
    const { original, pin, context, facts: [prior, current] } = historicalCloseout();
    const initialRead = readFiling;
    const filing = current!.original!;
    const afterCutoff = instant("2040-05-31T12:00:00.001Z");
    source = original;
    let book = current!;
    try {
      switch (variant) {
        case "same-day later custody revision":
          source = { ...original, revisionId: "v2", publishedAt: afterCutoff, knownAt: afterCutoff };
          break;
        case "withdrawn custody book":
          source = { ...original, status: "withdrawn" };
          break;
        case "wrong annual year":
          source = { ...original, year: { ...original.year, taxYear: 2025 } };
          break;
        case "annual clocks after cutoff":
          source = { ...original, year: { ...original.year, asOf: cutoffDate(laterAsOf), knownAt: cutoffDate(laterAsOf) } };
          break;
        case "same-day later filing inventory":
          book = { ...book, query: { ...book.query, dataCutoff: afterCutoff } };
          break;
        case "filing known after cutoff":
          book = { ...book, original: { ...filing, knownAt: civilDate("2040-06-01") } };
          break;
        case "known amended and withdrawn return":
          book = withdrawnAmendment(book, cutoffDate(historicalCutoff));
          break;
        case "withdrawn original return":
          book = { ...book, originalStatus: "withdrawn" };
          break;
        case "wrong filing year":
          book = { ...book, original: { ...filing, taxYear: 2025 } };
          break;
        case "changed filing inventory":
          break;
      }
      let reads = 0;
      readFiling = year => year === 2025 ? prior : variant === "changed filing inventory" && ++reads === 2
        ? { ...book, revisionInventory: { ...book.revisionInventory, completeness: "unknown" } } : book;
      expect(() => qualifyIraCloseout(pin(source!), context)).toThrow(message);
    } finally { source = undefined; readFiling = initialRead; }
  });

  it("restores the closeout pin and reobserves both publishers before release", () => {
    const { original, pin, context, facts } = historicalCloseout();
    source = original;
    filingHistory = facts;
    try {
      const portable = portableHouseholdParticipant(createIraCloseoutParticipant(pin(original)));
      const restored = restoreHouseholdParticipant(structuredClone(portable));
      expect(() => observeLifecycleCashSources([restored], context)).not.toThrow();
      filingHistory = facts.map(row => row.query.taxYear === 2026 ? { ...row, originalStatus: "withdrawn" } : row);
      expect(() => observeLifecycleCashSources([restored], context)).toThrow(/UNQUALIFIED_ORIGINAL_FILING/);
      filingHistory = facts;
      source = { ...original, revisionId: "v2" };
      expect(() => observeLifecycleCashSources([restored], context)).toThrow(/authenticated closeout book/);
    } finally { source = undefined; }
  });

  it("retains the selected year's IRA balances and excludes closed zero cash and the following year's one cent", () => {
    const { model, request, selection } = base;
    const accounts = objects(model, "Account");
    const template = accounts.find(row => row.account_id === selection.sourceAccountId)!;
    const sep = uuid(399), simple = uuid(400);
    const modelWithInventory = { ...model, objects: { ...model.objects, Account: [
      ...accounts, closedSep, laterIra, { ...template, account_id: sep, account_type: "sep_ira", opening_balance: "0.00" },
      { ...template, account_id: simple, account_type: "simple_ira", opening_balance: "25.37" },
    ] } };
    const compiler = { ...request.compiler, iraCloseoutSource: {
      scenarioId: selection.scenarioId, householdId: selection.householdId, personId: selection.personId, taxYear: 2026,
      publisherId: "synthetic-closeout", sourceId: "annual-inventory", revisionId: "1", digest: `ira-closeout-original/v1:sha256:${"a".repeat(64)}`,
    } };
    const compiled = compileHouseholdProjection(modelWithInventory, compiler);
    if (compiled.status !== "compiled") throw new Error(JSON.stringify(compiled));
    const { accounts: opening, positions } = compiled.value.reconciledOpeningState;
    expect(opening[sep]).toMatchObject({ ownerId: selection.personId, kind: "retirement", cash: money("0") });
    expect(opening[simple]).toMatchObject({ ownerId: selection.personId, kind: "retirement", cash: money("25.37") });
    expect(opening[closedSepId]).toBeUndefined();
    expect(opening[laterIraId]).toBeUndefined();
    expect(Object.values(positions).filter(position => position.accountId === sep || position.accountId === simple)).toEqual([]);
    const nonzero = { ...modelWithInventory, objects: { ...modelWithInventory.objects,
      Account: [...accounts, { ...closedSep, opening_balance: "0.01" }],
    } };
    expect(compileHouseholdProjection(nonzero, compiler)).toMatchObject({ status: "unsupported",
      diagnostics: [expect.objectContaining({ code: "INVESTMENT_ACCOUNT_HORIZON_UNSUPPORTED", entityId: closedSepId })] });
    expect(compileHouseholdProjection(modelWithInventory, { ...compiler, iraConversionSource: {
      ...selection, sourceAccountId: closedSepId, sourceFamily: "sep_ira",
    } })).toMatchObject({ status: "unsupported",
      diagnostics: [expect.objectContaining({ code: "INVESTMENT_ACCOUNT_HORIZON_UNSUPPORTED", entityId: closedSepId })] });
  });

  it.each([
    { asOf: equalCutoff, dataCutoff: equalCutoff, partiallyDeductible: false, recovered: "20.00", taxable: "80.00", carryforward: "180.00", liability: "8.00" },
    { asOf: equalCutoff, dataCutoff: equalCutoff, partiallyDeductible: true, recovered: "21.60", taxable: "78.40", carryforward: "194.39", liability: "7.12" },
    { asOf: laterAsOf, dataCutoff: historicalCutoff, partiallyDeductible: false, recovered: "20.00", taxable: "80.00", carryforward: "180.00", liability: "8.00" },
  ])("reconciles a $100 conversion, $taxable taxable and $carryforward carried forward at $dataCutoff", ({
    asOf, dataCutoff, partiallyDeductible, recovered, taxable, carryforward, liability,
  }) => {
    const { selection, book } = base;
    const run = { ...base.run, asOf, dataCutoff };
    const context = createRunContext({ ...run, baseCurrency: USD });
    const effectiveAt = civilDate("2026-06-01"), operationId = "convert:2026";
    const makeOriginal = <K extends ConversionRole>(role: K) => ({ ...book[role], scope: { ...book[role].scope, ...run, effectiveAt, operationId } });
    const originals = { custody: { ...makeOriginal("custody"), payload: { ...book.custody.payload, sourceCashBefore: money("1000"), destinationCashBefore: money("0") } },
      instruction: { ...makeOriginal("instruction"), payload: { ...book.instruction.payload, gross: money("100") } },
      permission: makeOriginal("permission"), history: makeOriginal("history") };
    const conversion = { ...selection, effectiveAt, operationId, originals: {
      custody: { ...selection.originals.custody, digest: iraConversionDigest(originals.custody) },
      instruction: { ...selection.originals.instruction, digest: iraConversionDigest(originals.instruction) },
      permission: { ...selection.originals.permission, digest: iraConversionDigest(originals.permission) },
      history: { ...selection.originals.history, digest: iraConversionDigest(originals.history) },
    } };
    const ownerId = domainId("person", selection.personId), from = domainId("account", selection.sourceAccountId);
    const to = domainId("account", selection.destinationAccountId), bank = domainId("account", "90000000-0000-4000-8000-000000000004");
    const state = createAuthoritativeState({ accounts: {
      [from]: { id: from, ownerId, kind: "retirement", cash: money(partiallyDeductible ? "976.82" : "1000") },
      [to]: { id: to, ownerId, kind: "retirement", cash: money("0") },
      [bank]: { id: bank, ownerId, kind: "checking", cash: money("50.01") },
    } });
    try {
      const yearInput = { ...annual(2026, "200", carryforward), asOf: cutoffDate(dataCutoff), knownAt: cutoffDate(dataCutoff) };
      let basisAdditions = yearInput.basisAdditions;
      if (partiallyDeductible) {
        const { contribution } = backdoorModel(12, "7.19");
        const regular = regularIraBooks.get(run.runId)!;
        const scope = { ...regular.custody.scope, ...run };
        const revised = {
          custody: { ...regular.custody, scope, payload: { ...regular.custody.payload, destinationCashBefore: money("976.82") } },
          instruction: { ...regular.instruction, scope }, permission: { ...regular.permission, scope },
          history: { ...regular.history, scope }, compensation: { ...regular.compensation, scope },
        };
        regularIraBooks.set(run.runId, revised);
        applyIraConversionAtomically(state, { ...contribution, originals: {
          custody: { ...contribution.originals.custody, digest: iraConversionDigest(revised.custody) },
          instruction: { ...contribution.originals.instruction, digest: iraConversionDigest(revised.instruction) },
          permission: { ...contribution.originals.permission, digest: iraConversionDigest(revised.permission) },
          history: { ...contribution.originals.history, digest: iraConversionDigest(revised.history) },
        }, compensationOriginal: { ...contribution.compensationOriginal, digest: iraConversionDigest(revised.compensation) } }, context);
        basisAdditions = [{ operationId: contribution.operationId, transactionId: contribution.operationId, accountId: "traditional",
          effectiveAt: contribution.effectiveAt, amount: money("15.99"), kind: "qualified_nondeductible_regular_contribution",
          source: annualEvidence("synthetic-basis-addition", 2026, "traditional") }];
        expect(state.contributions?.[contribution.operationId]?.eligibleDeduction).toEqual(money("7.19"));
      }
      conversionBooks.set(run.runId, originals);
      applyIraConversionAtomically(state, conversion, context);
      const replacements = { person: selection.personId, traditional: from, roth: to, "closed-sep": closedSepId, "tx:2026": operationId, "US:synthetic": "US" };
      const year = replaceFields({ ...yearInput, basisAdditions, closeout: { ...yearInput.closeout!,
        basisAdditionOperationIds: basisAdditions.map(addition => addition.operationId) } }, replacements);
      const bookAtCutoff = filingBook(dataCutoff, carryforward);
      filingHistory = replaceFields(dataCutoff === historicalCutoff
        ? [bookAtCutoff[0]!, withdrawnAmendment(bookAtCutoff[1]!, civilDate("2040-06-01"))]
        : bookAtCutoff, replacements);
      source = { publisherId: "synthetic-verified-custody-closeout", sourceId: "2026-ira-closeout", revisionId: "v1",
        householdId: selection.householdId, run, publishedAt: instant("2027-04-01T00:00:00.000Z"), knownAt: instant("2027-04-01T00:00:00.000Z"), status: "active", year };
      const closeout = { scenarioId: selection.scenarioId, householdId: selection.householdId, personId: selection.personId,
        taxYear: 2026, publisherId: source.publisherId, sourceId: source.sourceId, revisionId: source.revisionId, digest: iraCloseoutDigest(source) };
      const model = { ...base.model, objects: { ...base.model.objects, Account: [...objects(base.model, "Account"), closedSep, laterIra] } };
      const participant = createHouseholdIraCloseoutParticipant(model, closeout, context);
      const opening = { state, primitiveState: createPrimitiveRuntimeStateStore() };
      const period = { start: instant("2026-12-01T00:00:00.000Z"), end: run.simulationEnd };
      const operation = participant.prepare(context, period, opening).operations[0]!;
      const actual = operation.execute(opening, new Map());
      const [tax] = actual.facts.taxEconomics!;
      expect(tax?.income.traditionalDistributions).toEqual(money("100"));
      expect(tax?.income.traditionalDistributionBasisRecovered).toEqual(money(recovered));
      expect(tax?.iraCloseout?.remainingBasis).toEqual(money(carryforward));
      expect(tax?.iraCloseout?.conversionVintages).toEqual([{ transactionId: operationId, effectiveAt,
        sourceAccountId: from, destinationAccountId: to, taxablePrincipal: money(taxable), nontaxablePrincipal: money(recovered),
      }]);
      expect(tax?.income.traditionalDistributions.minus(tax.income.traditionalDistributionBasisRecovered)).toEqual(money(taxable));
      const law = taxRule(19, { jurisdiction: "US:FEDERAL", effectiveFrom: instant("2026-01-01T00:00:00.000Z"), effectiveUntil: run.simulationEnd });
      const taxOwner = createHouseholdTaxParticipant({ catalog: [{ ...law, income: { ...law.income!, standardDeduction: money("0") } }],
        ownerId: domainId("household", selection.householdId), filingStatus: "single", incomes: [], eligibility: [], diagnostics: [], payments: [],
        fundingPolicy: createFundingPolicy({ id: fundingPolicyId("ira-closeout-test"), orderedSources: [{ kind: "cash_account", accountId: bank }],
          allowPartial: false, insufficientFundsBehavior: "unfunded" }), refundAccountId: bank,
      });
      const taxationInput = { ...opening, state: createAuthoritativeState(state), runtime: taxOwner.observe!(operation.descriptor, actual.facts, {}) };
      const accrue = taxOwner.prepare(context, period, taxationInput, [operation.descriptor]).operations[0]!;
      const accrued = accrue.execute(taxationInput, new Map());
      expect(accrued.state.liabilities[taxBalanceIds("US:FEDERAL", "2026").liabilityId]?.balance).toEqual(money(liability));
      expect(accrued.state.accounts[bank]!.cash).toEqual(state.accounts[bank]!.cash);
      const stale = createAuthoritativeState(state);
      stale.accounts[from]!.cash = money("899.99");
      expect(() => operation.execute({ ...opening, state: stale }, new Map())).toThrow(/year-end value/);
      const original = source;
      source = { ...original, revisionId: "missing-closed-sep", year: { ...year,
        accounts: year.accounts.filter(account => account.accountId !== closedSepId),
        closeout: { ...year.closeout!, eligibleAccountIds: year.closeout!.eligibleAccountIds.filter(id => id !== closedSepId) },
      } };
      expect(() => createHouseholdIraCloseoutParticipant(model, { ...closeout, revisionId: source!.revisionId, digest: iraCloseoutDigest(source!) }, context))
        .toThrow(/must include the selected owner's eligible canonical accounts/);
      const otherRoth = domainId("account", "90000000-0000-4000-8000-000000000005");
      const firstRoth = year.accounts.find(account => account.accountId === to)!;
      source = { ...original, revisionId: "different-roth-original", year: { ...year,
        accounts: [...year.accounts, { ...firstRoth, accountId: otherRoth,
          source: { ...firstRoth.source, sourceId: "other-roth-custody", accountId: otherRoth },
        }],
        requests: year.requests.map(request => ({ ...request, destinationAccountId: otherRoth })),
      } };
      const wrongDestination = createIraCloseoutParticipant({ scenarioId: selection.scenarioId, householdId: selection.householdId,
        personId: selection.personId, taxYear: 2026, publisherId: source.publisherId, sourceId: source.sourceId,
        revisionId: source.revisionId, digest: iraCloseoutDigest(source) });
      const altered = wrongDestination.prepare(context, period, opening).operations[0]!;
      expect(() => altered.execute(opening, new Map())).toThrow(/Roth destination of the committed journal/);
      source = { ...original, status: "withdrawn" };
      expect(() => operation.execute(opening, new Map())).toThrow(/authenticated closeout book/);
    } finally { source = undefined; regularIraBankBooks.delete(run.runId); regularIraBooks.delete(run.runId); conversionBooks.delete(run.runId); }
  });
});
