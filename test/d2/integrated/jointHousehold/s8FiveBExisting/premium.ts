import { createAccountingTransaction } from "../../../../../src/accounting/index.js";
import { compileHouseholdCashFlow } from "../../../../../src/application/compiler/cashFlow.js";
import { aftertaxPremiumOriginalDigest, registerAftertaxPremiumSourcePort } from "../../../../../src/simulation/d2/integration/aftertaxPremiums/index.js";
import type { SelectedHealthPremiumInventory } from "../../../../../src/simulation/d2/integration/fsaCash/index.js";
import { modeledPayrollKey } from "../../../../../src/simulation/d2/integration/householdWages/modeledPayroll.js";
import { money } from "../../../../../src/values/index.js";
import { publishPremiumOriginal, request as premiumTemplate } from "../../householdBankCardAftertax/scenario.js";
import { uuid } from "../../medicareBank/scenario.js";
import { date, family } from "./household.js";
import type { scenario } from "./scenario.js";

export function installCedarPremium(key: string, fixture: ReturnType<typeof scenario>, model: ReturnType<typeof scenario>["model"]) {
  const { runContext, bank } = fixture;
  const cash = compileHouseholdCashFlow(model, fixture.message.request.compiler.cashFlow!);
  if (cash.status !== "compiled") throw new Error(JSON.stringify(cash.diagnostics));
  const payable = cash.value.input.expensePayableLiabilityId;
  const base = premiumTemplate().coverages[0]!;
  const evidence = { ...base.quote.source, sourcePublication: "Synthetic Cedar private insurer quote",
    ruleSnapshotId: "cedar-private-health-quote" };
  const members = [family.worker, family.retiree];
  const coverage = { ...base, id: "cedar-private-health", householdId: family.household, memberIds: [family.worker],
    planId: "cedar-private-plan", sponsorId: "cedar-employer", recipientId: "cedar-private-insurer",
    start: date("2026-01-01"), endExclusive: date("2026-02-01"),
    route: { kind: "aftertax_bank" as const, payerId: family.worker, sourceAccountId: family.checking, evidence },
    eligibility: [{ memberId: family.worker, householdId: family.household, planId: "cedar-private-plan", eligible: true, evidence }],
    quote: { ...base.quote, quoteId: "cedar-private-january", gross: money("124"), employer: money("86.17"), member: money("37.83"),
      source: evidence, schedule: { ...base.quote.schedule, anchor: date("2026-01-22") } } };
  const catalog = { householdId: family.household, memberIds: members, coordination: [], coverages: [coverage],
    period: { start: coverage.start, endExclusive: coverage.endExclusive } };
  const address = bank.route("cedar-private-premium", family.worker, family.checking, "debit");
  const publisherId = `cedar-private-insurer:${key}`;
  const { document, ref } = publishPremiumOriginal(91, catalog, runContext, publisherId, address);
  const confirmation = { ...document.confirmation, payable: { ...document.confirmation.payable, liabilityId: payable } };
  const publication = { ...document, confirmation };
  const source = { ...ref, original: { ...ref.original, digest: aftertaxPremiumOriginalDigest(publication) } };
  const withPayable = (tx: typeof document.original.recognition) => createAccountingTransaction({ ...tx,
    legs: tx.legs.map(leg => leg.type === "liability" ? { ...leg, entityId: payable } : leg) });
  const original = { ...publication, original: { ...document.original,
    witness: { ...document.original.witness, original: source.original }, recognition: withPayable(document.original.recognition),
    settlement: withPayable(document.original.settlement) } };
  const control = { withdrawn: false };
  registerAftertaxPremiumSourcePort({ publisherId, readOriginal: ref =>
    !control.withdrawn && ref.sourceId === source.original.sourceId ? original : undefined });
  const policy = { insurance_id: uuid(8941), insurance_type: "health", policy_family: "health_insurance",
    owner_id: family.worker, insured_person_id: family.worker, premium: "37.83", premium_frequency: "monthly",
    start_date: coverage.start, end_date: coverage.endExclusive, premium_account_id: family.checking,
    provider: coverage.recipientId, policy_number: coverage.planId };
  const { eventId, eventAt, personId, bankAccountId } = original.original.context;
  const inventory: SelectedHealthPremiumInventory = {
    request: { ...catalog, period: { start: coverage.start, endExclusive: date(runContext.simulationEnd.slice(0, 10)) } },
    policies: [{ policyId: policy.insurance_id, policyFingerprint: modeledPayrollKey(policy), coverageId: coverage.id,
      premiumBasis: "member", provider: policy.provider, policyNumber: policy.policy_number }],
    events: [{ operationId: confirmation.proposal.operationId, source, context: { eventId, eventAt, personId, bankAccountId },
      representations: [] }],
    wages: [], modeledSalaries: [],
  };
  return { model: { ...model, objects: { ...model.objects, Insurance: [policy] } }, inventory, control,
    claimId: original.original.claimId, eventId, expenseId: confirmation.expenseId, payable };
}
