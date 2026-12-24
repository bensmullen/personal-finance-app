import { addPersonalObject, type JsonObject, type PersonalDraft } from "../../../../../src/application/personalMvp.js";
import { registerFixedIncomeEEPublisher, registerFixedIncomeTipsPublishers, type FixedIncomeSelection } from "../../../../../src/simulation/d2/fixedIncome/settlementQualification.js";
import { eeRequestDigest, type EEOriginal } from "../../../../../src/simulation/d2/fixedIncome/seriesEE/sourceBinding/index.js";
import type { EESource } from "../../../../../src/simulation/d2/fixedIncome/seriesEE/index.js";
import { decimal, money, RoundingPolicy } from "../../../../../src/values/index.js";
import { fixture as tipsFixture, pin as tipsPin } from "../../../fixedIncome/tips/originalBinding/fixtures.js";
import type { TipsOriginalQuery, TipsOriginalRole, TipsRoleOriginal } from "../../../../../src/simulation/d2/fixedIncome/tips/originalBinding/index.js";
import { date, family, start, type installBank, type meter } from "./household.js";

export const eePublication = "Synthetic Cedar EE capitalization and redemption schedule";
export function installTreasury(key: string, bank: ReturnType<typeof installBank>,
  work: ReturnType<typeof meter>, options: {
    badQuote?: boolean; accrual?: boolean; missingTipsLaw?: boolean; currentElection?: boolean; maturity?: boolean;
  } = {}) {
  const owner = { householdId: family.household, personId: family.retiree, bankAccountId: family.checking,
    wrapperId: family.brokerage, holdingId: family.tips };
  const template = tipsFixture(`cedar:${key}`, options.maturity ?? false, owner, !options.maturity);
  // Ref CPI on January 15 is 100 + (112.4 - 100) * 14 / 31 = 105.6.
  const tips: typeof template = { ...template, cpi: { ...template.cpi, payload: { ...template.cpi.payload,
    observations: template.cpi.payload.observations.map((row, index) => ({ ...row,
      value: decimal(options.maturity ? index === 0 ? "110" : "94.25" : index === 0 ? "100" : "112.4") })),
  } } };
  const roles = ["security", "terms", "ownership", "basis", "funding", "cpi", "law", "history"] as const;
  const book = Object.fromEntries(roles.map(role => [role, { ...tips[role],
    producerId: `cedar-tips:${key}:${role}` }])) as typeof tips;
  const control: { eeWithdrawn?: boolean; tipsLawWithdrawn?: boolean } = { tipsLawWithdrawn: options.missingTipsLaw ?? false };
  const wrap = <K extends TipsOriginalRole>(role: K) => {
    const source: TipsRoleOriginal<K> = book[role];
    return { authority: role, producerId: source.producerId, read: (query: TipsOriginalQuery) => {
      const record = query.sourceId !== source.sourceId || role === "law" && control.tipsLawWithdrawn ? undefined : source;
      return work.read(`TIPS:${role}`, record, record === undefined ? [] : [record]);
    } };
  };
  registerFixedIncomeTipsPublishers({ security: wrap("security"), terms: wrap("terms"), ownership: wrap("ownership"),
    basis: wrap("basis"), funding: wrap("funding"), cpi: wrap("cpi"), law: wrap("law"), history: wrap("history") });
  const issueMonth = date("2025-12-01");
  const opening = date(start);
  const effectiveAt = date(options.accrual ? "2026-02-01" : "2026-01-23");
  const election = options.currentElection ? "current_accrual" : "redemption";
  const alreadyRecognized = options.currentElection ? "2.41" : "0";
  const law = (id: string, jurisdiction = "US"): EESource => ({
    sourceId: `cedar-ee:${id}`, ruleSnapshotId: `cedar-ee:${id}:1`, ruleFamily: "series_ee",
    sourcePublication: eePublication, authority: "externally_verified", publishedAt: issueMonth,
    asOf: issueMonth, version: "1", jurisdiction, start: issueMonth, endExclusive: date("2029-01-01"),
    projectionStatus: "verified",
  });
  const original: EEOriginal = {
    sourceId: "cedar-issued-ee", version: "1", status: "active",
    request: {
      lot: { ...owner, holdingId: family.ee, beneficiaryId: family.worker, bondId: "cedar-ee-001",
        lotId: "cedar-ee-lot", basisId: "cedar-ee-basis", taxBucket: "taxable", stateJurisdiction: "US:NY",
        localJurisdiction: "US:NY:NYC", fundingAccountId: family.personal, issueMonth, purchaseDate: issueMonth,
        acquisitionDate: issueMonth, face: money("500"), purchaseCost: money("240.99"), acquisitionCost: money("240.99"),
        treatment: "ordinary_original_owner", source: law("lot"),
        destination: { accountId: family.checking, personId: family.retiree, wrapperId: family.brokerage, kind: "wrapper_cash" },
        opening: { at: opening, carrying: money("243.40"), purchaseBasis: money("240.99"),
          recognizedFederalInterest: money(alreadyRecognized), election, redeemed: false, source: { ...law("opening"), asOf: opening } },
      },
      period: { start: opening, endExclusive: date(options.accrual ? "2026-03-01" : "2026-02-01") },
      effectiveAt, knownAt: effectiveAt, action: options.accrual ? "valuation" : "redemption",
      rule: { issueMonth, source: law("terms"), method: "fixed_issue_schedule", posting: "monthly_interest_rounded_then_capitalized",
        interestRounding: new RoundingPolicy(2, "half_up"), capitalizationMonths: 1, stopAccruingAt: date("2026-03-01"),
        firstRedeemableAt: opening, penalty: { endExclusive: opening, forfeitureMonths: 1, treatment: "last_monthly_interest_only" },
        guarantee: null, schedule: [
          { start: issueMonth, endExclusive: opening }, { start: opening, endExclusive: date("2026-02-01") },
          { start: date("2026-02-01"), endExclusive: date("2026-03-01") },
        ].map(span => ({ ...span, periodRate: decimal("0.01"), capitalize: true, source: law("terms") })),
      },
      taxRules: ["US", "US:NY", "US:NY:NYC"].map(jurisdiction => ({ issueMonth, election, source: law(`law:${jurisdiction}`, jurisdiction),
        treatment: jurisdiction === "US" ? "federal_interest_less_previously_recognized" : "state_local_exempt" })),
      ...(options.accrual ? {} : { redemptionQuote: { quoteId: "cedar-ee-quoted-redemption", at: effectiveAt,
        amount: money(options.badQuote ? "243.41" : "243.40"), source: { ...law("quote"), asOf: effectiveAt } } }),
    },
  };
  const publisherId = `cedar-ee:${key}`;
  registerFixedIncomeEEPublisher(publisherId, id => {
    const record = id !== original.sourceId || control.eeWithdrawn ? undefined : original;
    return work.read("EE", record, record === undefined ? [] : [record]);
  });
  const { householdId, personId, wrapperId, holdingId, lotId, basisId, bondId, purchaseDate } = original.request.lot;
  const selections: readonly FixedIncomeSelection[] = [{
    family: "tips", binding: tipsPin(book), bank: bank.route("tips-coupon", family.retiree, family.checking, "credit"),
  }, {
    family: "series_ee", publisherId, binding: { occurrenceId: "cedar-ee-occurrence", sourceId: original.sourceId,
      sourceVersion: original.version, digest: eeRequestDigest(original.request),
      identity: { householdId, personId, wrapperId, holdingId, lotId, basisId, bondId, issueMonth, purchaseDate },
      action: original.request.action, effectiveAt, knownAt: effectiveAt, period: original.request.period },
    ...(options.accrual ? {} : { bank: bank.route("ee-redemption", family.retiree, family.checking, "credit") }),
  }];
  function holdings(model: PersonalDraft): PersonalDraft {
    let result = addPersonalObject(model, "Account", family.brokerage, {
      name: "Cedar Treasury lots", owner_id: family.retiree, account_type: "taxable_brokerage",
      tax_treatment: "taxable", opening_date: start, opening_balance: "0",
    });
    for (const { id, subtype, lotId, acquired, basis } of [
      { id: family.tips, subtype: "tips", lotId: book.ownership.identity.lotId, acquired: "2025-07-15", basis: "1000.00" },
      { id: family.ee, subtype: "series_ee", lotId: "cedar-ee-lot", acquired: "2025-12-01", basis: "240.99" },
    ]) {
      result = addPersonalObject(result, "Investment", id, {
        account_id: family.brokerage, owner_id: family.retiree, investment_type: "bond", instrument_subtype: subtype,
        quantity: "1", cost_basis: basis, acquisition_date: acquired, tax_lots: [{ id: lotId, acquired, quantity: "1", basis }],
      });
    }
    return { ...result, objects: { ...result.objects, Investment: result.objects.Investment!.map(item => {
      const row = item as JsonObject;
      const price = row.investment_id === family.tips ? "1000.00" : "243.40";
      return { ...row, price, market_value: price };
    }) } };
  }
  return { selections, control, holdings };
}
