import { civilDate, instant, type CivilDate } from "../../../../src/time/index.js";
import { money, Ratio, RoundingPolicy } from "../../../../src/values/index.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { immutableConfiguration } from "../../../../src/simulation/r3/compiledHousehold.js";
import type { MedicareCoordinationRequest, SsaDeductionTerms } from "../../../../src/simulation/d2/health/medicare/coordination/index.js";
import { irmaaOriginalDigest, proposeOriginalIrmaa, type IrmaaOriginals, type Original,
  type OriginalDetermination, type OriginalLifeEvent, type OriginalQuery } from "../../../../src/simulation/d2/health/medicare/originalBinding/index.js";
import type { EffectivePeriod, MedicareElection, PremiumSource } from "../../../../src/simulation/d2/health/premiums/index.js";
import { registerMedicareBankIrmaaOriginals, type MedicareBankIrmaaPin } from "../../../../src/simulation/d2/integration/medicareBank/originalSources.js";
import { medicareRouteHistoryDigest, medicareRouteOriginalDigest, medicareRouteOriginalVersion as version, registerMedicareRouteOriginalProvider,
  type MedicareRouteOriginalDocument, type MedicareRouteOriginalInventory, type MedicareRouteOriginalProvider,
  type MedicareRouteOriginalPublication, type MedicareRouteOriginalReference, type MedicareRouteQuery } from "../../../../src/simulation/d2/integration/medicareRoutes/index.js";
import { coordinateSocialSecurity } from "../../../../src/simulation/d2/retirement/benefits/coordination/index.js";
import type { SsaOriginalHistory, SsaOriginalProvider, SsaOriginalPublication } from "../../../../src/simulation/d2/retirement/benefits/ssaOriginalBinding/index.js";
import { pin, publication } from "../../retirement/benefits/ssaOriginalBinding/publicationFixtures.js";
import { bank, household, person, request, source } from "../medicareBank/scenario.js";

export const cutoff = instant("2026-01-01T00:00:00.000Z");
export const published = instant("2025-12-08T00:00:00.000Z");
export const observation = { asOf: instant("2026-07-02T00:00:00.000Z"), dataCutoff: instant("2026-07-01T00:00:00.000Z") };
export const birthDate = civilDate("1950-01-02");
const size = (value: unknown) => new TextEncoder().encode(canonicalSerialize(value)).byteLength;
/** Count exact canonical bytes without reserializing an immutable published
 * document on every synthetic read. Live edits still use their actual bytes. */
export function publicationByteMeter() {
  const lengths = new WeakMap<object, number>();
  let immutableBytesRead = 0;
  const readOriginal = (original: object) => {
    const length = lengths.get(original) ?? size(original);
    immutableBytesRead += length;
    return length;
  };
  return {
    publish<T extends object>(value: T): T {
      const original = immutableConfiguration(value);
      lengths.set(original, size(original));
      return original;
    },
    inventory(inventory: { readonly originals: readonly object[] }): number {
      return size({ ...inventory, originals: [] }) + Math.max(0, inventory.originals.length - 1) +
        inventory.originals.reduce((sum, row) => sum + readOriginal(row), 0);
    },
    readOriginal,
    immutableBytesRead: () => immutableBytesRead,
  };
}
const counter = () => ({ reads: 0, bytes: 0 });
const keys = ["rules", "enrollments", "returns", "determinations", "lifeEvents"] as const;
type LegalPort = typeof keys[number];
type LegalFacts = { [K in LegalPort]: NonNullable<ReturnType<IrmaaOriginals[K]>>["originals"] };
const legalKey = (query: OriginalQuery) => JSON.stringify([query.personId, query.coverageId, query.part, query.period.start]);
const original = <T>(issuer: Original<T>["issuer"], s: PremiumSource, claimId: string, value: T): Original<T> =>
  ({ issuer, sourceId: s.ruleSnapshotId, version: s.version, claimId, publishedAt: published, knownAt: published,
    publication: s.sourcePublication, supersedes: [], value });

interface MemberOptions {
  readonly taxWithholding?: string;
  readonly elected?: readonly MedicareElection[];
  readonly ssaParts?: readonly MedicareElection[];
  readonly gross?: string;
  readonly base?: Partial<Record<MedicareElection, string>>;
  readonly surcharge?: { readonly b: string; readonly d: string };
  readonly award?: boolean;
  readonly grant?: boolean;
  readonly bankPayer?: number;
  readonly ssaEvidenceVersion?: string;
  readonly ssaColaFactor?: string;
  readonly magi?: string;
}
let sequence = 0;
export function publishers(options: { readonly registerSsa?: boolean; readonly registerLegal?: boolean;
  readonly namespaceCoverages?: boolean;
  readonly routeObservation?: Pick<MedicareRouteQuery, "asOf" | "dataCutoff">;
  readonly readRunScope?: MedicareRouteOriginalProvider["readRunScope"];
  readonly readRunScopeFreshness?: MedicareRouteOriginalProvider["readRunScopeFreshness"] } = {}) {
  const routeObservation = options.routeObservation ?? { asOf: cutoff, dataCutoff: cutoff };
  const id = `route-publisher-${++sequence}`;
  const legalId = `${id}:legal`, a1Id = `${id}:a1`;
  const routeBook = new Map<string, MedicareRouteOriginalPublication[]>();
  const a1Book = new Map<string, SsaOriginalPublication[]>();
  const legalBook = new Map<string, LegalFacts>();
  const wire = publicationByteMeter();
  const meter = { route: counter(), a1: counter(), rules: counter(), enrollments: counter(), returns: counter(),
    determinations: counter(), lifeEvents: counter() };
  const controls: {
    route?: (inventory: MedicareRouteOriginalInventory, count: number) => MedicareRouteOriginalInventory | undefined;
    a1?: (history: SsaOriginalHistory, count: number) => SsaOriginalHistory | undefined;
    beforeLegal?: (kind: LegalPort, query: OriginalQuery, count: number) => void;
  } = {};
  const route: MedicareRouteOriginalProvider = { publisherId: id,
    ...(options.readRunScope === undefined ? {} : { readRunScope: options.readRunScope }),
    ...(options.readRunScopeFreshness === undefined ? {} : { readRunScopeFreshness: options.readRunScopeFreshness }),
    readOriginals: query => {
    const count = ++meter.route.reads;
    if (query.householdId !== household) return undefined;
    const originals = routeBook.get(query.period.start)?.filter(o => o.knownAt <= query.dataCutoff);
    if (!originals) return undefined;
    const last = [...originals].sort((a, b) => a.knownAt < b.knownAt ? 1 : -1)[0];
    const inventory: MedicareRouteOriginalInventory = { version, publisherId: id, query, completeness: "complete",
      checkedAt: query.asOf, completeThrough: query.dataCutoff,
      activeRevisionId: last?.status === "active" ? last.revisionId : null, originals };
    meter.route.bytes += wire.inventory(inventory);
    return controls.route ? controls.route(inventory, count) : inventory;
  } };
  const a1: SsaOriginalProvider = { publisherId: a1Id, readOriginals: query => {
    const count = ++meter.a1.reads;
    const history: SsaOriginalHistory = { query, publisherId: a1Id, authority: "verified_original_inventory",
      completeness: "complete", checkedAt: query.knownAt, completeThrough: query.dataCutoff,
      originals: (a1Book.get(query.recipientPersonId) ?? []).filter(o =>
        o.householdId === query.householdId && o.knownAt <= query.knownAt && o.publishedAt <= query.dataCutoff), revisions: [] };
    const answer = controls.a1 ? controls.a1(history, count) : history;
    if (answer !== undefined) meter.a1.bytes += controls.a1 === undefined ? wire.inventory(answer) : size(answer);
    return answer;
  } };
  const legalInventory = <K extends LegalPort>(kind: K, query: OriginalQuery,
    select: (docs: LegalFacts[K]) => LegalFacts[K] = docs => docs) => {
    const count = ++meter[kind].reads;
    controls.beforeLegal?.(kind, query, count);
    const docs = legalBook.get(legalKey(query))?.[kind];
    if (!docs) return undefined;
    const inventory = { query, complete: true as const, originals: select(docs) };
    meter[kind].bytes += wire.inventory(inventory);
    return inventory;
  };
  const legal: IrmaaOriginals = {
    rules: q => legalInventory("rules", q),
    enrollments: q => legalInventory("enrollments", q),
    returns: (q, year) => legalInventory("returns", q, docs => docs.filter(doc => doc.value.income.taxYear === year)),
    determinations: q => legalInventory("determinations", q),
    lifeEvents: (q, claim) => legalInventory("lifeEvents", q, docs => docs.filter(doc => doc.claimId === claim)),
  };
  if (options.registerLegal !== false) registerMedicareBankIrmaaOriginals(legalId, legal);
  registerMedicareRouteOriginalProvider(route, options.registerSsa === false ? [] : [a1]);

  function authorSsaOriginal(period: EffectivePeriod, member: string, gross: string,
    availableOn?: CivilDate, evidenceVersion?: string, colaFactor?: string) {
    const benefit = publication(member);
    const entitlement = benefit.recipient.quotes[0]!;
    const { award, evidence } = entitlement;
    const { quote, cola, verifiedAward } = award;
    if (!quote || !cola || !verifiedAward) throw new Error("Independent A1 fixture is missing required award evidence");
    const revisedSource = evidenceVersion === undefined ? undefined : { ...evidence.source, version: evidenceVersion };
    const originalChanges = colaFactor === undefined ? cola.changes : [{ year: 2026, effectiveAt: quote.dollarBasisAt,
      source: cola.source, factor: Ratio.parse(colaFactor), rounding: RoundingPolicy.currency(2, "half_up") }];
    const changes = revisedSource === undefined ? originalChanges : originalChanges.map(change => ({
      ...change, source: { ...change.source, version: revisedSource.version },
    }));
    const ssa: SsaOriginalPublication = { ...benefit, publisherId: a1Id, sourceId: `${member}:ssa:${period.start}`,
      originalId: `${member}:original:${period.start}`, householdId: household, eventPeriod: period,
      ...(availableOn === undefined ? {} : { publishedAt: availableOn, asOf: availableOn, knownAt: availableOn }),
      recipient: { ...benefit.recipient, quotes: [{ ...entitlement, evidence: { ...evidence, source: revisedSource ?? evidence.source },
        award: { ...award, householdId: household, calendarSource: revisedSource ?? award.calendarSource,
          quote: { ...quote, grossAmount: money(gross), source: revisedSource ?? quote.source },
          cola: { ...cola, source: revisedSource ?? cola.source, changes },
          verifiedAward: { ...verifiedAward, source: revisedSource ?? verifiedAward.source } } }] } };
    const published = wire.publish(ssa);
    a1Book.set(member, [...(a1Book.get(member) ?? []).filter(o => o.sourceId !== ssa.sourceId), published]);
    return published;
  }

  function authorMember(month: string, n: number, settings: MemberOptions) {
    const { elected = ["part_b", "part_d"], ssaParts = ["part_b"], gross = "1500", award = true, grant = false,
      surcharge = { b: "20", d: "30" }, base = { part_b: "60", part_d: "90" },
      bankPayer = n, ssaEvidenceVersion, magi } = settings;
    const originalFacts = request(month, elected, n, surcharge, base);
    const coverageId = (coverage: string) => options.namespaceCoverages ? `${id}:${coverage}` : coverage;
    const facts = options.namespaceCoverages ? { ...originalFacts,
      premiums: { ...originalFacts.premiums,
        coverages: originalFacts.premiums.coverages.map(c => ({ ...c, id: coverageId(c.id) })),
        coordination: originalFacts.premiums.coordination.map(c => ({ ...c, coverageIds: c.coverageIds.map(coverageId) })) },
      irmaa: { ...originalFacts.irmaa, enrollments: originalFacts.irmaa.enrollments.map(e => ({ ...e, coverageId: coverageId(e.coverageId) })) },
      inventories: originalFacts.inventories.map(inv => ({ ...inv, parts: inv.parts.map(p => p.status === "elected"
        ? { ...p, coverageId: coverageId(p.coverageId) } : p) })) } : originalFacts;
    const { period } = facts.premiums, year = Number(month.slice(0, 4));
    const member = person(n);
    const ssa = award ? authorSsaOriginal(period, member, gross, undefined, ssaEvidenceVersion, settings.ssaColaFactor) : undefined;
    const ssaPins = ssa ? [{ ...pin(ssa), dataCutoff: civilDate(routeObservation.dataCutoff.slice(0, 10)) }] : [];
    const coordination = ssa ? coordinateSocialSecurity({ householdId: household, horizon: period,
      knownAt: civilDate(`${month}-15`), recipients: [ssa.recipient] }) : undefined;
    const payment = coordination?.proposals[0];
    if (coordination && !payment) throw new Error(`Independent A1 fixture failed: ${JSON.stringify(coordination.diagnostics)}`);
    const awards = payment ? [payment.quotedAward] : [];
    const deductionTerms: SsaDeductionTerms[] = [];
    const coverages = facts.premiums.coverages.map(c => {
      const part = c.medicare!.premiumFor, evidence = source("collection_route", year);
      if (ssaParts.includes(part) && payment) {
        const amount = c.quote.member.plus(money(part === "part_b" ? surcharge.b : part === "part_d" ? surcharge.d : "0"));
        deductionTerms.push({ ...period, householdId: household, personId: member, part, coverageId: c.id,
          benefitId: payment.quotedAward.awardId, recipientId: c.recipientId, permittedAmount: amount,
          source: source("ssa_medicare_deduction", year) });
        return { ...c, route: { kind: "ssa_benefit_deduction_pending" as const, payerId: member,
          benefitId: payment.quotedAward.awardId, evidence } };
      }
      return { ...c, route: { kind: "aftertax_bank" as const, payerId: person(bankPayer), sourceAccountId: bank(bankPayer), evidence },
        quote: { ...c.quote, schedule: { ...c.quote.schedule, anchor: civilDate(`${month}-03`) } } };
    });
    const banks = coverages.some(c => c.route.kind === "aftertax_bank") ? [{ ...facts.banks[0]!,
      accountId: bank(bankPayer), ownerIds: [person(bankPayer)] }] : [];

    const { irmaa: law } = facts;
    const { taxReturnRef, ...reportedIncome } = law.histories[0]!;
    const income = magi === undefined ? reportedIncome : { ...reportedIncome, magi: money(magi) };
    const taxReturn = { ...income, taxReturnRef };
    const rule = law.rules[0]!;
    const override = { ...income, ...period, applicableRuleSnapshotId: rule.source.ruleSnapshotId,
      premiumTaxYear: year, authority: "SSA" as const, qualification: "verified_legal_determination" as const,
      lifeEventRef: `life:${member}`, determinationId: `grant:${member}`, incomeReference: `revised:${member}`,
      source: source("irmaa_override", year) };
    const hasLegal = law.enrollments.length > 0;
    const irmaa = { ...law, rules: hasLegal ? law.rules : [], histories: hasLegal && !grant ? [taxReturn] : [],
      overrides: hasLegal && grant ? [override] : [] };
    const irmaaPins: MedicareBankIrmaaPin[] = law.enrollments.map(enrollment => {
      const { coverageId, part } = enrollment;
      const c = coverages.find(item => item.id === coverageId)!;
      const q: OriginalQuery = { householdId: household, personId: member, part, birthDate, coverageId,
        premiumTaxYear: year, period, knownAt: routeObservation.dataCutoff, eventAt: instant(`${c.quote.schedule.anchor}T00:00:00.000Z`) };
      legalBook.set(legalKey(q), {
        rules: [wire.publish(original("CMS", rule.source, "cms:synthetic-table", { rule, permittedLifeEvents: ["retirement"] }))],
        enrollments: [wire.publish(original("CMS", enrollment.source, `cms:${coverageId}`, { enrollment, birthDate,
          eligibility: period, eligible: true }))],
        returns: grant ? [] : [wire.publish(original("IRS", income.source, `irs:${taxReturnRef}`, { income: taxReturn,
          filedAt: published, status: "filed" }))],
        determinations: grant ? [wire.publish(original<OriginalDetermination>("SSA", override.source, override.determinationId,
          { override: { ...override, qualification: "unqualified" }, granted: true,
            legalBasis: "synthetic adjudication", lifeEventClaimId: override.lifeEventRef }))] : [],
        lifeEvents: grant ? [wire.publish(original<OriginalLifeEvent>("SSA", override.source, override.lifeEventRef,
          { householdId: household, personId: member, kind: "retirement", occurredAt: published, legalEvidence: "synthetic document" }))] : [],
      });
      const { candidates, diagnostics } = proposeOriginalIrmaa({ events: [q], originals: legal, deaths: [] });
      if (candidates.length !== 1 || diagnostics.length) throw new Error(JSON.stringify(diagnostics));
      return { publisherId: legalId, query: q, candidateDigest: irmaaOriginalDigest(candidates[0]) };
    });
    const authored: MedicareCoordinationRequest = { ...facts, irmaa, banks, awards, deductionTerms,
      premiums: { ...facts.premiums, coverages, coordination: coverages.length > 1 ? facts.premiums.coordination : [] } };
    return { authored, irmaaPins, ssaPins, payment, ssa };
  }

  const address = (query: MedicareRouteQuery, doc: MedicareRouteOriginalPublication): MedicareRouteOriginalReference => ({
    version, publisherId: id, sourceId: doc.sourceId, revisionId: doc.revisionId, digest: medicareRouteOriginalDigest(doc), query,
    historyDigest: medicareRouteHistoryDigest(id, query,
      (routeBook.get(query.period.start) ?? []).filter(o => o.knownAt <= query.dataCutoff)),
  });
  function author(month = "2026-06", options: readonly MemberOptions[] = [{}]) {
    const members = options.map((config, n) => authorMember(month, n, config));
    const first = members[0]!.authored;
    const combined: MedicareCoordinationRequest = {
      premiums: { ...first.premiums, memberIds: members.map((_, n) => person(n)),
        coverages: members.flatMap(m => m.authored.premiums.coverages),
        coordination: members.flatMap(m => m.authored.premiums.coordination) },
      irmaa: { ...first.irmaa, personIds: members.map((_, n) => person(n)),
        enrollments: members.flatMap(m => m.authored.irmaa.enrollments),
        histories: members.flatMap(m => m.authored.irmaa.histories), overrides: members.flatMap(m => m.authored.irmaa.overrides),
        rules: members.find(m => m.authored.irmaa.rules.length)?.authored.irmaa.rules ?? [] },
      inventories: members.flatMap(m => m.authored.inventories),
      banks: [...new Map(members.flatMap(m => m.authored.banks).map(b => [b.accountId, b])).values()],
      awards: members.flatMap(m => m.authored.awards), deductionTerms: members.flatMap(m => m.authored.deductionTerms),
    };
    const doc: MedicareRouteOriginalPublication = { version, sourceId: `route:${month}`, revisionId: "v1",
      issuer: "synthetic-route-authority", publishedAt: published, knownAt: published, status: "active",
      document: { request: combined, irmaaPins: members.flatMap(m => m.irmaaPins), ssaPins: members.flatMap(m => m.ssaPins) } };
    const query = { householdId: household, period: first.premiums.period, ...routeObservation };
    routeBook.set(query.period.start, [wire.publish(doc)]);
    return { doc, query, ref: address(query, doc), members, payments: members.flatMap(m => m.payment ? [m.payment] : []),
      republish: (document: MedicareRouteOriginalDocument) => {
        const replacement = { ...doc, document };
        routeBook.set(query.period.start, [replacement]);
        return address(query, replacement);
      },
      history: (originals: MedicareRouteOriginalPublication[]) => routeBook.set(query.period.start, originals) };
  }
  return { author, authorSsaOriginal, controls, meter, route, a1, legal, legalBook, legalKey, address,
    immutableBytesRead: wire.immutableBytesRead, resetMeter: () => {
    for (const value of Object.values(meter)) Object.assign(value, counter());
  } };
}

export const legalPorts = keys;
