import { domainId } from "../../../../src/identity/index.js";
import { createAuthoritativeState, type AuthoritativeState } from "../../../../src/state/index.js";
import { civilDate, instant, utcMonthlyPeriods } from "../../../../src/time/index.js";
import { money, Money, USD } from "../../../../src/values/index.js";
import { compileHouseholdKernel } from "../../../../src/simulation/householdExecution.js";
import { createPrimitiveRuntimeStateStore } from "../../../../src/simulation/period.js";
import { canonicalSerialize, createRunContext, runId, scenarioId } from "../../../../src/simulation/run.js";
import { fsaScopeId, type FsaPlan, type FsaReceipt, type FsaSource, type FsaRequest } from "../../../../src/simulation/d2/health/fsa/index.js";
import { fsaCashSourceFingerprint, fsaCashInventoryDigest, type FsaCashInventory, type FsaCashSource, type FsaCashInput } from "../../../../src/simulation/d2/integration/fsaCash/index.js";
import { restoreHouseholdParticipant } from "../../../../src/simulation/r3/participantCodec.js";
import { createSyntheticPersonalDraft } from "../../../../src/application/personalMvp.js";
import { createHouseholdForecastRequest } from "../../../../src/application/householdProjection.js";
import { modeledPayrollKey } from "../../../../src/simulation/d2/integration/householdWages/modeledPayroll.js";
import type { PortableModelEnvelope, JsonValue } from "../../../../src/model/modelVersion.js";
import { fsaMedicalServiceDigest } from "../../../../src/simulation/d2/integration/fsaCash/index.js";
import { fsaRestrictedOriginalDigest, type FsaRestrictedOriginal } from "../../../../src/simulation/d2/integration/healthShared/originals.js";
import type { FsaEventReference } from "../../../../src/simulation/d2/integration/healthShared/contracts.js";
import type { FsaMedicalServiceOriginal } from "../../../../src/simulation/d2/integration/fsaCash/source.js";

export const uuid = (n: number) => `202f0000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const ids = { household: domainId("household", uuid(1)), person: domainId("person", uuid(2)),
  bank: domainId("account", uuid(3)), other: domainId("person", uuid(4)) };
export const at = (date: string) => instant(`${date}T12:00:00.000Z`);
export const publication = { publishedAt: at("2025-01-01"), knownAt: at("2025-01-02") };
const span = { start: civilDate("2026-01-01"), endExclusive: civilDate("2027-01-01") };
export function evidence(ruleFamily: string, subjectId: string): FsaSource {
  return { start: civilDate("2025-01-01"), endExclusive: civilDate("2030-01-01"), ruleFamily, subjectId,
    ruleSnapshotId: `synthetic:${ruleFamily}:${subjectId}`, jurisdiction: "US:synthetic", sourcePublication: "Fixed artificial plan; not law",
    version: "synthetic/v1", asOf: civilDate("2025-01-01"), verifiedThrough: civilDate("2029-12-31"), projectionStatus: "verified" };
}
export function provenance(request: unknown): FsaCashSource["provenance"] {
  const found = new Map<string, FsaSource>();
  const visit = (v: unknown): void => {
    if (!v || typeof v !== "object" || v instanceof Money) return;
    if ("ruleSnapshotId" in v && "sourcePublication" in v) found.set(canonicalSerialize(v), v as FsaSource);
    else Object.values(v).forEach(visit);
  };
  visit(request);
  return [...found.values()].map(e => ({ evidence: e, ...publication }));
}
/** Independent raw employer/medical/BANK source store; never stores shared receipts. */
export function source(label = "one", amount = "1000", paid = "2026-01-10", settled = "2026-02-15"): FsaCashSource {
  const who = { householdId: ids.household, personId: ids.person, employerId: "synthetic-employer", planId: "synthetic-plan", planYearId: "2026" };
  const scope = fsaScopeId(who), proofId = `proof:${label}`, medicalReceiptId = `medical:${label}`;
  const plan: FsaPlan = { ...who, instrumentFamily: "health_fsa", period: span, coverage: span,
    annualElection: money("2000"), employerContribution: money("0"), planElectionLimit: money("2000"), planEmployerLimit: money("0"),
    planEvidence: evidence("health_fsa_plan", scope), law: { planYearId: who.planYearId, electionLimit: money("2000"),
      employerLimit: money("0"), totalLimit: money("2000"), evidence: evidence("health_fsa_law", who.planYearId) },
    uniformCoverage: "full_election_and_employer", allocationPolicy: "prior_first_then_current/incurred_submitted_proof/v1",
    members: [{ memberId: ids.person, coverage: span,
      evidence: evidence("health_fsa_member", [scope, ids.person].map(encodeURIComponent).join("/")) }],
    termination: { kind: "none" }, submitEndExclusive: civilDate("2027-04-01"), yearEnd: { kind: "forfeiture" } };
  const r: FsaReceipt = { ...who, proofId, receiptId: medicalReceiptId, memberId: ids.person, payeeId: "synthetic-clinic",
    expenseType: "qualified_medical_service", incurredAt: civilDate(paid), submittedAt: civilDate(paid), incurredAmount: money("1000"),
    payment: { status: "paid", paidAt: civilDate(paid), amount: money("1000"), paymentRef: `paid:${label}` },
    destination: { accountId: ids.bank, kind: "bank_cash", ownerId: ids.person, householdId: ids.household,
      evidence: evidence("health_fsa_destination", ids.bank) }, evidence: evidence("health_fsa_receipt", proofId),
    decision: { kind: "eligible", eligibleAmount: money("1000"), decidedAt: civilDate(paid), evidence: evidence("health_fsa_adjudication", proofId) },
    reimbursement: { status: "settled", approvedAmount: money(amount), allocations: [{ planYearId: who.planYearId, amount: money(amount) }],
      adjudicatedAt: civilDate(paid), settledAt: civilDate(settled), settlementId: `settlement:${label}`, evidence: evidence("health_fsa_reimbursement", proofId) } };
  const request: FsaRequest = { plan, receipts: [r], payroll: [], priorCarryover: null, evaluatedAt: civilDate(settled),
    historyThrough: civilDate(settled), historyEvidence: evidence("health_fsa_complete_history", scope) };
  return { sourceId: `source:${label}`, version: "synthetic/v1", request, provenance: provenance(request),
    original: { ...who, proofId, memberId: ids.person, payeeId: r.payeeId, medicalReceiptId, expensePaymentId: `paid:${label}`,
      approvalId: `expense-approved:${label}`, bankAccountId: ids.bank, incurredAt: at(paid), paidAt: at(paid), amount: money("1000"),
      bankCashBefore: money("1500"), publishedAt: at(paid), knownAt: at(paid) },
    deposit: { status: "posted", sourceApprovalId: `plan-approved:${label}`, paymentApprovalId: `bank-approved:${label}`,
      authorizationId: `authorization:${label}`, paymentId: `deposit:${label}`, entitlementConsumptionId: `consume:${label}`,
      bankAccountId: ids.bank, householdId: ids.household, ownerId: ids.person, settledAt: at(settled), amount: money(amount),
      bankCashBefore: money("500"), publishedAt: at(settled), knownAt: at(settled) } };
}
export const input = (...sources: FsaCashSource[]): FsaCashInput => ({ sources: sources.map(s => ({ sourceId: s.sourceId, expectedSource: fsaCashSourceFingerprint(s) })) });
/** Exercise the historical public codec, never a mocked writer/receipt. Fresh
 * source-owner lookup must agree before the old participant can be rebuilt. */
export const legacyParticipant = (s: FsaCashSource, forecastEnd: string) => restoreHouseholdParticipant({
  id: "d2_fsa_cash", version: "paid-expense-reimbursement/v1", codec: "d2-fsa-cash/v1",
  economicInputs: { sources: [{ sourceId: s.sourceId, expectedSource: canonicalSerialize(s) }], forecastEnd },
});
export function fixture(months = 2, opening?: AuthoritativeState, month = "2026-01") {
  const start = instant(`${month}-01T00:00:00.000Z`);
  const state = opening ?? createAuthoritativeState({ accounts: {
    [ids.bank]: { id: ids.bank, ownerId: ids.person, kind: "checking", cash: money("1500") },
  } });
  const context = createRunContext({ runId: runId(uuid(6)), scenarioId: scenarioId(uuid(7)), asOf: at("2029-12-31"),
    dataCutoff: at("2029-12-31"), simulationStart: start, simulationEnd: utcMonthlyPeriods(start, months).at(-1)!.end, baseCurrency: USD });
  const kernel = compileHouseholdKernel({ reconciledOpeningState: state, reconciledPrimitiveState: createPrimitiveRuntimeStateStore(),
    scenarioIdentity: context.scenarioId, executionMonths: months, scenarioBindings: { synthetic: "#202 FSA cash" } }, start);
  return { kernel, state, context };
}

export function cashModel() {
  const raw = createSyntheticPersonalDraft();
  return JSON.parse(JSON.stringify({ ...raw, objects: { ...raw.objects, Income: [], Expense: [], Investment: [], Liability: [] } })
    .replaceAll("90000000-0000-4000-8000-000000000002", ids.household)
    .replaceAll("90000000-0000-4000-8000-000000000003", ids.person)
    .replaceAll("90000000-0000-4000-8000-000000000004", ids.bank)
    .replaceAll('"opening_balance":"5000.00"', '"opening_balance":"1500.00"')) as PortableModelEnvelope;
}

/** Historical source-only route. No investment or liability compiler is
 * asked to reconstruct unobserved opening balances. */
export function historicalCashRun(s = source()) {
  const model = cashModel();
  const context = { ...fixture().context, scenarioId: scenarioId("90000000-0000-4000-8000-000000000011"),
    asOf: instant("2029-12-31T00:00:00.000Z"), dataCutoff: instant("2029-12-31T00:00:00.000Z") };
  const { runId, scenarioId: selectedScenario, asOf, dataCutoff, simulationStart, simulationEnd } = context;
  const published: FsaCashInventory = { status: "complete", sourceId: "configured-cash", revision: "1", sources: input(s).sources,
    scope: { householdId: ids.household, memberIds: [ids.person], modelFingerprint: modeledPayrollKey(model),
      run: { runId, scenarioId: selectedScenario, asOf, dataCutoff, simulationStart, simulationEnd } } };
  const request = { runIdentity: runId, asOf: "2029-12-31", dataCutoff: "2029-12-31", compiler: {
    cashFlow: { simulationStart: "2026-01-01", simulationEnd: "2026-03-01", months: 2, baseCurrency: "USD",
      sameInstantCashFlowOrder: "income_before_expense" as const },
    fsaCashSource: { version: "fsa-cash-run-reference/v1" as const, publisherId: "synthetic-fsa-inventory",
      sourceId: published.sourceId, revision: published.revision, digest: fsaCashInventoryDigest(published) },
  } };
  return { model, context, published, request };
}

/** Historical cash-only cohort. The fixed publisher owns the opening, paid
 * service and separate deposit; no prior payroll or position roll is assumed. */
export function historicalRestrictedCashRun(months: number) {
  const base = cashModel();
  const model = { ...base, objects: { ...base.objects, Asset: [] } };
  const context = { ...fixture(months).context, scenarioId: scenarioId("90000000-0000-4000-8000-000000000011"),
    asOf: instant("2029-12-31T00:00:00.000Z"), dataCutoff: instant("2029-12-31T00:00:00.000Z") };
  const initial = source("restricted-worker", "200", "2026-01-10", months === 1 ? "2026-01-20" : "2026-02-15");
  const row = initial.request.receipts[0]!;
  if (row.payment.status !== "paid" || !row.decision) throw new Error("Expected paid medical original");
  const plan = { ...initial.request.plan, annualElection: money("1000") };
  const scope = { householdId: plan.householdId, personId: plan.personId, employerId: plan.employerId,
    planId: plan.planId, planYearId: plan.planYearId };
  const invoice: FsaMedicalServiceOriginal = { kind: "rendered_medical_service", invoiceId: "restricted-worker-invoice",
    issuerId: initial.original.payeeId, payeeId: initial.original.payeeId, memberId: initial.original.memberId,
    receiptId: initial.original.medicalReceiptId, revision: "1", paymentId: initial.original.expensePaymentId,
    incurredAt: initial.original.incurredAt, amount: money("200"), publishedAt: initial.original.paidAt, knownAt: initial.original.paidAt };
  const original = { ...initial.original, amount: money("200"), medicalService: { issuerId: invoice.issuerId,
    invoiceId: invoice.invoiceId, revision: invoice.revision, digest: fsaMedicalServiceDigest(invoice) } };
  const deposit = { ...initial.deposit, bankCashBefore: money("1300") };
  const history = { ...initial.request, plan, receipts: [{ ...row, incurredAmount: money("200"),
    payment: { ...row.payment, amount: money("200") }, decision: { ...row.decision, eligibleAmount: money("200") } }] };
  const openAt = context.simulationStart;
  const opening: FsaRestrictedOriginal = { kind: "open", eventId: "opening", revisionId: "1", status: "active",
    effectiveAt: openAt, publishedAt: openAt, knownAt: openAt, request: { ...history, receipts: [],
      evaluatedAt: civilDate("2026-01-01"), historyThrough: civilDate("2026-01-01") } };
  const reimbursement: FsaRestrictedOriginal = { kind: "reimbursement", eventId: "deposit", revisionId: "1", status: "active",
    effectiveAt: deposit.settledAt, publishedAt: deposit.publishedAt, knownAt: deposit.knownAt, request: history,
    medicalProofId: original.proofId, medicalReceiptId: original.medicalReceiptId, expensePaymentId: original.expensePaymentId,
    receiptId: `fsa-cash:${encodeURIComponent(initial.sourceId)}:receipt` };
  const closeAt = at("2027-04-01");
  const close: FsaRestrictedOriginal = { kind: "close_no_transfer", eventId: "close", revisionId: "1", status: "active",
    effectiveAt: closeAt, publishedAt: closeAt, knownAt: closeAt, request: { ...history,
      evaluatedAt: civilDate("2027-04-01"), historyThrough: civilDate("2027-04-01") } };
  const publisherId = `restricted-worker-plan-${months}`;
  const reference = (document: FsaRestrictedOriginal): FsaEventReference => ({ version: "fsa-restricted-original/v1",
    publisherId, scope, eventId: document.eventId, digest: fsaRestrictedOriginalDigest(document) });
  const { runId, scenarioId: selectedScenario, asOf, dataCutoff, simulationStart, simulationEnd } = context;
  const raw: FsaCashSource = { ...initial, original, deposit, request: history, provenance: provenance(history),
    restricted: { reference: reference(reimbursement), context: { runId, asOf, dataCutoff, eventAt: deposit.settledAt } } };
  const inventory: FsaCashInventory = { sourceId: `restricted-worker-selection-${months}`, revision: "1", status: "complete",
    scope: { householdId: ids.household, memberIds: [ids.person], modelFingerprint: modeledPayrollKey(model),
      run: { runId, scenarioId: selectedScenario, asOf, dataCutoff, simulationStart, simulationEnd } },
    sources: input(raw).sources, stateEvents: [{ reference: reference(opening), at: openAt },
      ...(closeAt < simulationEnd ? [{ reference: reference(close), at: closeAt }] : [])],
    memberSelections: [{ personId: ids.person, status: "elected", plans: [scope] }] };
  const selectionPublisher = `restricted-worker-inventory-${months}`;
  const configured = createHouseholdForecastRequest({ baseCurrency: "USD", asOf: asOf.slice(0, 10), dataCutoff: dataCutoff.slice(0, 10),
    simulationStart: simulationStart.slice(0, 10), simulationEnd: simulationEnd.slice(0, 10), selectedRootScenarioId: selectedScenario,
    cashFlowExecutionAccountId: ids.bank, sameInstantCashFlowOrder: "income_before_expense", investmentExecutionOwnerId: ids.person,
    investmentTransferInstructions: [], investmentPurchaseInstructions: [], liabilityExecutionOwnerId: ids.person,
    liabilityExecutionProfiles: [], retirementBindings: [], fsaCashSource: { version: "fsa-cash-run-reference/v2",
      publisherId: selectionPublisher, sourceId: inventory.sourceId, revision: inventory.revision, digest: fsaCashInventoryDigest(inventory) } }, runId);
  const request = { ...configured, compiler: { cashFlow: configured.compiler.cashFlow!, fsaCashSource: configured.compiler.fsaCashSource! } };
  return { model, context, raw, invoice, scope, opening, reimbursement, close, publisherId, selectionPublisher, inventory, request };
}

/** Fixed independently published no-election selections at the actual
 * opening, covering the requested horizon without any future paid facts. */
export function selectedNoElectionRun(months = 2) {
  const single = cashModel();
  const model = { ...single, objects: { ...single.objects,
    Household: [{ ...(single.objects.Household![0] as Record<string, JsonValue>), members: [ids.person, ids.other] }],
    Person: [single.objects.Person![0]!, { ...(single.objects.Person![0] as Record<string, JsonValue>), person_id: ids.other }],
  } } as PortableModelEnvelope;
  const context = { ...fixture(months).context, scenarioId: scenarioId("90000000-0000-4000-8000-000000000011"),
    asOf: instant("2026-01-01T00:00:00.000Z"), dataCutoff: instant("2026-01-01T00:00:00.000Z") };
  const { runId, scenarioId: selectedScenario, asOf, dataCutoff, simulationStart, simulationEnd } = context;
  const inventory: FsaCashInventory = { sourceId: "configured-no-election", revision: "1", status: "complete",
    scope: { householdId: ids.household, memberIds: [ids.person, ids.other].sort(), modelFingerprint: modeledPayrollKey(model),
      run: { runId, scenarioId: selectedScenario, asOf, dataCutoff, simulationStart, simulationEnd } },
    sources: [], stateEvents: [], memberSelections: [{ personId: ids.person, status: "no_election" }, { personId: ids.other, status: "no_election" }],
  };
  const request = createHouseholdForecastRequest({ baseCurrency: "USD", asOf: "2026-01-01", dataCutoff: "2026-01-01",
    simulationStart: "2026-01-01", simulationEnd: simulationEnd.slice(0, 10), selectedRootScenarioId: selectedScenario,
    sameInstantCashFlowOrder: "income_before_expense", cashFlowExecutionAccountId: ids.bank,
    investmentExecutionOwnerId: ids.person, investmentTransferInstructions: [], investmentPurchaseInstructions: [],
    liabilityExecutionOwnerId: ids.person, liabilityExecutionProfiles: [], retirementBindings: [],
    fsaCashSource: { version: "fsa-cash-run-reference/v2", publisherId: "synthetic-normal-worker-inventory", sourceId: inventory.sourceId,
      revision: inventory.revision, digest: fsaCashInventoryDigest(inventory) },
  }, runId);
  return { model, context, inventory, request };
}
