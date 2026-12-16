import { describe, expect, it } from "vitest";
import { domainId } from "../../../../src/identity/index.js";
import { createAuthoritativeState } from "../../../../src/state/index.js";
import { civilDate, instant, utcMonthlyPeriods } from "../../../../src/time/index.js";
import { decimal, money, USD } from "../../../../src/values/index.js";
import { createPrimitiveRuntimeStateStore } from "../../../../src/simulation/period.js";
import { canonicalSerialize, createRunContext, runId, scenarioId } from "../../../../src/simulation/run.js";
import { compileHouseholdKernel, runHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as runReference } from "../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { restoreHouseholdParticipant } from "../../../../src/simulation/r3/participantCodec.js";
import { createConsumerCardOriginalParticipant, type ConsumerCardCycleOriginal, type ConsumerCardPaymentOriginal }
  from "../../../../src/simulation/d2/integration/b1Shared/cardOriginal.js";
import { registerConsumerDebtPublisher } from "../../../../src/simulation/d2/integration/b1Shared/originals.js";
import { legacyConsumerCardOriginalCodec, type ConsumerDebtOriginalQuery, type ConsumerDebtSourceBinding } from "../../../../src/simulation/d2/integration/b1Shared/references.js";
import type { CardPosting, IssuerSource } from "../../../../src/simulation/d2/debt/revolving/index.js";

const day = civilDate;
const at = (date: string) => instant(`${date}T14:00:00.000Z`);
const boundary = (date: string) => instant(`${date}T00:00:00.000Z`);
const uuid = (suffix: number) => `149c0000-0000-4000-8000-${String(suffix).padStart(12, "0")}`;
const person = domainId("person", uuid(1));
const household = domainId("household", uuid(2));
const bank = domainId("account", uuid(3));
const liability = domainId("liability", uuid(4));
const externalCard = "issuer-card-account";
const cycle = { start: day("2026-01-01"), endExclusive: day("2026-02-01") };
const source: IssuerSource = { issuerId: "synthetic-card-publisher", cardAccountId: externalCard, personId: person,
  start: cycle.start, endExclusive: day("2026-03-01"), ruleSnapshotId: "issuer:ordinary-card/v1", jurisdiction: "US-test",
  ruleFamily: "synthetic_card_statement", sourcePublication: "Synthetic original card and account fixture",
  projectionStatus: "verified", asOf: day("2026-02-05"), version: "1" };
const cycleOriginal: ConsumerCardCycleOriginal = { version: "b1-card-cycle-document/v1", statement: {
  instrumentFamily: "credit_card", householdId: household, personId: person, issuerId: source.issuerId, cardAccountId: externalCard,
  currency: USD, statementId: "first-cycle", cycle, statementDate: day("2026-02-01"), dueDate: day("2026-02-20"),
  statementSource: source, openingPrincipal: money("1000"), openingBasis: "principal_only_no_unpaid_charges",
  statementPrincipal: money("1000"), statementInterest: money("20"), statementFees: money("0"), statementTotal: money("1020"),
  balanceBasis: "principal_plus_itemized_charges", interestPolicy: "issuer_statement_quote", transactions: [],
  charges: [{ kind: "interest", postingId: "january-interest", effectiveAt: day("2026-01-31"), sequence: 0, amount: money("20"),
    source, recognition: "propose_expense" }], postingPolicy: { convention: "posted_date_end_exclusive", completeCycleActivity: true, source },
  minimum: { kind: "issuer_quote", amount: money("20"), source },
}, postingInstants: [{ postingId: "january-interest", effectiveAt: at("2026-01-31") }] };

describe("source-owned card recognition and selected charge service", () => {
  it("keeps monthly original reads and canonical claim and journal growth bounded", () => {
    const sample = (months: 1 | 12 | 24, legacy: boolean) => {
      const start = boundary("2026-01-01"), periods = utcMonthlyPeriods(start, months), end = periods.at(-1)!.end;
      const run = { runId: runId(uuid(100 + months)), scenarioId: scenarioId(uuid(6)), asOf: end, dataCutoff: end,
        simulationStart: start, simulationEnd: end };
      const binding: ConsumerDebtSourceBinding = { version: "b1-debt-source/v1", family: "credit_card", liabilityId: liability,
        householdId: household, personId: person, legalOwnerId: person, bankAccountId: bank, scenarioId: run.scenarioId,
        issuerId: source.issuerId, issuerAccountId: externalCard, issuer: { publisherId: `growth-issuer-${legacy}-${months}`, locator: "cycle", revisionId: "1" },
        bank: { publisherId: `growth-bank-${months}`, locator: "permission", revisionId: "1" } };
      const documents = new Map(periods.map((period, index) => {
        const statement = { ...cycleOriginal.statement };
        const start = day(period.start.slice(0, 10)), end = day(period.end.slice(0, 10));
        const postingId = `growth-interest-${index}`, openingInterest = money("20").times(decimal(String(index)));
        const interest = openingInterest.plus(money("20"));
        const actorSource = { ...source, start, endExclusive: day("2030-01-01"), asOf: end };
        const original: ConsumerCardCycleOriginal = { version: "b1-card-cycle-document/v1", statement: { ...statement,
          cycle: { start, endExclusive: end }, statementDate: end, dueDate: day(`${end.slice(0, 7)}-20`),
          statementId: `growth-statement-${index}`, openingBasis: "principal_and_unpaid_charges/v1", openingCharges: { interest: openingInterest, fees: money("0") },
          statementInterest: interest, statementTotal: money("1000").plus(interest), statementSource: actorSource,
          minimum: { ...statement.minimum, source: actorSource }, postingPolicy: { ...statement.postingPolicy, source: actorSource },
          charges: [{ ...statement.charges[0]!, source: actorSource, postingId, effectiveAt: start }],
        }, postingInstants: [{ postingId, effectiveAt: at(start) }] };
        return [period.start.slice(0, 7), original] as const;
      }));
      let reads = 0;
      const cycleReads = new Map<string, number>();
      let paymentReads = 0;
      registerConsumerDebtPublisher({ kind: "issuer", publisherId: binding.issuer.publisherId, read: query => {
        reads++;
        if (query.issuerPurpose !== undefined) { paymentReads++; return undefined; }
        const month = query.eventAt.slice(0, 7);
        cycleReads.set(month, (cycleReads.get(month) ?? 0) + 1);
        const original = documents.get(month);
        if (!original) return undefined;
        const observedAt = boundary(original.statement.statementDate);
        return { version: "b1-debt-original-inventory/v1", query, kind: "issuer", checkedAt: end, completeThrough: end,
          completeness: "complete", revisions: [{ status: "active", revisionId: "1", publishedAt: observedAt,
            knownAt: observedAt, effectiveFrom: start, effectiveUntil: end, original }] };
      } });
      const state = createAuthoritativeState({ accounts: { [bank]: { id: bank, ownerId: person, kind: "checking", cash: money("100") } },
        liabilities: { [liability]: { id: liability, balance: money("1000") } } });
      const economicInputs = { bindings: [binding], run };
      const participant = legacy ? restoreHouseholdParticipant({ id: "b1_card_original", version: "1",
        codec: legacyConsumerCardOriginalCodec, economicInputs }) : createConsumerCardOriginalParticipant(economicInputs);
      const kernel = compileHouseholdKernel({ reconciledOpeningState: state, reconciledPrimitiveState: createPrimitiveRuntimeStateStore(),
        scenarioIdentity: run.scenarioId, executionMonths: months, scenarioBindings: {}, participants: [participant] }, start);
      const result = runHouseholdKernel({ kernel, runContext: createRunContext({ ...run, baseCurrency: USD }) });
      expect(result.periods).toHaveLength(months);
      expect(Object.keys(result.state.obligations)).toHaveLength(months);
      expect(Object.keys(result.state.d2PostedTransactions ?? {})).toHaveLength(months);
      const balance = result.state.liabilities[liability]!.balance.amount.toString();
      expect(balance).toBe({ 1: "1020", 12: "1240", 24: "1480" }[months]);
      const minimums = result.periods.flatMap(period => period.issuerCardMinimums ?? []);
      expect(minimums.filter(row => row.stage === "statement")).toHaveLength(legacy ? 0 : months);
      expect(minimums.filter(row => row.stage === "due")).toHaveLength(legacy ? 0 : months - 1);
      const bytes = new TextEncoder().encode(canonicalSerialize({ archive: result.state.d2PostedTransactions, periods: result.periods })).byteLength;
      return { reads, bytes, cycleReads, paymentReads };
    };
    const months = [1, 12, 24] as const;
    const controls = months.map(count => sample(count, true));
    const sizes = months.map((count, index) => {
      const legacy = controls[index]!;
      const current = sample(count, false);
      expect(current.paymentReads).toBe(legacy.paymentReads);
      expect([...current.cycleReads.keys()]).toEqual([...legacy.cycleReads.keys()]);
      for (const [offset, [month, reads]] of [...current.cycleReads].entries()) {
        // A due fact reads its own statement at dispatch. Allow its commit and
        // terminal rechecks as distinct phases, with no extra read for the last
        // statement because its due date falls outside the half-open horizon.
        expect(reads - legacy.cycleReads.get(month)!).toBeLessThanOrEqual(offset < count - 1 ? 3 : 0);
      }
      expect(current.reads).toBeLessThanOrEqual(legacy.reads + 3 * (count - 1));
      return current;
    });
    for (const field of ["reads", "bytes"] as const)
      expect(controls[1]![field]).toBeLessThan(controls[0]![field] * 18);
    for (const field of ["reads", "bytes"] as const) {
      expect(sizes[1]![field]).toBeGreaterThan(sizes[0]![field]);
      expect(sizes[2]![field]).toBeGreaterThan(sizes[1]![field]);
      expect(sizes[2]![field]).toBeLessThan(sizes[1]![field] * 2.3);
      expect(controls[2]![field]).toBeLessThan(controls[1]![field] * 2.3);
    }
  });

  it.each([
    ["missing issuer payment", null, "100", "1020", "100", "20"],
    ["nonpartial shortfall", "20", "19.99", "1020", "19.99", "20"],
    ["authorized below minimum", "10", "100", "1010", "90", "10"],
    ["principal-only below minimum", "10", "100", "1010", "90", "20"],
    ["authorized full service", "20", "100", "1000", "80", "0"],
    ["BANK original changed during selection in optimized detail", "20", "100", "1020", "100", "20"],
    ["BANK original withdrawn during selection in optimized summary", "20", "100", "1020", "100", "20"],
    ["BANK original changed during selection in reference", "20", "100", "1020", "100", "20"],
    ["boundary carry after full service", "20", "100", "1000", "80", "0"],
    ["linked purchase and refund", null, "100", "1070", "100", "0"],
    ["cross-cycle refund to exact original", null, "100", "1000", "100", "0"],
    ["cross-cycle refund beyond original", null, "100", "1070", "100", "0"],
  ] as const)("reconciles the original and actual funding for %s", (name, paid, cash, debt, remainingCash, outstanding) => {
    const crossCycle = name.startsWith("cross-cycle");
    const overRefund = name === "cross-cycle refund beyond original";
    const refundCase = name === "linked purchase and refund" || crossCycle;
    const boundaryPayment = name === "boundary carry after full service";
    const principalOnly = name === "principal-only below minimum";
    const changeBank = name.startsWith("BANK original ");
    const withdrawBank = name.includes("withdrawn");
    const issuerCycle: ConsumerCardCycleOriginal = refundCase ? { ...cycleOriginal, statement: { ...cycleOriginal.statement,
      statementPrincipal: money("1070"), statementInterest: money("0"), statementTotal: money("1070"), charges: [],
      transactions: [{ kind: "purchase", postingId: "purchase-100", effectiveAt: day("2026-01-12"), sequence: 0, amount: money("100"),
        recognition: "propose_expense", source }, { kind: "refund", postingId: "refund-30", effectiveAt: day("2026-01-18"), sequence: 0,
        amount: money("30"), recognition: "propose_expense", originalPurchasePostingId: "purchase-100", source }],
    }, postingInstants: [{ postingId: "purchase-100", effectiveAt: at("2026-01-12") }, { postingId: "refund-30", effectiveAt: at("2026-01-18") }] } : cycleOriginal;
    const run = { runId: runId(uuid(5)), scenarioId: scenarioId(uuid(6)),
      simulationStart: boundary(cycle.start), simulationEnd: boundary("2026-03-01"),
      asOf: at("2026-03-01"), dataCutoff: at("2026-03-01") };
    const binding: ConsumerDebtSourceBinding = { version: "b1-debt-source/v1", family: "credit_card", liabilityId: liability,
      householdId: household, personId: person, legalOwnerId: person, bankAccountId: bank, scenarioId: run.scenarioId,
      issuerId: source.issuerId, issuerAccountId: externalCard,
      issuer: { publisherId: `registered-card:${name}`, locator: "card/cycles", revisionId: "1" },
      serviceIssuer: { publisherId: `registered-card:${name}`, locator: "card/payments", revisionId: "2" },
      bank: { publisherId: `registered-bank:${name}`, locator: "bank/card-debits", revisionId: "1" } };
    const effectiveAt = boundaryPayment ? boundary("2026-02-01") : at("2026-02-12");
    const paymentDay = day(effectiveAt.slice(0, 10));
    const successorSource = { ...source, start: day("2026-02-01"), endExclusive: day("2026-04-01"), asOf: day("2026-03-01") };
    const successor: ConsumerCardCycleOriginal | undefined = boundaryPayment || crossCycle ? {
      version: "b1-card-cycle-document/v1", postingInstants: [], statement: { ...cycleOriginal.statement,
        statementId: "second-cycle", cycle: { start: day("2026-02-01"), endExclusive: day("2026-03-01") },
        statementDate: day("2026-03-01"), dueDate: day("2026-03-20"), statementSource: successorSource,
        statementInterest: money("0"), statementTotal: money("1000"), charges: [],
        minimum: { kind: "issuer_quote", amount: money("0"), source: successorSource },
        postingPolicy: { ...cycleOriginal.statement.postingPolicy, source: successorSource },
      },
    } : undefined;
    const refund = overRefund ? "71" : "70";
    const earlierPurchase: CardPosting = { kind: "purchase", postingId: "rolled-back-purchase", effectiveAt: day("2026-02-07"),
      sequence: 0, amount: money("5"), recognition: "propose_expense", source: successorSource };
    const secondCycle = !crossCycle || successor === undefined ? successor : {
      ...successor, postingInstants: [...(overRefund ? [{ postingId: earlierPurchase.postingId, effectiveAt: at("2026-02-07") }] : []),
        { postingId: "february-refund", effectiveAt: at("2026-02-08") }],
      statement: { ...successor.statement, openingPrincipal: money("1070"), statementPrincipal: money(overRefund ? "1004" : "1000"),
        statementTotal: money(overRefund ? "1004" : "1000"), transactions: [...(overRefund ? [earlierPurchase] : []), {
          kind: "refund" as const, postingId: "february-refund", effectiveAt: day("2026-02-08"), sequence: 0,
          amount: money(refund), recognition: "propose_expense" as const, originalPurchasePostingId: "purchase-100", source: successorSource,
        }] },
    };
    const payment: ConsumerCardPaymentOriginal | undefined = paid === null ? undefined : {
      version: "b1-card-payment-document/v1", statementEventAt: at("2026-01-31"), statementId: "first-cycle", effectiveAt,
      issuerAuthorizationId: "issuer-allocation-1", payment: { operationId: "payment", sourceAccountId: bank, payerId: person,
        effectiveAt: paymentDay, funding: { kind: "requested", amount: money(paid) },
        balanceConvention: "statement_only_no_intervening_activity", source },
      allocationPolicy: { kind: "issuer_order", order: principalOnly ? ["principal", "interest", "fees"] : ["interest", "fees", "principal"], source },
      authorizedAllocation: { principal: money(principalOnly ? paid : "0"), interest: money(principalOnly ? "0" : paid), fees: money("0") },
    };
    const revision = { status: "active" as const, revisionId: "1", publishedAt: at("2026-02-05"), knownAt: at("2026-02-05"),
      effectiveFrom: run.simulationStart, effectiveUntil: run.simulationEnd };
    registerConsumerDebtPublisher({ kind: "issuer", publisherId: binding.issuer.publisherId, read: query => {
      const original = query.issuerPurpose === "card_payment" ? (query.eventAt >= boundary("2026-02-01") ? payment : undefined)
        : query.eventAt < boundary("2026-02-01") ? issuerCycle : secondCycle;
      return original === undefined ? undefined : { version: "b1-debt-original-inventory/v1", query, kind: "issuer",
        checkedAt: run.asOf, completeThrough: run.dataCutoff, completeness: "complete", revisions: [{ ...revision,
          ...(original === secondCycle ? { publishedAt: boundary("2026-03-01"), knownAt: boundary("2026-03-01") } : {}),
          revisionId: query.issuerPurpose === "card_payment" ? "2" : "1", original }] };
    } });
    let stableAbsenceControl = changeBank;
    const bankReads: { query: ConsumerDebtOriginalQuery; answer: string }[] = [];
    if (paid !== null) registerConsumerDebtPublisher({ kind: "bank", publisherId: binding.bank.publisherId, read: query => {
      if (stableAbsenceControl) return undefined;
      const changed = changeBank && bankReads.length !== 0;
      const authorizationId = changed ? "changed-bank-payment" : "bank-payment";
      if (changeBank) bankReads.push({ query, answer: changed && withdrawBank ? "unavailable" : authorizationId });
      if (changed && withdrawBank) return undefined;
      return { version: "b1-debt-original-inventory/v1", kind: "bank", query, checkedAt: run.asOf, completeThrough: run.dataCutoff,
        completeness: "complete", revisions: [{ ...revision, original: { householdId: household, personId: person, accountId: bank,
          accountOwnerId: person, accountKind: "checking", authorization: {
            authorizationId, direction: "debit", eventId: "payment", eventAt: effectiveAt, amount: money(paid),
          } } }] };
    } });
    const context = createRunContext({ ...run, baseCurrency: USD });
    const opening = createAuthoritativeState({ accounts: { [bank]: { id: bank, kind: "checking", ownerId: person, cash: money(cash) } },
      liabilities: { [liability]: { id: liability, balance: money("1000") } } });
    const executable = { reconciledOpeningState: opening, reconciledPrimitiveState: createPrimitiveRuntimeStateStore(),
      scenarioIdentity: run.scenarioId, executionMonths: 2, scenarioBindings: {}, participants: [createConsumerCardOriginalParticipant({ bindings: [binding], run })] };
    const kernel = compileHouseholdKernel(executable, run.simulationStart);
    if (changeBank) {
      const execute = () => name.endsWith("reference") ? runReference({ compiled: executable, runContext: context })
        : withdrawBank ? runHouseholdKernel({ kernel, runContext: context }) : runHouseholdKernel({ kernel, runContext: context, resultTier: "detail" });
      const control = execute();
      expect(control.periods).toHaveLength(2);
      stableAbsenceControl = false;
      const result = execute();
      expect(bankReads.slice(0, 2).map(read => read.answer)).toEqual(["bank-payment", withdrawBank ? "unavailable" : "changed-bank-payment"]);
      expect(bankReads[0]!.query).toEqual(bankReads[1]!.query);
      expect(bankReads[0]!.query.bankEvent).toEqual({ eventId: "payment", direction: "debit" });
      expect(result.periods).toHaveLength(1);
      expect(result.reachedThrough).toBe(boundary("2026-02-01"));
      expect(result.stoppedAt).toBe(boundary("2026-02-01"));
      expect(result.runMetadata.inputFingerprint).toBe(control.runMetadata.inputFingerprint);
      expect(result.diagnostics).toContainEqual(expect.objectContaining({
        severity: "error", code: "B1_DEBT_ORIGINAL_CHANGED", entityType: "consumer_debt_original",
        message: "Source original changed during execution or since replay admission",
      }));
      expect(result.periods[0]).toEqual(control.periods[0]);
      expect(canonicalSerialize(result.state)).toBe(canonicalSerialize(control.state));
      expect(canonicalSerialize(result.primitiveState)).toBe(canonicalSerialize(control.primitiveState));
      expect(result.state.liabilities[liability]?.balance).toEqual(money("1020"));
      expect(result.state.accounts[bank]?.cash).toEqual(money("100"));
      expect(result.periods[0]!.statements.expenses).toEqual(money("20"));
      expect(result.state.identities.settlementIds).toEqual([]);
      expect(Object.values(result.state.obligations)).toEqual([expect.objectContaining({
        originalAmount: money("20"), outstandingAmount: money("20"), settlementIds: [],
      })]);
      const postings = Object.values(result.state.d2PostedTransactions ?? {});
      expect(postings).toHaveLength(1);
      expect(postings[0]!.registration).toMatchObject({ kind: "consumer_debt_original", role: "original" });
      expect(postings[0]!.transaction.legs.map(leg => [leg.type, leg.posting, leg.amount.amount.toString()])).toEqual([
        ["expense", "debit", "20"], ["liability", "credit", "20"],
      ]);
      return;
    }
    const optimized = runHouseholdKernel({ kernel, runContext: context, resultTier: "detail" });
    const reference = runReference({ compiled: executable, runContext: context });
    expect(optimized.periods).toHaveLength(overRefund ? 1 : 2);
    expect(optimized.periods.map(period => period.statements.expenses.amount.toString())).toEqual(overRefund ? ["70"]
      : [refundCase ? "70" : "20", crossCycle ? "-70" : "0"]);
    expect(optimized.periods.every(period => period.statements.income.isZero())).toBe(true);
    expect(optimized.periods.at(-1)!.netWorth.amount.toString()).toBe(money(cash).minus(money(crossCycle && !overRefund ? "1000" : refundCase ? "1070" : "1020")).amount.toString());
    expect(optimized.state.liabilities[liability]!.balance.amount.toString()).toBe(debt);
    expect(optimized.state.accounts[bank]!.cash.amount.toString()).toBe(remainingCash);
    expect(Object.values(optimized.state.obligations).map(claim => claim.outstandingAmount.amount.toString())).toEqual(refundCase ? [] : [outstanding]);
    expect(optimized.state.identities.settlementIds).toHaveLength(outstanding === "20" && !principalOnly || refundCase ? 0 : 1);
    if (principalOnly) expect(optimized.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "B1_CARD_S7_INCOMPLETE", message: "Issuer minimum unpaid amount is 10 USD." }),
    ]));
    if (overRefund) {
      expect(optimized.diagnostics).toEqual(expect.arrayContaining([
        expect.objectContaining({ message: "Card refund exceeds the unreversed original expense" }),
      ]));
      expect(Object.keys(optimized.state.d2PostedTransactions ?? {})).toHaveLength(2);
      expect(optimized.state.identities.recognitionIds).toHaveLength(2);
    }
    if (refundCase) expect(optimized.periods[0]!.transactions[1]!.legs.map(leg => [leg.type, leg.posting, leg.amount.amount.toString()]))
      .toEqual([["expense", "credit", "30"], ["liability", "debit", "30"]]);
    expect(reference.state).toEqual(optimized.state);
    expect(reference.periods.map(period => period.statements)).toEqual(optimized.periods.map(period => period.statements));
    if (!refundCase) {
      const credited = name === "authorized below minimum" || principalOnly ? "10" :
        name === "authorized full service" || boundaryPayment ? "20" : "0";
      const unpaid = credited === "20" ? "0" : credited === "10" ? "10" : "20";
      const expected = { liabilityId: liability, statementId: "first-cycle", dueDate: "2026-02-20",
        required: money("20"), credited: money(credited), unpaid: money(unpaid) };
      const evidence = optimized.periods[1]!.issuerCardMinimums;
      const row = evidence?.filter(item => item.stage === "due");
      expect(row).toEqual([expect.objectContaining(expected)]);
      expect(row![0]!.paymentTransactionIds).toHaveLength(credited === "0" ? 0 : 1);
      expect(reference.periods[1]!.issuerCardMinimums).toEqual(evidence);
      expect(runHouseholdKernel({ kernel, runContext: context }).periods[1]!.issuerCardMinimums).toEqual(evidence);
    }
  });
});
