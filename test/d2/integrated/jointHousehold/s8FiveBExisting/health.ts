import type { PersonalDraft } from "../../../../../src/application/personalMvp.js";
import { objects } from "../../../../../src/application/compiler/shared.js";
import { recordAnnualFinancialFact } from "../../../../../src/application/financialFacts.js";
import { fsaScopeId, type FsaReceipt, type FsaRequest, type FsaSource } from "../../../../../src/simulation/d2/health/fsa/index.js";
import { compileHouseholdKernelForRun } from "../../../../../src/application/householdProjection.js";
import { calculationFingerprint } from "../../../../../src/application/interactiveForecast.js";
import { fsaCashInventoryDigest, fsaCashSourceFingerprint, fsaMedicalServiceDigest, registerFsaCashRunPublisher,
  registerFsaCashSourceProvider, registerFsaMedicalServiceIssuer, type FsaCashInventory, type FsaCashRunReference,
  type FsaCashSource } from "../../../../../src/simulation/d2/integration/fsaCash/index.js";
import { depositOperationId, originalOperationId } from "../../../../../src/simulation/d2/integration/fsaCash/source.js";
import { fsaRestrictedOriginalDigest, registerFsaRestrictedOriginalPublisher,
  type FsaRestrictedOriginal } from "../../../../../src/simulation/d2/integration/healthShared/originals.js";
import { modeledPayrollKey } from "../../../../../src/simulation/d2/integration/householdWages/modeledPayroll.js";
import { canonicalSerialize, type RunContext } from "../../../../../src/simulation/run.js";
import { money } from "../../../../../src/values/index.js";
import { source } from "../../fsaCash/scenario.js";
import { grant, window } from "../../../health/fsa/payrollBinding/fixtures.js";
import { date, family, type installBank } from "./household.js";
import { instant, type Instant } from "../../../../../src/time/index.js";
import { uuid } from "../../medicareBank/scenario.js";
import { scenario } from "./scenario.js";
import { installCedarPremium } from "./premium.js";

const medicalPublisher = "cedar-medical-cash";
const originals = new Map<string, FsaCashSource>();
let registered = false;

export function installHealth(key: string, context: RunContext, model: PersonalDraft,
  bank: ReturnType<typeof installBank>, mode: "elected" | "no_election" | "missing_law" | "premature_grant",
  closeYear = false, reimbursementOpening = closeYear ? "1053.31" : "1040.22",
  healthPremiums?: FsaCashInventory["healthPremiums"]) {
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = context;
  const scope = { householdId: family.household, personId: family.worker,
    employerId: "cedar-employer", planId: "cedar-fsa", planYearId: "2026" };
  const planKey = fsaScopeId(scope);
  const seed = source(`cedar:${key}`, "70.19", "2026-01-10", "2026-02-03");
  const { original: originalSeed, deposit: depositSeed } = seed;
  const medicalPaid = money(closeYear ? "70.19" : "83.28");
  const row = seed.request.receipts[0]!;
  if (row.payment.status !== "paid" || row.reimbursement?.status !== "settled" || !row.decision || !row.destination)
    throw new Error("Expected a medical receipt with its qualified payment and deposit coordinates");
  const publications = new Map<string, FsaCashSource["provenance"][number]>();
  const publish = (evidence: FsaSource, publishedAt: Instant, knownAt = publishedAt) => {
    const identity = canonicalSerialize(evidence);
    if (publications.has(identity)) throw new Error(`Duplicate Cedar evidence publication: ${evidence.ruleSnapshotId}`);
    publications.set(identity, { evidence, publishedAt, knownAt });
    return evidence;
  };
  const planPublished = instant("2025-12-05T12:00:00.000Z");
  const evidence = (ruleFamily: string, subjectId: string, publishedAt = planPublished): FsaSource => ({
    ruleFamily, subjectId, ruleSnapshotId: `cedar:${key}:${ruleFamily}:${subjectId}:${publishedAt}`,
    jurisdiction: "US:synthetic", sourcePublication: "Cedar synthetic plan and issuer originals",
    version: "synthetic/v1", projectionStatus: "verified", asOf: date(publishedAt.slice(0, 10)),
    start: date("2025-12-01"), endExclusive: date("2028-01-01"), verifiedThrough: date("2027-12-31"),
  });
  const planEvidence = publish(evidence("health_fsa_plan", planKey), planPublished);
  const lawEvidence = evidence("health_fsa_law", scope.planYearId);
  const basePlan = seed.request.plan;
  const plan = { ...basePlan, ...scope, annualElection: money("275.50"), employerContribution: money("23.07"),
    planEmployerLimit: money("100"), planEvidence,
    members: [{ memberId: family.worker, coverage: basePlan.coverage,
      evidence: publish(evidence("health_fsa_member", [planKey, family.worker].map(encodeURIComponent).join("/")), planPublished) }],
    law: mode === "missing_law" ? null : { planYearId: scope.planYearId, electionLimit: money("2000"),
      employerLimit: money("100"), totalLimit: money("2100"), evidence: publish(lawEvidence, planPublished) },
  };
  const clinic = `cedar-clinic:${key}`;
  const receipt: FsaReceipt = { ...row, ...scope, memberId: family.worker, payeeId: clinic, incurredAmount: medicalPaid,
    evidence: publish(evidence("health_fsa_receipt", row.proofId, originalSeed.publishedAt), originalSeed.publishedAt, originalSeed.knownAt),
    payment: { ...row.payment, amount: medicalPaid },
    destination: { ...row.destination, accountId: family.checking, ownerId: family.household, householdId: family.household,
      householdBank: true, evidence: publish(evidence("health_fsa_destination", family.checking), planPublished) },
    // The cash route requires a fully eligible expense. The independently
    // approved payment can still reimburse only part of that expense.
    decision: { ...row.decision, eligibleAmount: medicalPaid,
      evidence: publish(evidence("health_fsa_adjudication", row.proofId, originalSeed.publishedAt), originalSeed.publishedAt, originalSeed.knownAt) },
    reimbursement: { ...row.reimbursement,
      evidence: publish(evidence("health_fsa_reimbursement", row.proofId, originalSeed.publishedAt), originalSeed.publishedAt, originalSeed.knownAt) },
  };
  const rawGrant = grant(`cedar-plan-credit:${key}`, "23.07");
  if (rawGrant.funding.kind !== "employer_grant") throw new Error("Expected a separate employer-funded plan original");
  const grantPublished = rawGrant.funding.evidence.publishedAt;
  const grantKnown = rawGrant.funding.evidence.knownAt;
  // Only this negative mutates the cash-history publisher's availability
  // claim. The underlying employer original and its opening funding stay fixed.
  const premature = instant("2025-11-30T00:00:00.000Z");
  const grantEvidence = publish(rawGrant.contribution.evidence,
    mode === "premature_grant" ? premature : grantPublished, mode === "premature_grant" ? premature : grantKnown);
  const contribution = { ...rawGrant.contribution, ...scope, evidence: grantEvidence, effectiveAt: date("2026-01-01") };
  const history: FsaRequest = { ...seed.request, plan, receipts: [receipt],
    payroll: [{ ...contribution, status: "previously_posted", postingRef: rawGrant.funding.grantId }],
    historyEvidence: publish(evidence("health_fsa_complete_history", planKey, depositSeed.publishedAt),
      depositSeed.publishedAt, depositSeed.knownAt),
  };
  const opening = { ...history, receipts: [], payroll: [], evaluatedAt: date("2026-01-01"), historyThrough: date("2026-01-01"),
    historyEvidence: evidence("health_fsa_complete_history", planKey, simulationStart) };
  const common = { revisionId: "1", status: "active" as const, publishedAt: simulationStart, knownAt: simulationStart };
  const open: FsaRestrictedOriginal = { ...common, effectiveAt: simulationStart, kind: "open", eventId: "cedar-fsa-opening", request: opening };
  const employer: FsaRestrictedOriginal = { ...common, effectiveAt: simulationStart, kind: "payroll",
    eventId: "cedar-fsa-employer-grant", contributionId: contribution.contributionId,
    request: { ref: window("cedar-fsa-grant-request"),
      planRef: { ...window(planEvidence.ruleSnapshotId), publishedAt: planPublished, knownAt: planPublished },
      lawRef: { ...window(lawEvidence.ruleSnapshotId), publishedAt: planPublished, knownAt: planPublished },
      request: { ...opening, payroll: [contribution] } },
    contributions: [{ ...rawGrant, effectiveAt: simulationStart, contribution,
      election: { ...rawGrant.election, scope, memberId: family.worker, annualEmployee: money("275.50"), annualEmployer: money("23.07") },
      funding: { ...rawGrant.funding, employerId: scope.employerId, fundingOwnerId: scope.employerId } }],
    journals: [], final: null, wageBases: [],
  };
  const reimbursement: FsaRestrictedOriginal = { ...common, effectiveAt: depositSeed.settledAt,
    publishedAt: depositSeed.publishedAt, knownAt: depositSeed.knownAt, kind: "reimbursement", request: history,
    eventId: "cedar-fsa-reimbursement", medicalProofId: originalSeed.proofId,
    medicalReceiptId: originalSeed.medicalReceiptId, expensePaymentId: originalSeed.expensePaymentId,
    receiptId: `fsa-cash:${encodeURIComponent(seed.sourceId)}:receipt`,
  };
  const closeAt = instant("2027-04-01T12:00:00.000Z");
  const close: FsaRestrictedOriginal = { ...common, eventId: "cedar-fsa-forfeiture",
    effectiveAt: closeAt, publishedAt: closeAt, knownAt: closeAt, kind: "close_no_transfer",
    request: { ...history, evaluatedAt: date("2027-04-01"), historyThrough: date("2027-04-01"),
      historyEvidence: evidence("health_fsa_complete_history", planKey, closeAt) },
  };
  const publisherId = `cedar-fsa-plan:${key}`;
  const control = { clinicWithdrawn: false, inventoryWithdrawn: false, inventoryReads: 0, frontierReads: 0 };
  const ref = (document: FsaRestrictedOriginal) => ({ version: "fsa-restricted-original/v1" as const,
    scope, publisherId, eventId: document.eventId, digest: fsaRestrictedOriginalDigest(document) });
  const invoice = { kind: "rendered_medical_service" as const, revision: "1", invoiceId: `cedar-invoice:${key}`,
    issuerId: clinic, memberId: family.worker, payeeId: clinic, receiptId: originalSeed.medicalReceiptId,
    paymentId: originalSeed.expensePaymentId, incurredAt: originalSeed.incurredAt, amount: medicalPaid,
    publishedAt: originalSeed.paidAt, knownAt: originalSeed.paidAt };
  const medical: FsaCashSource = { ...seed, request: history, provenance: [...publications.values()],
    original: { ...originalSeed, ...scope, memberId: family.worker, payeeId: clinic, bankAccountId: family.checking,
      amount: medicalPaid, bankCashBefore: money("421.19"), medicalService: {
        issuerId: clinic, invoiceId: invoice.invoiceId, revision: invoice.revision, digest: fsaMedicalServiceDigest(invoice),
      } },
    deposit: { ...depositSeed, householdId: family.household, bankAccountId: family.checking, ownerId: family.household,
      bankCashBefore: money(reimbursementOpening) },
    restricted: { reference: ref(reimbursement), context: { runId, asOf, dataCutoff, eventAt: depositSeed.settledAt } },
  };
  const permissions = bank.route(`cedar-fsa-bank:${key}`, family.worker, family.checking, "both");
  const c = { runId, asOf, dataCutoff, householdId: family.household, personId: family.worker, bankAccountId: family.checking };
  const published: FsaCashSource = { ...medical, householdBank: {
    bankPublisherId: permissions.publisherId, bankSourceId: permissions.sourceId,
    originalContext: { ...c, direction: "debit", eventId: originalOperationId(medical), eventAt: originalSeed.paidAt },
    settlementContext: { ...c, direction: "credit", eventId: depositOperationId(medical), eventAt: depositSeed.settledAt },
  } };
  if (mode !== "no_election") {
    registerFsaRestrictedOriginalPublisher({ publisherId, readActive: query => {
      const original = [open, employer, reimbursement, close].find(candidate => candidate.eventId === query.eventId);
      if (canonicalSerialize(query.scope) !== canonicalSerialize(scope)) return undefined;
      return original && { original, completeThrough: dataCutoff };
    } });
    registerFsaMedicalServiceIssuer(clinic, id => !control.clinicWithdrawn && id === invoice.invoiceId ? invoice : undefined);
    originals.set(published.sourceId, published);
    if (!registered) {
      registerFsaCashSourceProvider({ lookup: id => originals.get(id) }, medicalPublisher);
      registered = true;
    }
  }
  const inventory: FsaCashInventory = { sourceId: `cedar-health-inventory:${key}`, revision: "1", status: "complete",
    scope: { householdId: family.household, memberIds: [family.worker, family.retiree].sort(),
      modelFingerprint: modeledPayrollKey(model), run: { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } },
    sources: mode === "no_election" ? [] : [{ sourceId: published.sourceId, expectedSource: fsaCashSourceFingerprint(published) }],
    stateEvents: mode === "no_election" ? [] : [open, employer, ...(closeYear ? [close] : [])].map(original =>
      ({ at: original.effectiveAt, reference: ref(original) })),
    ...(healthPremiums === undefined ? {} : { healthPremiums }),
    memberSelections: [
      mode === "no_election" ? { personId: family.worker, status: "no_election" } : { personId: family.worker, status: "elected", plans: [scope] },
      { personId: family.retiree, status: "no_election" },
    ],
  };
  const runPublisher = `cedar-fsa-selection:${key}`;
  const digest = fsaCashInventoryDigest(inventory);
  const publishedScope = canonicalSerialize(inventory.scope);
  registerFsaCashRunPublisher(runPublisher, {
    readInventory: (sourceId, scope) => {
      control.inventoryReads++;
      return !control.inventoryWithdrawn && sourceId === inventory.sourceId && canonicalSerialize(scope) === publishedScope
        ? inventory : undefined;
    },
    readFrontier: (sourceId, scope) => {
      control.frontierReads++;
      return !control.inventoryWithdrawn && sourceId === inventory.sourceId && canonicalSerialize(scope) === publishedScope
        ? { sourceId, revision: inventory.revision, status: inventory.status, scope: inventory.scope, digest } : undefined;
    },
  });
  const selection: FsaCashRunReference = { version: healthPremiums === undefined ? "fsa-cash-run-reference/v2" : "health-cash-run-reference/v3", publisherId: runPublisher,
    sourceId: inventory.sourceId, revision: inventory.revision, digest };
  return { scope, selection, control, published, inventory };
}

export function healthCase(mode: Parameters<typeof installHealth>[4], months = 2, lane = "engine",
  composition?: "benefits_debt_treasury" | "benefits_debt_treasury_premium") {
  const key = `${mode}:${months}:${lane}`;
  const base = scenario(`health:${key}`, uuid(8900 + months), composition === undefined
    ? { months, treasury: false, ssa: false } : { months, debt: "funded" });
  const modelWithResidence: PersonalDraft = { ...base.model, objects: { ...base.model.objects,
    Person: objects(base.model, "Person").map(person => ({
      ...person,
      residence_jurisdiction_periods: [{ state_jurisdiction: "US:NY", local_jurisdiction: "US:NY:NYC",
        effective_date: "2026-01-01" }],
    })),
  } };
  const taxModel = (months > 12 ? [2026, 2027] : [2026]).reduce((draft, taxYear) =>
    recordAnnualFinancialFact(draft, { id: uuid(8960 + taxYear - 2026), field: "filingStatus",
      scope: { householdId: family.household, personId: family.household, taxYear },
      value: "married_joint", reconciledSources: [], provenance: "observed" }), modelWithResidence);
  const premium = composition === "benefits_debt_treasury_premium" ? installCedarPremium(key, base, taxModel) : undefined;
  const model = premium?.model ?? taxModel;
  const f = { ...base, model };
  // The combined BANK publisher also observes the January Treasury credits
  // and the lender debit. The February card payment uses the other BANK.
  const health = installHealth(key, f.runContext, f.model, f.bank, mode, months > 15,
    composition === undefined ? undefined : premium === undefined ? "1192.77" : "1154.94", premium?.inventory);
  const { investments: _investments, liabilities: _liabilities, ...cash } = f.message.request.compiler;
  const request = { ...f.message.request, compiler: {
    ...(composition === undefined ? cash : f.message.request.compiler), fsaCashSource: health.selection,
  } };
  const message = { ...f.message, model, request, fingerprint: calculationFingerprint("baseline_forecast", model, request) };
  return { ...f, health, premium, message, select: () => compileHouseholdKernelForRun(f.model, message.request.compiler, f.runContext) };
}
