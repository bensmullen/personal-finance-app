import { canonicalSerialize, runId } from "../../../../../src/simulation/run.js";
import { registerHouseholdPensionOriginals,
  type HouseholdPensionSelection } from "../../../../../src/simulation/d2/retirement/benefits/pensionOriginalBinding/household.js";
import { pensionInventoryDigest, pensionOriginalDigest, pensionPublisherFrontierVersion, type PensionFrontierProvider,
  type PensionFrontierQuery, type PensionFrontierRole, type PensionIdentity, type PensionOriginalInventory,
  type PensionOriginalPayloads, type PensionOriginalPublication, type PensionOriginalQuery, type PensionPublisherFrontier,
  type PensionOriginalRole } from "../../../../../src/simulation/d2/retirement/benefits/pensionOriginalBinding/index.js";
import type { BenefitSource } from "../../../../../src/simulation/d2/retirement/benefits/index.js";
import { captureSourceData } from "../../../../../src/simulation/r3/compiledHousehold.js";
import { money } from "../../../../../src/values/index.js";
import { nativeMonthBook } from "../../medicareRoutes/nativeMonthScenario.js";
import { at, date, family, horizon, start, type installBank, type meter } from "./household.js";

export const pensionEntitlement = "cedar-foundry-earned-pension";
const roles = ["plan", "bank", "legal", "history"] as const;
export function installPension(key: string, run: string, months: number,
  bank: ReturnType<typeof installBank>, counter: ReturnType<typeof meter>, installFrontiers = true) {
  const { periods, end } = horizon(months);
  const eventPeriod = { start: date(start), endExclusive: date(end) };
  const published = date("2025-12-05");
  const identity = { householdId: family.household, participantPersonId: family.retiree,
    workerRecordPersonId: family.retiree, beneficiaryId: family.worker, entitlementId: pensionEntitlement,
    pensionId: "cedar-foundry-db", planId: "cedar-foundry-plan", sponsorId: "cedar-foundry" } satisfies PensionIdentity;
  const publisher = (role: PensionOriginalRole) => `cedar-pension:${key}:${role}`;
  const source = (role: PensionOriginalRole): BenefitSource => ({ ruleSnapshotId: `cedar-foundry:${role}:2026`,
    jurisdiction: "US", ruleFamily: "pension", sourcePublication: `cedar:${role}`,
    asOf: published, version: "1", projectionStatus: "verified" });
  const electionId = "cedar-whole-life-election";
  const instructionId = "cedar-foundry-direct-deposit";
  const institutionId = "cedar-credit-union";
  const form = "whole life";
  // This award commences in January. The original inventory includes every
  // installment from commencement through the publisher's observed cutoff.
  const paymentDates = periods.map(period => date(`${period.start.slice(0, 7)}-19`));
  const claimId = (day: string) =>
    JSON.stringify(["d2-quoted-benefit/v1", family.household, identity.entitlementId, family.retiree, day]);
  const plan = source("plan");
  const gross = money("739.47"), withheld = money("37.16"), net = money("702.31");
  const payloads: PensionOriginalPayloads = {
    plan: { employeeBasis: "none", paymentMethod: "quoted_whole_installment", award: {
      awardId: "cedar-pension-award", benefitKind: "pension", ...identity, recipientPersonId: family.retiree,
      claimingMonth: date(start), commencement: paymentDates[0]!, frequency: "monthly", invalidDayPolicy: "skip",
      calendarSource: plan, quote: { recipientPersonId: family.retiree, workerRecordPersonId: family.retiree,
        claimingMonth: date(start), electionId, adjustmentOrder: "claiming_then_cola_then_continuation", grossAmount: gross,
        asOf: published, dollarBasisAt: published, basis: "post_election", source: plan, coveredHorizon: eventPeriod },
      cola: { source: plan, coveredHorizon: { ...eventPeriod, start: published }, changes: [] },
      election: { electionId, form, beneficiaryId: identity.beneficiaryId, source: plan },
    } },
    bank: { signedBy: publisher("bank"), institutionId, confirmations: paymentDates.map(effectiveAt => ({
      pensionId: identity.pensionId, planId: identity.planId, sponsorId: identity.sponsorId,
      entitlementId: identity.entitlementId, confirmationId: `cedar-confirmation:${effectiveAt}`,
      paymentId: `cedar-payment:${effectiveAt}`, receiptId: `cedar-receipt:${effectiveAt}`,
      recipientPersonId: family.retiree, effectiveAt, authorizedAt: effectiveAt, fundedAt: effectiveAt,
      publishedAt: effectiveAt, knownAt: effectiveAt, authorizationId: `cedar-authority:${effectiveAt}`,
      fundingId: `cedar-funding:${effectiveAt}`, instructionId, electionId, electedForm: form, status: "posted",
      gross, net, withholding: [{ jurisdiction: "US:FEDERAL", taxYear: effectiveAt.slice(0, 4),
        payeeId: "synthetic-tax-authority", amount: withheld }],
      route: { kind: "bank", institutionId, destinationAccountId: family.checking, accountKind: "checking",
        householdId: family.household, ownerPersonIds: [family.retiree] },
    })) },
    legal: { instructions: [{ ...identity, instructionId, recipientPersonId: family.retiree,
      electionId, electedForm: form, institutionId, destinationAccountId: family.checking,
      accountKind: "checking", ownerPersonIds: [family.retiree] }] },
    history: { entitlementId: identity.entitlementId, covered: eventPeriod, installments: paymentDates.map(effectiveAt => ({
      effectiveAt, recipientPersonId: family.retiree, status: "unpaid",
      claimId: claimId(effectiveAt),
    })) },
  };
  const publications = roles.map(role => {
    const observed = role === "bank" ? date(end) : published;
    // Each role owns a complete immutable book. Only the BANK publisher
    // certifies the collected cash after the last installment.
    return captureSourceData({ role, publisherId: publisher(role), sourceId: `cedar:${role}`,
      version: "1", originalId: `cedar-original:${role}`, identity, kind: "original", revisesOriginalId: null,
      status: "active", publishedAt: observed, knownAt: observed, eventPeriod, source: source(role),
      payload: payloads[role] } as PensionOriginalPublication);
  });
  const control: { missing?: PensionOriginalRole; secondInstallment?: "bank_cent" | "bank_owner" | "history_missing" } = {};
  const runScope = { runId: run, scenarioId: family.scenario, asOf: at(end), dataCutoff: at(end), horizon: eventPeriod };
  const inventory = (original: PensionOriginalPublication): PensionOriginalInventory => ({
    query: { role: original.role, householdId: family.household, entitlementId: pensionEntitlement,
      knownAt: date(end), dataCutoff: date(end), run: runScope },
    publisherId: original.publisherId, authentication: "authenticated_publisher", completeness: "complete_since_commencement",
    completeThrough: date(end), checkedAt: date(end), originals: [original], revisions: [],
  });
  const providers = publications.map(original => {
    const book = inventory(original);
    const scope = canonicalSerialize(book.query);
    return { role: original.role, publisherId: original.publisherId, readOriginals(query: PensionOriginalQuery) {
      const valid = control.missing !== original.role && canonicalSerialize(query) === scope;
      return counter.read(`pension:${original.role}`, valid ? book : undefined, valid ? [original] : []);
    } };
  });
  type Installment<R extends PensionFrontierRole> = NonNullable<ReturnType<PensionFrontierProvider<R>["readInstallment"]>>["record"];
  function indexed<R extends PensionFrontierRole>(role: R, records: readonly NonNullable<Installment<R>>[],
    observe: (record: NonNullable<Installment<R>>) => Installment<R> | undefined) {
    const original = publications.find(row => row.role === role)!;
    const initial = inventory(original);
    const scope = canonicalSerialize(initial.query);
    const byDay = new Map(records.map(record => [record.effectiveAt, record]));
    let current = initial;
    const makeFrontier = (): PensionPublisherFrontier<R> => ({
      version: pensionPublisherFrontierVersion, query: current.query as PensionFrontierQuery<R>, publisherId: original.publisherId,
      identity, checkedAt: current.checkedAt, completeThrough: current.completeThrough, authentication: "authenticated_publisher",
      completeness: "complete_since_commencement", commencement: paymentDates[0]!,
      epoch: `cedar-${1 + current.revisions.length}`, inventoryDigest: pensionInventoryDigest(current),
    });
    let frontier = makeFrontier();
    const valid = (query: PensionOriginalQuery) => control.missing !== role && canonicalSerialize(query) === scope;
    const port: PensionFrontierProvider<R> = {
      role, publisherId: original.publisherId,
      readOriginals(query) {
        const reply = valid(query) ? current : undefined;
        return counter.read(`pension:${role}`, reply, reply ? [...reply.originals, ...reply.revisions] : [], "seeds");
      },
      readFrontier(query) {
        const reply = valid(query) ? frontier : undefined;
        return counter.read(`pension:${role}`, reply, reply ? [reply] : [], "frontiers");
      },
      readInstallment(query) {
        const { effectiveAt, recipientPersonId, claimId: requestedClaim, ...scopeQuery } = query;
        if (!valid(scopeQuery) || current.revisions.length > 0 ||
            recipientPersonId !== family.retiree || requestedClaim !== claimId(effectiveAt))
          return counter.read(`pension:${role}`, undefined, [], "installments");
        const originalRecord = byDay.get(effectiveAt);
        const record = originalRecord === undefined ? null : observe(originalRecord);
        if (record === undefined) return counter.read(`pension:${role}`, undefined, [], "installments");
        const reply = { query, frontier, record };
        return counter.read(`pension:${role}`, reply, record === null ? [frontier] : [frontier, record], "installments");
      },
    };
    return { port, revise(kind: "withdrawn" | "superseding") {
      current = { ...current, revisions: [...current.revisions, {
        originalId: original.originalId, revisionId: `cedar-${role}-revision-${1 + current.revisions.length}`,
        publishedAt: date(end), knownAt: date(end), kind,
      }] };
      frontier = makeFrontier();
    } };
  }
  // Fault injection changes only the live observation at the addressed
  // occurrence. Complete seed books retain their independently authored rows.
  const credit = indexed("bank", payloads.bank.confirmations, record => {
    if (record.effectiveAt === paymentDates[1]) {
      if (control.secondInstallment === "bank_cent") return { ...record, net: record.net.plus(money("0.01")) };
      if (control.secondInstallment === "bank_owner") return { ...record, recipientPersonId: family.worker };
    }
    return record;
  });
  const history = indexed("history", payloads.history.installments, record =>
    control.secondInstallment === "history_missing" && record.effectiveAt === paymentDates[1] ? undefined : record);
  registerHouseholdPensionOriginals(providers, installFrontiers ? { bank: credit.port, history: history.port } : undefined);
  const address = bank.route("pension-credits", family.retiree, family.checking, "credit");
  return { control, reviseBank: credit.revise, reviseHistory: history.revise,
    selection: { sourceProtocol: pensionPublisherFrontierVersion, bankPublisherId: address.publisherId, bankSourceId: address.sourceId,
    claim: { identity, pins: publications.map(original => ({ role: original.role, publisherId: original.publisherId,
      sourceId: original.sourceId, sourceVersion: original.version, originalId: original.originalId,
      digest: pensionOriginalDigest(original) })) } } satisfies HouseholdPensionSelection["claims"][number] };
}

/** Reuse the existing original-book API with new amounts and route elections.
 * Lee has no SSA election here and pays a separate Part A bill from his BANK. */
let socialSecurity: ReturnType<typeof authorSocialSecurity> | undefined;
export function installSocialSecurity(identity: string, months: number, zero = false) {
  if (socialSecurity === undefined) socialSecurity = authorSocialSecurity(identity, months, zero);
  if (identity !== socialSecurity.identity || months !== socialSecurity.months || zero !== socialSecurity.zero)
    throw new Error("Use the installed SSA publisher cohort for this worker or test file");
  return socialSecurity;
}
function authorSocialSecurity(identity: string, months: number, zero: boolean) {
  const { end } = horizon(months);
  const book = nativeMonthBook({ commonRunId: runId(identity), sourceObservation: { asOf: at(end), dataCutoff: at(end) } });
  const month = book.author("2026-01", [{
    elected: ["part_b"], ssaParts: ["part_b"], gross: zero ? "91.37" : "1277.81",
    base: { part_b: "91.37" }, surcharge: { b: "0", d: "0" }, taxWithholding: zero ? "0" : "28.14",
  }], undefined, () => family.benefitBank);
  // Author the retiree's exclusive BANK request before deriving and signing
  // its expense. The first slot supplies the roster index only.
  const standaloneBank = zero ? book.author("2026-01", [
    { award: false, elected: [] }, { award: false, elected: ["part_a"], base: { part_a: "41.23" } },
  ], request => ({
    ...request,
    premiums: { ...request.premiums, memberIds: [family.retiree],
      coverages: request.premiums.coverages.filter(row => row.memberIds.includes(family.retiree)),
      coordination: request.premiums.coordination.filter(row => row.memberId === family.retiree) },
    // Part A has an original base premium and no B/D IRMAA inputs to consume.
    irmaa: { ...request.irmaa, personIds: [family.retiree],
      enrollments: [], histories: [], rules: [], overrides: [] },
    inventories: request.inventories.filter(row => row.personId === family.retiree),
    banks: request.banks.filter(row => row.accountId === family.personal),
  })) : undefined;
  book.install();
  const ssa = month.input.ssa.map(({ paymentClaimId, ...address }) => ({
    ...address, eventId: `ssa-medicare:${paymentClaimId}`, personId: family.worker, eventAt: at("2026-01-15"),
  }));
  return { book, month, standaloneBank, ssa, identity, months, zero };
}
