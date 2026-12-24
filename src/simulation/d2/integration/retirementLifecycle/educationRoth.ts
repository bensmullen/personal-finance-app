import { failValidation } from "../../../../diagnostics/index.js";
import { domainId } from "../../../../identity/index.js";
import { applyEducationRothAtomically, registerEducationRothAuthority, registerHouseholdCallbackOwner,
  type D2SettlementSourceContext, type EducationRothObservation, type EducationRothPosting } from "../../../../state/index.js";
import { instant } from "../../../../time/index.js";
import { Money } from "../../../../values/index.js";
import type { HouseholdKernelParticipant } from "../../../householdExecution.js";
import { iraCapacityWorkOwner } from "../../../intraperiodScheduler.js";
import { immutableConfiguration } from "../../../r3/compiledHousehold.js";
import { registerHouseholdParticipantCodec } from "../../../r3/participantCodec.js";
import { SummaryOperationSink } from "../../../r3/summarySink.js";
import type { RunContext } from "../../../run.js";
import { bind529RothSources, type RothOriginalPayloads, type RothOriginalPorts } from "../../education/529/rothTransfer/sourceBinding/index.js";
import { educationRothSelection, type EducationRothSelection } from "./educationSelection.js";

type EducationRothProviders = (run: EducationRothPosting["run"], observation: D2SettlementSourceContext) => RothOriginalPorts;
let providers: EducationRothProviders | undefined;
export function registerEducationRothOriginals(ports: EducationRothProviders): void {
  if (providers !== undefined) throw new Error("EDUCATION_ROTH_ORIGINALS_DUPLICATE");
  providers = ports;
  registerEducationRothAuthority(qualifyEducationRoth);
}

function fail(code: string, message: string): never {
  return failValidation({ severity: "error", code, entityType: "education_529_roth", message });
}

export function qualifyEducationRoth(input: EducationRothSelection, run: EducationRothPosting["run"],
  observation: D2SettlementSourceContext = run): EducationRothObservation {
  const selection = educationRothSelection(input), { binding: { identity, event } } = selection;
  const at = instant(`${event.effectiveAt}T00:00:00.000Z`);
  const knownAt = instant(`${event.knownAt}T00:00:00.000Z`);
  if (selection.scenarioId !== run.scenarioId || at < run.simulationStart || at >= run.simulationEnd || at > run.dataCutoff || knownAt > run.dataCutoff ||
      run.dataCutoff > run.asOf || run.asOf > observation.asOf || run.dataCutoff > observation.dataCutoff || observation.dataCutoff > observation.asOf)
    fail("EDUCATION_ROTH_SCOPE_MISMATCH", "The 529 Roth original must belong to the admitted run, cutoff and horizon.");
  let ports: RothOriginalPorts;
  try { ports = providers?.(run, observation) ?? {}; }
  catch { fail("EDUCATION_ROTH_ORIGINAL_INCOMPLETE", "The registered 529 Roth original source could not be observed."); }
  let plan: RothOriginalPayloads["plan"] | undefined;
  let annual: RothOriginalPayloads["annual"] | undefined;
  let compensation: RothOriginalPayloads["compensation"] | undefined;
  let trustee: RothOriginalPayloads["trustee"] | undefined;
  let law: RothOriginalPayloads["law"] | undefined;
  const result = bind529RothSources([selection.binding], {
    ...ports,
    ...(ports.plan === undefined ? {} : { plan: (pin, cutoff) => {
      const original = ports.plan!(pin, cutoff);
      plan = original && immutableConfiguration(original.payload);
      return original;
    } }),
    ...(ports.annual === undefined ? {} : { annual: (pin, cutoff) => {
      const original = ports.annual!(pin, cutoff);
      annual = original && immutableConfiguration(original.payload);
      return original;
    } }),
    ...(ports.compensation === undefined ? {} : { compensation: (pin, cutoff) => {
      const original = ports.compensation!(pin, cutoff);
      compensation = original && immutableConfiguration(original.payload);
      return original;
    } }),
    ...(ports.trustee === undefined ? {} : { trustee: (pin, cutoff) => {
      const original = ports.trustee!(pin, cutoff);
      trustee = original && immutableConfiguration(original.payload);
      return original;
    } }),
    ...(ports.law === undefined ? {} : { law: (pin, cutoff) => {
      const original = ports.law!(pin, cutoff);
      law = original && immutableConfiguration(original.payload);
      return original;
    } }),
  });
  const failure = result.diagnostics[0], occurrence = result.occurrences[0], economics = occurrence?.economics;
  if (failure || !economics || !plan || !annual || !compensation || !trustee || !law)
    fail(failure?.code === "INDEPENDENT_CAPACITY_REQUIRED" ? failure.code : "EDUCATION_ROTH_ORIGINAL_INCOMPLETE",
      failure ? `The 529 Roth transfer original is incomplete (${failure.code}${failure.missingPort ? `, ${failure.missingPort}` : ""}).` :
        "The 529 Roth transfer requires complete plan, trustee, law and capacity originals.");
  const snapshot = plan.plan.snapshot;
  if (!occurrence.bound?.permittedAmount.equals(economics.grossAmount) ||
      !snapshot.contributionBasis || !snapshot.currentValue || !snapshot.unencumberedCash ||
      [identity.sourceAccountId, identity.planAccountId].includes(identity.destinationAccountId))
    fail("EDUCATION_ROTH_ROUTE_INCOMPLETE", "The full requested amount must qualify for a liquid direct trustee transfer.");
  let basisRecovered = economics.eligibleBasis;
  if (!economics.grossAmount.equals(economics.eligibleAmount) || trustee.allocation !== undefined) {
    const rows = trustee.allocation;
    if (law.allocation !== "signed_eligible_lot_amounts" || !rows?.length || rows.length > plan.holdings.lots.length ||
        new Set(rows.map(row => row.lotId)).size !== rows.length)
      fail("EDUCATION_ROTH_LOT_ALLOCATION_REQUIRED", "A partial eligible-pool transfer requires a signed allocation and effective allocation law.");
    const dates = new Map(plan.plan.contributions.map(lot => [lot.lotId, lot.fundedAt]));
    const recentFrom = law.rules.recentFrom;
    const eligible = new Map(plan.holdings.lots.filter(lot => {
      const date = dates.get(lot.lotId);
      return date !== undefined && date < recentFrom;
    }).map(lot => [lot.lotId, lot]));
    basisRecovered = Money.zero(economics.grossAmount.currency);
    let earnings = Money.zero(economics.grossAmount.currency);
    for (const row of rows) {
      const lot = eligible.get(row.lotId);
      if (!lot || row.basisId !== lot.basisId || [row.basis, row.earnings].some(amount =>
        !(amount instanceof Money) || amount.isNegative() || !amount.currency.equals(economics.grossAmount.currency) ||
        !amount.amount.fitsScale(amount.currency.minorUnitScale)) || row.basis.compare(lot.basis) > 0 || row.earnings.compare(lot.earnings) > 0)
        fail("EDUCATION_ROTH_LOT_ALLOCATION_INVALID", "The signed allocation exceeds or does not identify an eligible original lot.");
      basisRecovered = basisRecovered.plus(row.basis);
      earnings = earnings.plus(row.earnings);
    }
    if (!basisRecovered.plus(earnings).equals(economics.grossAmount))
      fail("EDUCATION_ROTH_LOT_ALLOCATION_INVALID", "The signed lot allocation must equal the original gross transfer.");
  }
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = run;
  const capacity = ({ maximum, used, ruleSnapshotId }: RothOriginalPayloads["annual"]["capacity"]) => ({ maximum, used, ruleSnapshotId });
  return { posting: immutableConfiguration({ selection, run: { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd },
    gross: economics.grossAmount, basisRecovered, planBasisBefore: snapshot.contributionBasis,
    planValueBefore: snapshot.currentValue, sourceCashBefore: snapshot.unencumberedCash,
    annual: capacity(annual.capacity), compensation: capacity(compensation.capacity) }),
  usage: annual.usage.entries,
  priorDistributions: plan.plan.distributions.map(({ operationId, claimId, gross, basisRecovered }) => ({ operationId, claimId, gross, basisRecovered })),
  };
}

const codec = "d2-education-roth/v1";
const owners = new WeakSet<HouseholdKernelParticipant>();
export const ownsEducationRoth = (participant: HouseholdKernelParticipant): boolean => owners.has(participant);
export function observeEducationRothSources(participants: readonly HouseholdKernelParticipant[] | undefined, run: RunContext): void {
  for (const participant of participants ?? []) if (ownsEducationRoth(participant)) qualifyEducationRoth(participant.economicInputs as EducationRothSelection, run);
}

export function createEducationRothParticipant(input: EducationRothSelection): HouseholdKernelParticipant {
  const selection = educationRothSelection(input), { binding: { identity, event } } = selection;
  const at = instant(`${event.effectiveAt}T00:00:00.000Z`), id = "d2_education_roth";
  const accountIds = [...new Set([identity.sourceAccountId, identity.planAccountId, identity.destinationAccountId])].map(account => domainId("account", account));
  const participant = Object.freeze({ id, version: codec, portableCodec: codec, economicInputs: selection,
    prepare: (context, period, _opening, _work, tier) => ({ id, operations: at < period.start || at >= period.end ? [] : [{
      descriptor: { id: event.operationId, domain: "education", operationClass: "education:529_roth_transfer", sequencingInstant: at,
        dependsOn: [], resourceAccesses: accountIds.map(accountId => ({ kind: "account_cash", accountId,
          mode: accountId === identity.destinationAccountId ? "produce" : "consume" })), traceRefs: [] },
      execute: candidate => {
        const transaction = applyEducationRothAtomically(candidate.state, selection, context);
        if (tier === "summary") {
          const sink = new SummaryOperationSink(context.baseCurrency);
          sink.transaction(transaction);
          return { ...candidate, facts: { summary: { evidence: sink.snapshot() } } };
        }
        return { ...candidate, facts: { transactions: [transaction] } };
      },
    }] }),
    observe: (descriptor, _facts, runtime) => {
      if (descriptor.id !== event.operationId && descriptor.sequencingInstant === at &&
          (iraCapacityWorkOwner(descriptor) === identity.beneficiaryId || descriptor.resourceAccesses.some(access => accountIds.includes(access.accountId))))
        fail("HOUSEHOLD_CONTENTION_UNRESOLVED", "Same-instant 529 Roth transfer and potentially shared IRA or plan work require an independently authorized order.");
      return runtime;
    },
  } satisfies HouseholdKernelParticipant);
  owners.add(participant);
  return participant;
}
registerHouseholdParticipantCodec({ codec, restore: selection => createEducationRothParticipant(selection as EducationRothSelection), owns: ownsEducationRoth });
registerHouseholdCallbackOwner("education_roth", participant => owners.has(participant as HouseholdKernelParticipant));
