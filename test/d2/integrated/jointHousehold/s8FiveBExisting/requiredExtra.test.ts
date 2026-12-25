import { expect, it } from "vitest";
import { createFundingPolicy, fundingPolicyId } from "../../../../../src/funding/index.js";
import { domainId } from "../../../../../src/identity/index.js";
import { registerFixedLoanOriginalProvider, type FixedLoanContractOriginal, type FixedLoanPaymentOriginal }
  from "../../../../../src/simulation/d2/integration/fixedLoanOriginalBridge/source.js";
import { compileHouseholdKernel, runCompiledHouseholdProjection } from "../../../../../src/simulation/householdExecution.js";
import { runCompiledHouseholdProjection as reference } from "../../../../../src/simulation/r3/referenceHouseholdExecution.js";
import { canonicalSerialize } from "../../../../../src/simulation/run.js";
import type { FixedAmortizingLoan } from "../../../../../src/simulation/verticalSlice4.js";
import { createAuthoritativeState } from "../../../../../src/state/index.js";
import { money, Rate, rateConvention, RoundingPolicy, USD } from "../../../../../src/values/index.js";
import { uuid } from "../../medicareBank/scenario.js";
import { at, family } from "./household.js";
import { scenario } from "./scenario.js";

it.each([
  ["100.37", "99.63", "702.31", true, true],
  ["100.36", "100.00", "702.67", true, false],
  ["99.99", "200.00", "802.30", false, false],
] as const)("settles required principal before optional extra with $%s cash and a later pension", (cash, principal, final, required, extra) => {
  const f = scenario(`required-extra-${cash}`, uuid(8980), { treasury: false, ssa: false });
  const { executable } = f.compile();
  const { runContext } = f;
  const installmentAt = at("2026-01-10");
  const account = family.checking;
  const route = f.bank.route("cedar-auto-service", family.worker, account, "debit");
  const liabilityId = domainId("liability", uuid(8981)), interestId = domainId("liability", uuid(8982));
  const extraId = domainId("extra-principal-payment", uuid(8983));
  const fundingPolicy = createFundingPolicy({ id: fundingPolicyId("cedar-auto-primary"),
    orderedSources: [{ kind: "cash_account", accountId: account }], allowPartial: false, insufficientFundsBehavior: "unfunded" });
  const source = { version: "fixed-loan-original-reference/v1" as const, publisherId: `cedar-auto:${cash}`,
    lenderId: "cedar-credit-union", lenderAccountId: "cedar-auto-note", contractSourceId: "cedar-auto-contract" };
  const primitive = (n: number) => domainId("primitive-instance", uuid(n));
  const loan: FixedAmortizingLoan = {
    id: domainId("loan-contract", uuid(8984)), ownerId: family.worker, debtFamily: "auto",
    principalLiabilityId: liabilityId, interestPayableLiabilityId: interestId, originalPrincipal: money("200"),
    annualRate: Rate.fromDecimal("0", rateConvention.nominalAnnual(12)), totalPayments: 2,
    paymentSchedule: { kind: "utc_monthly", anchor: installmentAt, invalidDayPolicy: "skip" },
    fundingPolicy, settlementPriority: 0, rateType: "fixed", paymentFrequency: "monthly",
    interestConvention: "nominal_annual_12", amortization: "fully_amortizing", paymentResetPolicy: "fixed_no_recast",
    interestCapitalization: "none", partialPaymentPolicy: "all_or_nothing",
    postingRounding: RoundingPolicy.currency(2, "half_up"), primitiveIds: { schedule: primitive(8985), amortization: primitive(8986), accrual: primitive(8987) },
    originalSource: source, extraPrincipalPayments: [{ id: extraId, amount: money("0.37"), scheduledAt: installmentAt,
      fundingPolicy, primitiveInstanceId: primitive(8988) }],
  };
  const contract: FixedLoanContractOriginal = { reference: source, householdId: family.household, borrowerId: family.worker,
    loanId: loan.id, legalOwnerId: family.worker, principalLiabilityId: liabilityId, interestPayableLiabilityId: interestId,
    debtFamily: "auto", originalPrincipal: money("200"), annualRate: loan.annualRate, totalPayments: 2, paymentSchedule: loan.paymentSchedule };
  const payment: FixedLoanPaymentOriginal = { sourceId: "cedar-auto-january-original", contractSourceId: source.contractSourceId,
    eventAt: installmentAt, taxYear: 2026, contractualPayment: money("100"), currentInterest: money("0"),
    interestDue: money("0"), principalDue: money("100"), bank: { ...route, accountId: account },
    extra: { instructionId: extraId, authorizedAmount: money("0.37") },
  };
  const revision = { status: "active" as const, publishedAt: at("2025-12-12"), knownAt: at("2025-12-12"),
    effectiveFrom: runContext.simulationStart, effectiveUntil: runContext.simulationEnd };
  registerFixedLoanOriginalProvider({ publisherId: source.publisherId, readOriginals: query =>
    query.eventAt === installmentAt && query.runId === runContext.runId && query.scenarioId === runContext.scenarioId &&
    query.asOf === runContext.asOf && query.dataCutoff === runContext.dataCutoff
      ? { version: "fixed-loan-original-inventory/v1", query, checkedAt: query.asOf,
        completeThrough: query.dataCutoff, completeness: "complete",
        contractHistory: [{ ...revision, revisionId: "cedar-auto-term-1", original: contract }],
        paymentHistory: [{ ...revision, revisionId: "cedar-auto-service-1", original: payment }] } : undefined,
  });
  const base = executable.reconciledOpeningState;
  const opening = createAuthoritativeState({ ...base,
    accounts: { ...base.accounts, [account]: { ...base.accounts[account]!, cash: money(cash) } },
    liabilities: { ...base.liabilities,
      [liabilityId]: { id: liabilityId, balance: money("200") }, [interestId]: { id: interestId, balance: money("0") },
    },
  });
  const kernel = compileHouseholdKernel({ ...executable, reconciledOpeningState: opening,
    liabilityInput: { householdId: family.household, ownerId: family.worker, baseCurrency: USD, loans: [loan] },
  }, runContext.simulationStart);
  const input = { compiled: kernel.executable, runContext };
  const actual = runCompiledHouseholdProjection(input), frozen = reference(input);
  expect(actual.reachedThrough, canonicalSerialize(actual.diagnostics)).toBe(runContext.simulationEnd);
  expect(canonicalSerialize(frozen.state)).toBe(canonicalSerialize(actual.state));
  expect(actual.state.liabilities[liabilityId]?.balance).toEqual(money(principal));
  expect(actual.state.accounts[account]?.cash).toEqual(money(final));
  expect(actual.state.accounts[family.personal]?.cash).toEqual(money("42.06"));
  const debits = actual.periods[0]!.transactions.flatMap(tx => tx.legs.flatMap(leg =>
    leg.type === "cash" && leg.posting === "credit"
      ? [{ type: tx.type, date: tx.date, accountId: leg.accountId, amount: leg.amount }]
      : []));
  const expected = [
    ...(required ? [{ type: "auto_loan_principal_payment", date: installmentAt, accountId: account, amount: money("100") }] : []),
    ...(extra ? [{ type: "auto_loan_extra_principal", date: installmentAt, accountId: account, amount: money("0.37") }] : []),
  ];
  expect(debits).toHaveLength(expected.length);
  for (const row of expected) expect(debits).toContainEqual(row);

  // With $100.36 at the debit instant either operation fits by itself, but
  // funding the $0.37 extra first would leave the mandatory claim unpaid.
  const dueId = `obligation:auto_loan-principal:${loan.id}:${installmentAt}`;
  expect(actual.state.obligations[dueId]).toMatchObject({ economicOwnerId: family.worker, balanceEntityId: liabilityId,
    originalAmount: money("100"), outstandingAmount: money(required ? "0" : "100"),
    settlementIds: required ? [`settlement:${dueId}:${installmentAt}`] : [] });
  const extraClaim = actual.state.obligations[`right:extra-principal:${extraId}:${installmentAt}`];
  if (extra) expect(extraClaim).toMatchObject({ originalAmount: money("0.37"), outstandingAmount: money("0"),
    settlementIds: [`settlement:right:extra-principal:${extraId}:${installmentAt}`] });
  else expect(extraClaim).toBeUndefined();
}, 30_000);
