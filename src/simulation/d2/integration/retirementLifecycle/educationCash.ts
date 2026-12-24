import { failValidation } from "../../../../diagnostics/index.js";
import { domainId } from "../../../../identity/index.js";
import { applyEducationCashAtomically, registerEducationCashAuthority, registerHouseholdCallbackOwner, type D2SettlementSourceContext,
  type EducationCashObservation, type EducationCashPosting } from "../../../../state/index.js";
import { instant } from "../../../../time/index.js";
import type { HouseholdKernelParticipant } from "../../../householdExecution.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import { registerHouseholdParticipantCodec } from "../../../r3/participantCodec.js";
import { SummaryOperationSink } from "../../../r3/summarySink.js";
import type { RunContext } from "../../../run.js";
import { bind529DistributionOriginals } from "../../education/529/distributionOriginalBinding/index.js";
import type { DistributionOriginal, DistributionOriginalPorts, OriginalPayloads } from "../../education/529/distributionOriginalBinding/types.js";
import { educationCashSelection, type EducationCashSelection } from "./educationSelection.js";

type EducationCashProviders = (run: EducationCashPosting["run"], observation: D2SettlementSourceContext) => DistributionOriginalPorts;

let providers: EducationCashProviders | undefined;
/** The host installs authenticated role ports in each execution process. */
export function registerEducationCashOriginals(ports: EducationCashProviders): void {
  if (providers !== undefined) throw new Error("EDUCATION_CASH_ORIGINALS_DUPLICATE");
  providers = ports;
  registerEducationCashAuthority(qualifyEducationCash);
}

function fail(code: string, message: string): never {
  return failValidation({ severity: "error", code, entityType: "education_529_cash", message });
}

export function qualifyEducationCash(input: EducationCashSelection, run: EducationCashPosting["run"],
  observation: D2SettlementSourceContext = run): EducationCashObservation {
  const selection = educationCashSelection(input), { identity, event, originals } = selection;
  const at = instant(`${event.effectiveAt}T00:00:00.000Z`);
  if (selection.scenarioId !== run.scenarioId || at < run.simulationStart || at >= run.simulationEnd || at > run.dataCutoff || run.dataCutoff > run.asOf ||
      run.asOf > observation.asOf || run.dataCutoff > observation.dataCutoff || observation.dataCutoff > observation.asOf)
    fail("EDUCATION_CASH_SCOPE_MISMATCH", "The 529 original must belong to the admitted run, cutoff and horizon.");
  const trusteePin = originals.trustee;
  let ports: DistributionOriginalPorts | undefined;
  let trustee: DistributionOriginal<"trustee"> | undefined;
  try {
    ports = providers?.(run, observation);
    trustee = trusteePin === undefined ? undefined : ports?.trustee?.(trusteePin, event.cutoff);
  } catch {
    fail("EDUCATION_CASH_SOURCE_UNAVAILABLE", "The selected 529 original could not be observed from its registered source.");
  }
  if (!ports || !trustee)
    fail("EDUCATION_CASH_SOURCE_UNAVAILABLE", "The selected 529 distribution requires an independently authenticated trustee instruction.");
  let plan: OriginalPayloads["plan"] | undefined;
  let route: OriginalPayloads["route"] | undefined;
  let usage: OriginalPayloads["usage"] | undefined;
  let payment: OriginalPayloads["payment"] | undefined;
  const result = bind529DistributionOriginals([{ identity, originals, event: { ...event, gross: trustee.payload.authorization.gross } }], {
    ...ports,
    ...(ports.plan === undefined ? {} : { plan: (pin, cutoff) => {
      const original = ports.plan!(pin, cutoff);
      plan = original && immutableConfiguration(original.payload);
      return original;
    } }),
    ...(ports.route === undefined ? {} : { route: (pin, cutoff) => {
      const original = ports.route!(pin, cutoff);
      route = original && immutableConfiguration(original.payload);
      return original;
    } }),
    ...(ports.usage === undefined ? {} : { usage: (pin, cutoff) => {
      const original = ports.usage!(pin, cutoff);
      usage = original && immutableConfiguration(original.payload);
      return original;
    } }),
    ...(ports.payment === undefined ? {} : { payment: (pin, cutoff) => {
      const original = ports.payment!(pin, cutoff);
      payment = original && immutableConfiguration(original.payload);
      return original;
    } }),
  });
  const admitted = result.occurrences[0];
  const originalFailure = result.diagnostics[0];
  if (originalFailure || !admitted?.economics || !plan || !route || !usage)
    fail("EDUCATION_CASH_ORIGINAL_INCOMPLETE", originalFailure === undefined ? "The 529 distribution requires complete qualified originals." :
      `The 529 distribution original is incomplete (${originalFailure.code}${originalFailure.missingPort ? `, ${originalFailure.missingPort}` : ""}).`);
  const { economics } = admitted;
  const snapshot = plan.plan.snapshot;
  if (economics.expense?.recognize ||
      !snapshot.unencumberedCash || !snapshot.currentValue || !snapshot.contributionBasis ||
      !economics.taxFacts || identity.sourceAccountId === identity.destinationAccountId || identity.planAccountId === identity.destinationAccountId)
    fail("EDUCATION_CASH_ROUTE_INCOMPLETE", "The 529 distribution needs liquid plan cash and independently observed basis, tax character and prior expense recognition.");
  let destination: Pick<EducationCashPosting, "institution" | "bankCashBefore">;
  if (route.route.kind === "institution") {
    const paid = payment?.entries.find(row => row.paidExpenseId === identity.tuition?.paidExpenseId);
    const payable = paid?.canonicalPayable, claim = paid?.unpaidClaim;
    if (!paid || !payable?.liabilityId || !payable.recognitionId || !claim || paid.recognition.status !== "already_recognized" ||
        !economics.expense || economics.expense.institutionClaimId !== claim.claimId || !economics.institutionPaymentAmount.equals(economics.grossAmount))
      fail("EDUCATION_INSTITUTION_PAYABLE_ORIGINAL_REQUIRED", "Direct institution payment requires a separate original naming the already recognized canonical tuition payable.");
    destination = { institution: { claimId: claim.claimId, recognitionId: payable.recognitionId, liabilityId: payable.liabilityId,
      outstandingBefore: claim.outstanding, originallyBilled: economics.expense.amount } };
  } else {
    if (economics.bankReceiptCharacter !== "owned_transfer" || !economics.ownedBankCashDelta.equals(economics.grossAmount))
      fail("EDUCATION_CASH_ROUTE_INCOMPLETE", "The authorized BANK credit must match the independently signed owned transfer.");
    destination = { bankCashBefore: route.route.openingCash };
  }
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = run;
  return {
    posting: immutableConfiguration({ selection, run: { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd },
      gross: economics.grossAmount, basisRecovered: economics.basisRecovered, planBasisBefore: snapshot.contributionBasis,
      planValueBefore: snapshot.currentValue, sourceCashBefore: snapshot.unencumberedCash,
      ...destination,
      federalTaxableEarnings: economics.taxFacts.taxable, ruleSnapshotId: economics.taxFacts.ruleSnapshotId }),
    priorDistributions: plan.plan.distributions.map(({ operationId, claimId, gross, basisRecovered }) => ({ operationId, claimId, gross, basisRecovered })),
    priorRothTransfers: (plan.priorRothTransfers ?? []).map(({ source: _source, ...transfer }) => transfer),
    priorExpenseUses: usage.entries.map(({ economicExpenseId, usage: row }) => ({ economicExpenseId, operationId: row.operationId,
      claimId: row.claimId, paidExpenseId: row.paidExpenseId, amount: row.amount, state: row.state })),
  };
}

const codec = "d2-education-cash/v1";
const participants = new WeakSet<HouseholdKernelParticipant>();
export const ownsEducationCash = (participant: HouseholdKernelParticipant): boolean => participants.has(participant);
export function observeEducationCashSources(owners: readonly HouseholdKernelParticipant[] | undefined, run: RunContext): void {
  for (const owner of owners ?? []) if (ownsEducationCash(owner)) qualifyEducationCash(owner.economicInputs as EducationCashSelection, run);
}

export function createEducationCashParticipant(input: EducationCashSelection): HouseholdKernelParticipant {
  const selection = educationCashSelection(input), { identity, event } = selection;
  const at = instant(`${event.effectiveAt}T00:00:00.000Z`);
  const participant = Object.freeze({ id: "d2_education_cash", version: codec, portableCodec: codec, economicInputs: selection,
    prepare: (context, period, _opening, work, tier) => {
      if (at < period.start || at >= period.end) return { id: "d2_education_cash", operations: [] };
      const { posting } = qualifyEducationCash(selection, context);
      const { institution } = posting;
      const accountIds = [...new Set([identity.sourceAccountId, identity.planAccountId,
        ...(institution === undefined ? [identity.destinationAccountId] : [])])].map(id => domainId("account", id));
      if (institution !== undefined && work?.some(operation => operation.sequencingInstant === at &&
          (operation.domain === "liabilities" || operation.operationClass === "cash_expense_settlement")))
        fail("HOUSEHOLD_CONTENTION_UNRESOLVED", "Same-instant liability or expense settlement requires an independently authorized tuition claim order.");
      return { id: "d2_education_cash", operations: [{
        descriptor: { id: event.operationId, domain: "education", operationClass: "education:529_cash_distribution", sequencingInstant: at,
          dependsOn: [], resourceAccesses: accountIds.map(accountId => ({ kind: "account_cash", accountId,
            mode: accountId === identity.destinationAccountId ? "produce" : "consume" })), traceRefs: [] },
        execute: candidate => {
          const transaction = applyEducationCashAtomically(candidate.state, selection, context);
          if (tier === "summary") {
            const sink = new SummaryOperationSink(context.baseCurrency);
            sink.transaction(transaction);
            return { ...candidate, facts: { summary: { evidence: sink.snapshot() } } };
          }
          return { ...candidate, facts: { transactions: [transaction] } };
        },
      }] };
    },
    observe: (descriptor, _facts, runtime) => {
      if (descriptor.id !== event.operationId && descriptor.sequencingInstant === at &&
          descriptor.resourceAccesses.some(access => [identity.sourceAccountId, identity.planAccountId, identity.destinationAccountId].includes(access.accountId)))
        fail("HOUSEHOLD_CONTENTION_UNRESOLVED", "Same-instant 529 plan or BANK work requires independently authorized cross-source order.");
      return runtime;
    },
  } satisfies HouseholdKernelParticipant);
  participants.add(participant);
  return participant;
}
registerHouseholdParticipantCodec({ codec, restore: selection => createEducationCashParticipant(selection as EducationCashSelection), owns: ownsEducationCash });
registerHouseholdCallbackOwner("education_cash", participant => participants.has(participant as HouseholdKernelParticipant));
