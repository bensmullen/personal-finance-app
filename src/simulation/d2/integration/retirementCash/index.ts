import { accountingTransactionId, createAccountingLeg, createAccountingTransaction } from "../../../../accounting/index.js";
import { ValidationError } from "../../../../diagnostics/index.js";
import { domainId, idempotencyKey, type DomainId } from "../../../../identity/index.js";
import { calculationTraceId, calculationTraceRef } from "../../../../lineage/index.js";
import { applyAccountingTransactionAtomically, applyRetirementDistributionAtomically, registerAuthoritativeIdentity, requalifyRetirementDistributionHistory, registerHouseholdCallbackOwner, type RetirementDistributionRecord } from "../../../../state/index.js";
import { civilDate, instant, type Period } from "../../../../time/index.js";
import { Money, USD } from "../../../../values/index.js";
import type { HouseholdKernelParticipant } from "../../../householdExecution.js";
import { applyHouseholdExecutionOverlay, immutableConfiguration, type CompiledHouseholdKernel } from "../../../r3/compiledHousehold.js";
import { registerHouseholdParticipantCodec } from "../../../r3/participantCodec.js";
import type { HouseholdWorkDescriptor } from "../../../intraperiodScheduler.js";
import { SummaryOperationSink } from "../../../r3/summarySink.js";
import { canonicalSerialize, type RunContext } from "../../../run.js";
import { evaluateWithdrawals, type WithdrawalInput, type WithdrawalSource } from "../../retirement/withdrawals/index.js";
import { evaluateWithdrawalRmd, type AuthorizationBundle, type WithdrawalRmdInput } from "../../retirement/withdrawalRmd/index.js";
import { readRetirementRawSource, retirementRawSourceDigest, qualifyRetirementRawSource, qualifyRetirementRecordedSource,
  qualifyRetirementPriorHistory, qualifySelectedRetirementPriorHistory, type RetirementSourceReference } from "./source.js";
import { evaluateRmdObligations, type RmdDistribution } from "../../retirement/distributions/index.js";
import { evaluateFundedRmdSatisfaction as evaluatePersonFundedRmdSatisfaction, type FundedRmdResult } from "./satisfaction.js";
export { registerRetirementRawSourcePort, type RetirementRawSourcePort, type RetirementRawSource } from "./source.js";
/** Native v2 retains allocation evidence; it cannot grant applied RMD credit. */
export function evaluateFundedRmdSatisfaction(...args: Parameters<typeof evaluatePersonFundedRmdSatisfaction>): FundedRmdResult {
  const [reference, state, context, through] = args;
  const records = Object.values(state.retirementDistributionAllocations ?? {});
  if (!records.some(d => d.nativeHousehold)) return evaluatePersonFundedRmdSatisfaction(...args);
  // Validate the full committed history. Scope only the derived evaluation;
  // never fabricate a partial authoritative state with orphaned posting proofs.
  requalifyRetirementDistributionHistory(state, context);
  try {
    const raw = readRetirementRawSource(reference, context);
    if (!raw) return { coverage: "incomplete", reason: "source_unavailable", annual: null };
    const requests = raw.binding.rmd.requests;
    if (requests.some(r => r.aggregation || r.accounts.length !== 1))
      return { coverage: "incomplete", reason: "unsupported_group_journal", annual: null };
    const expected = [...raw.priorOperationIds, ...raw.cash.withdrawals.requests
      .filter(r => at(r.effectiveAt) < through).map(r => r.operationId)];
    const scoped = records.filter(d => d.householdId === raw.cash.withdrawals.householdId
      && (expected.includes(d.operationId) || requests.some(r => r.personId === d.personId
        && r.accounts[0]?.id === d.sourceAccountId
        && (r.taxYear === d.taxYear || d.allocations.some(a => a.satisfiesRmdYear === r.taxYear)))));
    if (raw.cash.withdrawals.requests.some(r => r.bank.householdDestination) || scoped.some(d => d.nativeHousehold))
      return { coverage: "incomplete", reason: "source_not_qualified", annual: null };
    const lastDate = new Date(Date.parse(through) - 1).toISOString().slice(0, 10);
    const asOf = civilDate([lastDate, raw.binding.rmd.asOf, context.dataCutoff.slice(0, 10)].sort()[0]!);
    const baseline = evaluateRmdObligations({ ...raw.binding.rmd, asOf, distributions: [] });
    const incomplete = (reason: NonNullable<FundedRmdResult["reason"]>): FundedRmdResult => ({ coverage: "incomplete", reason, annual: baseline });
    if (new Set(expected).size !== expected.length || !same([...expected].sort(), scoped.map(d => d.operationId).sort()))
      return incomplete("history_incomplete");
    const distributions: RmdDistribution[] = [];
    for (const d of scoped) {
      const historical = readRetirementRawSource(d.source, context);
      const qualified = historical && qualifyRetirementRecordedSource(historical, d.operationId, context, d.source.ruleVersion);
      const proof = state.d2PostedTransactions?.[d.originalPostingProofId];
      if (qualified?.status !== "qualified" || !same(qualified.distribution, d)
        || proof?.registration.kind !== "retirement_cash_distribution" || !same(proof.registration.distribution, d)
        || !state.identities.postedTransactionIds.includes(d.transactionId)) return incomplete("source_not_qualified");
      for (const row of d.allocations) {
        const o = baseline.obligations.find(o => o.id === row.obligationId);
        const r = requests.find(r => r.personId === row.obligation.personId && r.taxYear === row.satisfiesRmdYear
          && r.accounts[0]?.id === row.sourceAccountId);
        if (!o || !r || !o.required.equals(row.obligation.required) || at(o.due) !== row.deadline
          || (r.election === "defer") !== row.deferred || o.ruleSnapshotId !== row.ruleVersion
          || (o.taxYear - Number(r.birthDate.slice(0, 4)) === r.rule!.startAge) !== row.firstYear)
          return incomplete("source_not_qualified");
      }
      const source = historical!.binding.allocations.find(a => a.withdrawalId === d.withdrawalId)?.approval?.rmdSource;
      if (d.allocations.length && !source) return incomplete("source_not_qualified");
      if (source) distributions.push({ transactionId: d.transactionId, personId: d.personId, payerOwnerId: d.personId,
        accountId: d.sourceAccountId, at: civilDate(d.effectiveAt.slice(0, 10)), gross: d.gross, kind: "ordinary",
        authorized: true, funding: "posted_funded", usageRegister: "verified_complete", source,
        allocations: d.allocations.map(a => ({ id: a.allocationId, obligationId: a.obligationId,
          satisfiesRmdYear: a.satisfiesRmdYear, amount: a.amount, historical: true })) });
    }
    const owners = new Set(raw.cash.members.map(m => m.personId));
    const finalYear = Number(new Date(Date.parse(reference.horizon.end) - 1).toISOString().slice(0, 4));
    let horizonComplete = true;
    for (const account of Object.values(state.accounts).filter(a => a.kind === "retirement" && typeof a.ownerId === "string" && owners.has(a.ownerId)))
      for (let year = Number(reference.horizon.start.slice(0, 4)); year <= finalYear; year++)
        if (!requests.some(r => r.taxYear === year && r.personId === account.ownerId && r.accounts[0]?.id === account.id))
          horizonComplete = false;
    const annual = evaluateRmdObligations({ ...raw.binding.rmd, asOf, distributions });
    return immutableConfiguration({ coverage: !horizonComplete || annual.diagnostics.some(d => d.coverage === "incomplete") ? "incomplete" : "complete",
      ...(!horizonComplete ? { reason: "source_not_qualified" as const } : {}), annual });
  } catch { return { coverage: "incomplete", reason: "source_not_qualified", annual: null }; }
}

/** Independent event confirmations, never balances maintained by this adapter. */
export interface RetirementCashConfirmation {
  readonly operationId: string;
  readonly runId: RunContext["runId"];
  readonly period: Period;
  readonly sourceCashBefore: Money;
  readonly bankCashBefore: Money;
  readonly source: WithdrawalSource;
  readonly bankSource: WithdrawalSource;
  /** Exact positive remittances confirmed in the independently published event. */
  readonly withholdingRemittances?: RetirementDistributionRecord["withholdingCredits"];
  readonly reservations: readonly { readonly id: string; readonly amount: Money; readonly source: WithdrawalSource }[];
  readonly ordering: { readonly after: readonly string[]; readonly source: WithdrawalSource };
}
export interface RetirementCashInput {
  /** Lookup addresses only; neither field grants physical posting permission. */
  readonly householdBank?: { readonly publisherId: string; readonly sourceId: string };
  readonly originalSource?: RetirementSourceReference;
  readonly withdrawals: WithdrawalInput;
  readonly members: readonly { readonly personId: string; readonly source: WithdrawalSource }[];
  readonly confirmations: readonly RetirementCashConfirmation[];
  readonly rmd?: { readonly input: WithdrawalRmdInput; readonly bundle: AuthorizationBundle };
  readonly fundedRmd?: RetirementSourceReference & { readonly horizon: Period };
}
export interface RetirementCashDiagnostic {
  readonly seam: "S7";
  readonly sourceEntityPath: string;
  readonly affectedOutput: "retirement_tax" | "rmd_satisfaction";
  readonly coverage: "incomplete";
  readonly diagnosticCode: "RETIREMENT_TAX_INCOMPLETE" | "RETIREMENT_RMD_HISTORY_UNAVAILABLE";
  readonly missingFacts: readonly string[];
}
const participantId = "d2_retirement_cash";
const ownedParticipants = new WeakSet<object>();
registerHouseholdCallbackOwner("retirement_cash", participant => ownedParticipants.has(participant));
const same = (a: unknown, b: unknown): boolean => canonicalSerialize(a) === canonicalSerialize(b);
const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const ordered = <T>(values: readonly T[]): readonly T[] => values.map(value => ({ value, key: canonicalSerialize(value) }))
  .sort((a, b) => compareText(a.key, b.key)).map(item => item.value);
/** Unordered evidence is canonicalized for identity, never used as priority. */
function snapshot(configuration: RetirementCashInput): RetirementCashInput {
  const raw = configuration.withdrawals;
  return immutableConfiguration({ ...configuration, withdrawals: { ...raw, cash: ordered(raw.cash),
    usage: { ...raw.usage, operationIds: ordered(raw.usage.operationIds), withdrawalIds: ordered(raw.usage.withdrawalIds),
      authorizationIds: ordered(raw.usage.authorizationIds) },
    requests: ordered(raw.requests.map(r => ({ ...r, targetObligationIds: ordered(r.targetObligationIds),
      ...(r.withholding ? { withholding: { ...r.withholding, instructions: ordered(r.withholding.instructions) } } : {}) }))) },
    members: ordered(configuration.members), confirmations: ordered(configuration.confirmations.map(q => ({ ...q,
      ...(q.withholdingRemittances === undefined ? {} : { withholdingRemittances: ordered(q.withholdingRemittances) }),
      reservations: ordered(q.reservations), ordering: { ...q.ordering, after: ordered(q.ordering.after) } }))) });
}
const at = (date: string) => instant(`${date}T00:00:00.000Z`);
const exact = (m: Money): boolean => m instanceof Money && m.currency.equals(USD) && m.amount.fitsScale(2) && !m.isNegative();
const unique = (ids: readonly string[]): boolean => ids.every(id => id.trim().length > 0) && new Set(ids).size === ids.length;
function fail(code: string, message: string): never {
  throw new ValidationError({ severity: "error", code, message, entityType: "retirement_cash" });
}
const outputCapabilities = immutableConfiguration({
  retirementCashTransfer: { dependency: "tax_independent" as const, status: "complete" as const, diagnostics: [] },
  ...Object.fromEntries(["retirementTax", "rmdSatisfaction", "cash", "netWorth"].map(field =>
    [field, { dependency: "tax_affected" as const, status: "incomplete" as const, diagnostics: [] }])),
});
const coverageFacts = () => ({ outputCapabilities, diagnostics: [{ severity: "warning" as const,
  code: "RETIREMENT_TAX_INCOMPLETE", entityType: "retirement_cash",
  message: "Pretax cash transfer only; distribution tax characterization remains incomplete." },
  { severity: "warning" as const, code: "RETIREMENT_RMD_HISTORY_UNAVAILABLE", entityType: "retirement_cash",
    message: "S7: Conditional allocations and unsupported history cannot authenticate funded RMD satisfaction; no allocation is applied." }] });

// Do not latch a period-local shortfall into the monotonic aggregate capability.
// Only the full-horizon closing operation publishes funded RMD coverage.
const fundedCoverageFacts = () => ({ outputCapabilities: Object.fromEntries(Object.entries(outputCapabilities)
  .filter(([key]) => key !== "rmdSatisfaction")), diagnostics: [coverageFacts().diagnostics[0]!] });

function stamp(s: WithdrawalSource, householdId: string, personId: string, resourceId: string, date: string, context: RunContext): void {
  try { [s.publishedAt, s.asOf, s.effectiveFrom, s.endExclusive].forEach(civilDate); }
  catch { fail("RETIREMENT_SOURCE_UNAVAILABLE", "Valid source dates required"); }
  if (![s.id, s.ruleSnapshotId, s.jurisdiction, s.ruleFamily, s.sourcePublication, s.version].every(v => v.trim().length > 0)
    || s.projectionStatus !== "verified" || s.householdId !== householdId || s.personId !== personId || s.resourceId !== resourceId
    || s.publishedAt > s.asOf || s.asOf > date || s.asOf > context.dataCutoff.slice(0, 10)
    || s.effectiveFrom > date || date >= s.endExclusive)
    fail("RETIREMENT_SOURCE_UNAVAILABLE", "Verified source scope, event range and run cutoff required");
}

/** Opt-in physical CASH only. A4 remains the sole withdrawal admission evaluator. */
export function createRetirementCashParticipant(configuration: RetirementCashInput): HouseholdKernelParticipant {
  if (configuration.fundedRmd) return createFundedRetirementCashSchedule({ plans: [configuration],
    annualSource: configuration.fundedRmd, horizon: configuration.fundedRmd.horizon });
  return createInlineRetirementCashParticipant(configuration);
}

/** Historical v1/v2 readers only retain inline funded inputs and raw receipt keys. */
function createInlineRetirementCashParticipant(configuration: RetirementCashInput, compact = false,
  selected?: SelectedRetirementCashOriginal): HouseholdKernelParticipant {
  const input = snapshot(configuration);
  const participant = Object.freeze({ id: participantId, version: input.fundedRmd ? "funded-account-rmd/v1" : "cash-zero-withholding/v1", portableCodec: "d2-retirement-cash/v1", economicInputs: input,
    prepare: (context, period, opening, work = [], tier = "detail") => {
      const raw = input.withdrawals;
      const reference = input.fundedRmd;
      const postingReference = reference ?? input.originalSource;
      const evaluation = evaluateWithdrawals(raw);
      if (evaluation.coverage !== "complete")
        fail("RETIREMENT_AUTHORIZATION_INCOMPLETE", `S7: ${evaluation.diagnostics.map(d => `${d.diagnosticCode}:${d.missingFacts.join(",")}`).join(";")}`);
      if (raw.knownAt > context.dataCutoff.slice(0, 10) || !context.baseCurrency.equals(USD))
        fail("RETIREMENT_SOURCE_UNAVAILABLE", "Raw authorization must be known by the run cutoff in USD");
      // RMD evidence never authorizes cash or invalidates independently sourced
      // cash settlement. The attachment reports its conditional status.
      if (!unique(input.members.map(m => m.personId)) || !unique(input.confirmations.map(c => c.operationId))
        || input.confirmations.length !== raw.requests.length
        || input.confirmations.some(c => !raw.requests.some(r => r.operationId === c.operationId))
        || !unique(raw.usage.operationIds) || !unique(raw.usage.withdrawalIds) || !unique(raw.usage.authorizationIds))
        fail("RETIREMENT_IDENTITY_INVALID", "Unique members, exact confirmations and independent usage identities required");
      const sources = new Map<string, string>();
      const visit = (value: unknown): void => {
        if (!value || typeof value !== "object" || value instanceof Money) return;
        if ("projectionStatus" in value && "id" in value && typeof value.id === "string") {
          const encoded = canonicalSerialize(value);
          if (sources.has(value.id) && sources.get(value.id) !== encoded)
            fail("RETIREMENT_SOURCE_CHANGED", "One source identity cannot describe conflicting facts");
          sources.set(value.id, encoded);
        }
        Object.values(value).forEach(visit);
      };
      visit({ withdrawals: raw, members: input.members, confirmations: input.confirmations });
      const operations: ReturnType<HouseholdKernelParticipant["prepare"]>["operations"][number][] = [];
      if (raw.requests.some(r => at(r.effectiveAt) < period.end)) operations.push({
        descriptor: { id: `d2:retirement-coverage:${period.start}`, domain: "retirement", operationClass: "retirement:coverage",
          sequencingInstant: period.start, dependsOn: [], resourceAccesses: [], traceRefs: [] },
        execute: candidate => ({ ...candidate, facts: reference ? fundedCoverageFacts() : coverageFacts() }),
      });
      const active = evaluation.candidates.filter(c => at(c.effectiveAt) >= period.start && at(c.effectiveAt) < period.end);
      const postedIds = new Set(active.filter(c => opening.state.identities.postedTransactionIds.includes(accountingTransactionId(c.operationId))).map(c => c.operationId));
      const reaches = (from: string, target: string, seen = new Set<string>()): boolean => {
        if (seen.has(from)) return false;
        seen.add(from);
        const prior = input.confirmations.find(q => q.operationId === from)?.ordering.after ?? [];
        return prior.includes(target) || prior.some(id => reaches(id, target, seen));
      };
      for (const c of active) {
        const r = raw.requests.find(r => r.operationId === c.operationId)!;
        const q = input.confirmations.find(q => q.operationId === c.operationId)!;
        const a = raw.cash.find(a => a.accountId === c.sourceAccountId)!;
        const householdDestination = r.bank.householdDestination !== undefined;
        const bankOwner = householdDestination ? raw.householdId : c.actorId;
        if (householdDestination && (!postingReference || !input.householdBank))
          fail("RETIREMENT_SOURCE_UNAVAILABLE", "Household destination requires the independent original and BANK publisher");
        const member = input.members.find(m => m.personId === c.actorId);
        if (!member) fail("RETIREMENT_IDENTITY_INVALID", "Distribution owner must be a sourced household member");
        stamp(member.source, raw.householdId, c.actorId, c.actorId, c.effectiveAt, context);
        stamp(q.source, raw.householdId, c.actorId, c.sourceAccountId, c.effectiveAt, context);
        stamp(q.bankSource, raw.householdId, c.actorId, c.destinationAccountId, c.effectiveAt, context);
        stamp(q.ordering.source, raw.householdId, c.actorId, c.operationId, c.effectiveAt, context);
        if (q.runId !== context.runId || !same(q.period, period) || q.source.asOf !== c.effectiveAt || q.bankSource.asOf !== c.effectiveAt)
          fail("RETIREMENT_SOURCE_UNAVAILABLE", "Exact original run, period and event cash confirmations required");
        if (!c.withholdingAmount.isZero() && (!compact || !householdDestination || reference !== undefined))
          fail("RETIREMENT_WITHHOLDING_UNSUPPORTED", "Positive withholding requires a single original household withdrawal");
        if (!unique(q.reservations.map(p => p.id)) || !unique(q.ordering.after)
          || ![q.sourceCashBefore, q.bankCashBefore, ...q.reservations.map(p => p.amount)].every(exact))
          fail("RETIREMENT_LIQUIDITY_INVALID", "Exact nonnegative cash and independent unique reservations required");
        for (const p of q.reservations) stamp(p.source, raw.householdId, c.actorId, p.id, c.effectiveAt, context);
        const reserved = q.reservations.reduce((sum, p) => sum.plus(p.amount), Money.zero(USD));
        const priorGross = evaluation.candidates.filter(other => other.sourceAccountId === c.sourceAccountId
          && (other.effectiveAt < c.effectiveAt || reaches(c.operationId, other.operationId)))
          .reduce((sum, other) => sum.plus(other.grossAmount), Money.zero(USD));
        const availableBefore = a.liquidity!.available.minus(priorGross);
        if (!q.sourceCashBefore.minus(reserved).equals(availableBefore) || availableBefore.compare(c.grossAmount) < 0)
          fail("RETIREMENT_LIQUIDITY_INVALID", "Current CASH less all independent reservations must equal sourced available cash");
        const source = opening.state.accounts[c.sourceAccountId], bank = opening.state.accounts[c.destinationAccountId];
        if (!source || source.id !== c.sourceAccountId || source.ownerId !== c.actorId || source.kind !== "retirement"
          || !bank || bank.id !== c.destinationAccountId || bank.ownerId !== bankOwner || bank.kind !== r.bank.kind
          || !["checking", "savings"].includes(bank.kind) || !exact(source.cash) || !exact(bank.cash))
          fail("RETIREMENT_RESOURCE_INVALID", "Existing owner retirement CASH and exact owned checking/savings required");
        const txId = accountingTransactionId(c.operationId);
        const keys = [idempotencyKey("d2:source-operation", c.operationId), idempotencyKey("d2:authorization", c.authorizationId),
          idempotencyKey("d2:retirement-withdrawal", c.claimId),
          ...r.withholding!.instructions.map(i => idempotencyKey("d2:authorization", i.authorizationId)),
          idempotencyKey("d2:retirement-cash-receipt", compact || householdDestination
            ? canonicalSerialize({ source: { sourceId: postingReference!.sourceId, sourceVersion: postingReference!.sourceVersion,
                contentDigest: postingReference!.contentDigest }, operationId: c.operationId })
            : canonicalSerialize({ raw, members: input.members, confirmations: input.confirmations, operationId: c.operationId }))];
        const registry = opening.state.identities;
        const posted = postedIds.has(c.operationId);
        if ((posted || keys.some(key => registry.externalIdempotencyKeys.includes(key)))
          && (!posted || !keys.every(key => registry.externalIdempotencyKeys.includes(key))))
          fail("RETIREMENT_STALE_OR_DUPLICATE", "Posted transaction and exact source receipt must agree; identities cannot be reused");
        if (q.ordering.after.some(id => {
          const prior = active.find(other => other.operationId === id);
          return !prior || prior.effectiveAt > c.effectiveAt || (posted && !postedIds.has(id));
        }) || reaches(c.operationId, c.operationId))
          fail("RETIREMENT_ORDER_INVALID", "Order must be acyclic, temporal and preserve a posted prefix");
        if (active.some(other => other !== c && other.effectiveAt === c.effectiveAt
          && [other.sourceAccountId, other.destinationAccountId].some(id => id === source.id || id === bank.id)
          && !reaches(c.operationId, other.operationId) && !reaches(other.operationId, c.operationId)))
          fail("HOUSEHOLD_CONTENTION_UNRESOLVED", "Shared same-date cash requires explicit source authorization order");
        if (work.some(w => w.sequencingInstant === at(c.effectiveAt)
          && w.resourceAccesses.some(access => access.accountId === source.id || access.accountId === bank.id)))
          fail("HOUSEHOLD_CONTENTION_UNRESOLVED", "Same-date unrelated cash work needs a cross-source reservation/order contract");
        if (posted) {
          if (postingReference && !opening.state.retirementDistributionAllocations?.[txId])
            fail("RETIREMENT_RMD_HISTORY_UNAVAILABLE", "A legacy cash-only ID cannot be converted into J1 RMD credit");
          // Check the final posted prefix frontier for each touched account.
          // IDs alone never license a changed event balance as an identical replay.
          for (const [account, expected] of [[source, q.sourceCashBefore.minus(c.grossAmount)],
            [bank, q.bankCashBefore.plus(c.netAmount)]] as const) {
            const laterPosted = active.some(other => postedIds.has(other.operationId) && other !== c
              && [other.sourceAccountId, other.destinationAccountId].includes(account.id)
              && (other.effectiveAt > c.effectiveAt || reaches(other.operationId, c.operationId)));
            if (!laterPosted && !account.cash.equals(expected))
              fail("RETIREMENT_STALE_BALANCE", "Posted prefix cash must match the exact confirmed transaction frontier");
          }
          continue;
        }
        const traceRefs = [...new Set([...c.traceRefs, q.source.id, q.bankSource.id, q.ordering.source.id, member.source.id,
          ...q.reservations.map(p => p.source.id), c.operationId, c.authorizationId])].sort().map(id => calculationTraceRef(calculationTraceId(id)));
        const classification = compact && householdDestination && reference === undefined
          ? { domain: "retirement", operationClass: "retirement:ordinary_distribution" } as const
          : { domain: "investments", operationClass: "investment_transfer" } as const;
        operations.push({ descriptor: { id: c.operationId, ...classification,
          sequencingInstant: at(c.effectiveAt), dependsOn: q.ordering.after.filter(id => !postedIds.has(id)),
          resourceAccesses: [{ kind: "account_cash", accountId: source.id, mode: "consume" }, { kind: "account_cash", accountId: bank.id, mode: "produce" }], traceRefs },
        execute: candidate => {
          const current = candidate.state.accounts[source.id], destination = candidate.state.accounts[bank.id];
          if (!current || current.kind !== "retirement" || current.ownerId !== c.actorId || !destination
            || destination.kind !== r.bank.kind || destination.ownerId !== bankOwner
            || !current.cash.equals(q.sourceCashBefore) || !destination.cash.equals(q.bankCashBefore)
            || current.cash.minus(reserved).compare(c.grossAmount) < 0)
            fail("RETIREMENT_STALE_BALANCE", "Execution cash must equal event confirmations and preserve pending reservations");
          if (candidate.state.identities.postedTransactionIds.includes(txId) || keys.some(key => candidate.state.identities.externalIdempotencyKeys.includes(key)))
            fail("RETIREMENT_STALE_OR_DUPLICATE", "Withdrawal identity or authorization already consumed");
          let transaction: ReturnType<typeof createAccountingTransaction>;
          if (postingReference) {
            // Publisher availability is live admission authority, not immutable
            // descriptor identity. Replay fingerprints opening-period work before
            // restoring its checkpoint; source loss must not erase that work or
            // invalidate cash that was already physically settled.
            const currentSource = readRetirementRawSource(postingReference, context);
            if (!currentSource)
              fail("RETIREMENT_SOURCE_UNAVAILABLE", "New RMD posting requires the independent raw publisher");
            if (currentSource.binding.rmd.requests.some(r => r.aggregation || r.accounts.length !== 1))
              fail("RETIREMENT_RMD_UNSUPPORTED_GROUP_JOURNAL", "incomplete/unsupported_group_journal: account-scoped J1 journal required");
            const { fundedRmd: _funded, rmd: _rmd, originalSource: _original, ...cash } = input;
            const { fundedRmd: _sourceFunded, rmd: _sourceRmd, originalSource: _sourceOriginal, ...sourceCash } = snapshot(currentSource.cash);
            if (!same(cash, sourceCash))
              fail("RETIREMENT_SOURCE_CHANGED", "Participant inputs must match the independently published cash plan");
            const qualification = qualifyRetirementRawSource(currentSource, c.operationId, context, !compact && !householdDestination);
            if (qualification.status !== "qualified")
              fail("RETIREMENT_AUTHORIZATION_INCOMPLETE", "Independent raw A4 source does not qualify this distribution");
            if (selected !== undefined) {
              if (!qualifySelectedRetirementPriorHistory(candidate.state, selected, context))
                fail("RETIREMENT_SINGLE_ORIGINAL_UNSUPPORTED", "An ordinary raw withdrawal can follow only separately authenticated earlier native ordinary history.");
            } else if (!qualifyRetirementPriorHistory(currentSource, candidate.state, context))
              fail("RETIREMENT_RMD_HISTORY_UNAVAILABLE", "Exhaustive qualified prior archive and usage are required for a new RMD allocation");
            const result = applyRetirementDistributionAtomically(candidate.state, qualification.distribution, context);
            if (result.status !== "qualified") fail("RETIREMENT_SOURCE_UNAVAILABLE", "Publisher withdrew authorization before atomic commit");
            transaction = candidate.state.d2PostedTransactions![txId]!.transaction;
            const reconciliation = reference ? evaluateFundedRmdSatisfaction(reference, candidate.state, context, period.end) : undefined;
            if (reconciliation?.annual?.diagnostics.some(d => ["obligation_overallocated", "transaction_overallocated"].includes(d.sourceEntityPath)))
              fail("RETIREMENT_RMD_OVERALLOCATED", "Actual historical plus new allocations exceed authenticated RMD capacity");
          } else {
            transaction = createAccountingTransaction({ id: txId, type: "retirement_cash_transfer", date: at(c.effectiveAt), traceRefs,
              legs: [createAccountingLeg({ type: "cash", posting: "debit", amount: c.netAmount, accountId: bank.id, cashFlowClass: "investing" }),
                createAccountingLeg({ type: "cash", posting: "credit", amount: c.grossAmount, accountId: source.id, cashFlowClass: "investing" })] });
            applyAccountingTransactionAtomically(candidate.state, transaction);
          }
          for (const key of keys) registerAuthoritativeIdentity(candidate.state.identities, "externalIdempotencyKeys", key);
          if (tier === "summary") {
            const sink = new SummaryOperationSink(USD); sink.transaction(transaction);
            return { ...candidate, facts: { ...(reference ? fundedCoverageFacts() : coverageFacts()), summary: { evidence: sink.snapshot() } } };
          }
          return { ...candidate, facts: { ...(reference ? fundedCoverageFacts() : coverageFacts()), transactions: [transaction], traceRefs } };
        } });
      }
      if (reference && period.end === reference.horizon.end) operations.push({
        descriptor: { id: `d2:retirement-rmd:${period.end}`, domain: "retirement", operationClass: "retirement:coverage",
          sequencingInstant: instant(new Date(Date.parse(period.end) - 1).toISOString()),
          dependsOn: active.filter(c => !postedIds.has(c.operationId)).map(c => c.operationId), resourceAccesses: [], traceRefs: [] },
        execute: candidate => {
          const result = evaluateFundedRmdSatisfaction(reference, candidate.state, context, period.end);
          return { ...candidate, facts: { outputCapabilities: { rmdSatisfaction: { dependency: "tax_independent",
            status: result.coverage, diagnostics: [] } }, diagnostics: result.coverage === "complete" ? [] : [{ severity: "warning",
            code: "RETIREMENT_RMD_HISTORY_UNAVAILABLE", entityType: "retirement_cash", message: `S7: ${result.reason ?? "Unfunded annual RMD obligation"}` }] } };
        } });
      return { id: participantId, operations };
    },
    observe: (descriptor, _facts, runtime) => {
      if (!input.withdrawals.requests.some(r => r.operationId === descriptor.id)
        && input.withdrawals.requests.some(r => at(r.effectiveAt) === descriptor.sequencingInstant
          && descriptor.resourceAccesses.some(a => a.accountId === r.sourceAccountId || a.accountId === r.bank.id)))
        fail("HOUSEHOLD_CONTENTION_UNRESOLVED", "Another participant touched retirement/BANK cash on the withdrawal date without a shared order contract");
      return runtime;
    },
  } satisfies HouseholdKernelParticipant);
  ownedParticipants.add(participant);
  return participant;
}
registerHouseholdParticipantCodec({ codec: "d2-retirement-cash/v1", restore: value => createInlineRetirementCashParticipant(value as RetirementCashInput) });

/** A4 intentionally admits one account CASH snapshot per event date. Separate
 * dated plans preserve that contract instead of reusing a stale earlier balance. */
export interface FundedRetirementCashSchedule {
  readonly plans: readonly RetirementCashInput[];
  readonly annualSource: RetirementSourceReference;
  readonly horizon: Period;
}
function createInlineFundedRetirementCashSchedule(configuration: FundedRetirementCashSchedule): HouseholdKernelParticipant {
  const input = immutableConfiguration(configuration);
  if (!input.plans.length || input.plans.some(p => !p.fundedRmd || !same(p.fundedRmd.horizon, input.horizon))
    || !unique(input.plans.flatMap(p => p.withdrawals.requests.map(r => r.operationId))))
    fail("RETIREMENT_IDENTITY_INVALID", "Distinct source-qualified dated plans and a common full horizon are required");
  const participants = input.plans.map(p => createInlineRetirementCashParticipant(p));
  const participant = Object.freeze({ id: participantId, version: "funded-account-rmd/v2", portableCodec: "d2-retirement-cash/v2", economicInputs: input,
    prepare: (context, period, opening, work, tier) => {
      const operations = participants.flatMap(p => p.prepare(context, period, opening, work, tier).operations)
        .filter(o => !o.descriptor.id.startsWith("d2:retirement-rmd:"));
      // Coverage operations are identical; never deduplicate financial work.
      const seenCoverage = new Set<string>();
      const prepared = operations.filter(o => !o.descriptor.id.startsWith("d2:retirement-coverage:")
        || (!seenCoverage.has(o.descriptor.id) && !!seenCoverage.add(o.descriptor.id)));
      if (period.end === input.horizon.end) prepared.push({
        descriptor: { id: `d2:retirement-rmd:${period.end}`, domain: "retirement", operationClass: "retirement:coverage",
          sequencingInstant: instant(new Date(Date.parse(period.end) - 1).toISOString()),
          dependsOn: prepared.filter(o => !o.descriptor.id.startsWith("d2:retirement-coverage:")).map(o => o.descriptor.id), resourceAccesses: [], traceRefs: [] },
        execute: candidate => {
          const result = evaluateFundedRmdSatisfaction({ ...input.annualSource, horizon: input.horizon }, candidate.state, context, period.end);
          return { ...candidate, facts: { outputCapabilities: { rmdSatisfaction: {
            dependency: "tax_independent", status: result.coverage, diagnostics: [] } } } };
        } });
      return { id: participantId, operations: prepared };
    },
    observe: (descriptor, facts, runtime) => participants.reduce((next, p) => p.observe!(descriptor, facts, next), runtime),
  } satisfies HouseholdKernelParticipant);
  ownedParticipants.add(participant);
  return participant;
}
registerHouseholdParticipantCodec({ codec: "d2-retirement-cash/v2", restore: value => createInlineFundedRetirementCashSchedule(value as FundedRetirementCashSchedule) });

export interface PinnedRetirementSource extends RetirementSourceReference { readonly contentDigest: string; }
export interface RetirementPlanReference extends PinnedRetirementSource {
  /** Scheduling identity only; no amounts, approvals, rule tables or cash plan. */
  readonly events: readonly HouseholdWorkDescriptor[];
}
export interface FundedRetirementCashReferences {
  readonly horizon: Period;
  readonly plans: readonly RetirementPlanReference[];
  readonly annualSource: PinnedRetirementSource;
}

/** Convert documentary builder inputs once. Only refs survive in the participant.
 * Construction reads do not grant admission: prepare and commit use the run clock. */
export function createFundedRetirementCashSchedule(configuration: FundedRetirementCashSchedule): HouseholdKernelParticipant {
  const { horizon } = configuration;
  const context = { asOf: horizon.end, dataCutoff: horizon.end };
  const pin = (reference: RetirementSourceReference): PinnedRetirementSource => {
    const raw = readRetirementRawSource(reference, context);
    if (!raw) fail("RETIREMENT_SOURCE_UNAVAILABLE", "Reference construction requires the independent full original");
    return { sourceId: raw.sourceId, sourceVersion: raw.sourceVersion, contentDigest: retirementRawSourceDigest(raw) };
  };
  const plans = configuration.plans.map(p => {
    if (!p.fundedRmd || !same(p.fundedRmd.horizon, horizon))
      fail("RETIREMENT_HORIZON_INVALID", "All dated plans must bind the exact full horizon");
    const reference = pin(p.fundedRmd);
    const raw = readRetirementRawSource(reference, context)!;
    const strip = ({ fundedRmd: _funded, rmd: _rmd, ...cash }: RetirementCashInput) => snapshot(cash);
    if (!same(strip(p), strip(raw.cash))) fail("RETIREMENT_SOURCE_CHANGED", "Dated input differs from the publisher original");
    const candidates = evaluateWithdrawals(raw.cash.withdrawals).candidates;
    const events = raw.cash.withdrawals.requests.map(r => {
      const q = raw.cash.confirmations.find(q => q.operationId === r.operationId);
      const c = candidates.find(c => c.operationId === r.operationId);
      const member = raw.cash.members.find(m => m.personId === r.personId);
      return { id: r.operationId, domain: "investments", operationClass: "investment_transfer",
        sequencingInstant: at(r.effectiveAt), dependsOn: ordered(q?.ordering.after ?? []),
        resourceAccesses: [{ kind: "account_cash", accountId: domainId("account", r.sourceAccountId), mode: "consume" },
          { kind: "account_cash", accountId: domainId("account", r.bank.id), mode: "produce" }],
        traceRefs: [...new Set([...(c?.traceRefs ?? []), ...(q ? [q.source.id, q.bankSource.id, q.ordering.source.id,
          ...q.reservations.map(p => p.source.id)] : []), ...(member ? [member.source.id] : []), r.operationId,
          ...(r.authorization ? [r.authorization.id] : [])])].sort().map(id => calculationTraceRef(calculationTraceId(id))) } satisfies HouseholdWorkDescriptor;
    }).sort((a, b) => compareText(a.sequencingInstant, b.sequencingInstant) || compareText(a.id, b.id));
    return { ...reference, events };
  }).sort((a, b) => compareText(a.events[0]?.sequencingInstant ?? "", b.events[0]?.sequencingInstant ?? "") || compareText(a.sourceId, b.sourceId));
  return createReferencedRetirementCashParticipant({ horizon, plans, annualSource: pin(configuration.annualSource) });
}

/** Portable v3 restores scheduling references without consulting archived plans. */
export function createReferencedRetirementCashParticipant(configuration: FundedRetirementCashReferences): HouseholdKernelParticipant {
  const input = immutableConfiguration(configuration);
  const refs = [...input.plans, input.annualSource];
  instant(input.horizon.start); instant(input.horizon.end);
  const only = (value: object, keys: readonly string[]) => Object.keys(value).every(key => keys.includes(key));
  if (!input.plans.length || !unique(input.plans.map(p => p.sourceId))
    || !unique(input.plans.flatMap(p => p.events.map(e => e.id)))
    || refs.some(r => !r.sourceId.trim() || !r.sourceVersion.trim() || !/^retirement-raw\/v2:sha256:[a-f0-9]{64}$/.test(r.contentDigest))
    || input.horizon.start >= input.horizon.end
    || !only(input, ["horizon", "plans", "annualSource"]) || !only(input.horizon, ["start", "end"])
    || !only(input.annualSource, ["sourceId", "sourceVersion", "contentDigest"])
    || input.plans.some(p => !only(p, ["sourceId", "sourceVersion", "contentDigest", "events"])
      || p.events.some(e => !only(e, ["id", "domain", "operationClass", "sequencingInstant", "dependsOn", "resourceAccesses", "traceRefs"])))
    || input.plans.some(p => !p.events.length || p.events.some(e => e.sequencingInstant < input.horizon.start || e.sequencingInstant >= input.horizon.end))
    || !same(input.plans, [...input.plans].sort((a, b) => compareText(a.events[0]!.sequencingInstant, b.events[0]!.sequencingInstant) || compareText(a.sourceId, b.sourceId))))
    fail("RETIREMENT_IDENTITY_INVALID", "Distinct dated events, full horizon and versioned complete-original pins required");
  const participant = Object.freeze({ id: participantId, version: "funded-account-rmd/v3", portableCodec: "d2-retirement-cash/v3", economicInputs: input,
    prepare: (context, period, opening, work = [], tier = "detail") => {
      if (period.start < input.horizon.start || period.end > input.horizon.end)
        fail("RETIREMENT_HORIZON_INVALID", "Period must lie inside the full bound horizon");
      const operations: ReturnType<HouseholdKernelParticipant["prepare"]>["operations"][number][] = [];
      const posted = (id: string) => opening.state.identities.postedTransactionIds.includes(accountingTransactionId(id));
      for (const plan of input.plans) {
        const active = plan.events.filter(e => e.sequencingInstant >= period.start && e.sequencingInstant < period.end);
        const raw = readRetirementRawSource(plan, context);
        if (raw && (raw.cash.withdrawals.requests.length !== plan.events.length
          || raw.cash.withdrawals.requests.some(r => !plan.events.some(e => e.id === r.operationId && e.sequencingInstant === at(r.effectiveAt)))))
          fail("RETIREMENT_SOURCE_CHANGED", "References must enumerate every original dated event exactly once");
        if (raw && active.length) {
          const participant = createInlineRetirementCashParticipant({ ...raw.cash, fundedRmd: {
            sourceId: plan.sourceId, sourceVersion: plan.sourceVersion, contentDigest: plan.contentDigest, horizon: input.horizon } }, true);
          const prepared = participant.prepare(context, period, opening, work, tier).operations
            .filter(o => !o.descriptor.id.startsWith("d2:retirement-rmd:") && !o.descriptor.id.startsWith("d2:retirement-coverage:"));
          for (const op of prepared) {
            if (!active.some(e => same({ ...e, dependsOn: e.dependsOn.filter(id => !posted(id)) }, op.descriptor)))
              fail("RETIREMENT_SOURCE_CHANGED", "Original event identities differ from pinned references");
            operations.push(op);
          }
        } else for (const event of active.filter(e => !posted(e.id))) operations.push({
          descriptor: { ...event, dependsOn: event.dependsOn.filter(id => !posted(id)) }, execute: () =>
            fail("RETIREMENT_SOURCE_UNAVAILABLE", "New posting requires the pinned live publisher original") });
      }
      if (input.plans.some(p => p.events.some(e => e.sequencingInstant < period.end))) operations.push({
        descriptor: { id: `d2:retirement-coverage:${period.start}`, domain: "retirement", operationClass: "retirement:coverage",
          sequencingInstant: period.start, dependsOn: [], resourceAccesses: [], traceRefs: [] },
        execute: candidate => ({ ...candidate, facts: fundedCoverageFacts() }) });
      if (period.end === input.horizon.end) operations.push({
        descriptor: { id: `d2:retirement-rmd:${period.end}`, domain: "retirement", operationClass: "retirement:coverage",
          sequencingInstant: instant(new Date(Date.parse(period.end) - 1).toISOString()),
          dependsOn: operations.filter(o => !o.descriptor.id.startsWith("d2:retirement-coverage:")).map(o => o.descriptor.id), resourceAccesses: [], traceRefs: [] },
        execute: candidate => {
          const result = evaluateFundedRmdSatisfaction({ ...input.annualSource, horizon: input.horizon }, candidate.state, context, period.end);
          return { ...candidate, facts: { outputCapabilities: { rmdSatisfaction: {
            dependency: "tax_independent", status: result.coverage, diagnostics: [] } } } };
        } });
      return { id: participantId, operations };
    },
    observe: (descriptor, _facts, runtime) => {
      const events = input.plans.flatMap(p => p.events);
      if (!events.some(e => e.id === descriptor.id) && events.some(e => e.sequencingInstant === descriptor.sequencingInstant
        && e.resourceAccesses.some(a => descriptor.resourceAccesses.some(b => a.accountId === b.accountId))))
        fail("HOUSEHOLD_CONTENTION_UNRESOLVED", "Unordered participant touched dated retirement/BANK cash");
      return runtime;
    },
  } satisfies HouseholdKernelParticipant);
  ownedParticipants.add(participant);
  return participant;
}
registerHouseholdParticipantCodec({ codec: "d2-retirement-cash/v3", restore: value => createReferencedRetirementCashParticipant(value as FundedRetirementCashReferences) });

export interface SelectedRetirementCashOriginal extends PinnedRetirementSource {
  readonly operationId: string;
  readonly eventAt: RunContext["asOf"];
  readonly householdId: DomainId<"household">;
  readonly personId: DomainId<"person">;
  readonly sourceAccountId: DomainId<"account">;
  readonly destinationAccountId: DomainId<"account">;
  readonly scenarioId: RunContext["scenarioId"];
}

const singleOriginalCodec = "d2-retirement-cash/single-original-v1";
const singleOriginalParticipants = new WeakSet<HouseholdKernelParticipant>();
export const ownsSelectedRetirementCash = (participant: HouseholdKernelParticipant): boolean => singleOriginalParticipants.has(participant);

export function admitSelectedRetirementCash(input: SelectedRetirementCashOriginal, context: RunContext) {
  if (input.scenarioId !== context.scenarioId || input.eventAt < context.simulationStart || input.eventAt >= context.simulationEnd ||
      input.eventAt > context.asOf || input.eventAt > context.dataCutoff)
    fail("RETIREMENT_SCOPE_MISMATCH", "The selected distribution must belong to the actual scenario and forecast horizon");
  const raw = readRetirementRawSource(input, context);
  if (!raw) fail("RETIREMENT_SOURCE_UNAVAILABLE", "The selected distribution requires a registered independent retirement custodian original");
  const [request] = raw.cash.withdrawals.requests;
  const [confirmation] = raw.cash.confirmations;
  if (!request || !confirmation || raw.cash.withdrawals.requests.length !== 1 || raw.cash.confirmations.length !== 1 ||
      raw.availability.length !== 1 ||
      !request.bank.householdDestination || !raw.cash.householdBank || raw.priorOperationIds.length !== 0 ||
      raw.binding.allocations.length !== 0 || raw.binding.rmd.requests.length !== 0 ||
      raw.cash.fundedRmd !== undefined || raw.cash.rmd !== undefined || confirmation.ordering.after.length !== 0)
    fail("RETIREMENT_SINGLE_ORIGINAL_UNSUPPORTED", "This route requires one ordinary household BANK withdrawal with no RMD or prior funded distribution history");
  if (request.operationId !== input.operationId || confirmation.operationId !== input.operationId ||
      confirmation.runId !== context.runId || at(request.effectiveAt) !== input.eventAt ||
      request.personId !== input.personId || request.sourceAccountId !== input.sourceAccountId ||
      request.bank.id !== input.destinationAccountId || raw.cash.withdrawals.householdId !== input.householdId)
    fail("RETIREMENT_SCOPE_MISMATCH", "The original must match the selected withdrawal, owner, accounts, run and date");
  const qualified = qualifyRetirementRawSource(raw, input.operationId, context);
  if (qualified.status !== "qualified")
    fail("RETIREMENT_AUTHORIZATION_INCOMPLETE", "The original must qualify for the supported ordinary liquid cash distribution");
  return { raw, distribution: qualified.distribution };
}

export function observeSelectedRetirementCashSources(participants: readonly HouseholdKernelParticipant[] | undefined, context: RunContext): void {
  for (const participant of participants ?? []) {
    if (ownsSelectedRetirementCash(participant))
      admitSelectedRetirementCash(participant.economicInputs as SelectedRetirementCashOriginal, context);
  }
}

/** Only references cross the codec. The selected operation still goes through
 * the A4 evaluator, the existing cash candidate and the sole state writer. */
export function createSelectedRetirementCashParticipant(selection: SelectedRetirementCashOriginal): HouseholdKernelParticipant {
  const { operationId, eventAt, householdId, personId, sourceAccountId, destinationAccountId, scenarioId, sourceId, sourceVersion, contentDigest } = selection;
  if (!unique([operationId]) || !unique([sourceId]) || !unique([sourceVersion]) || !scenarioId ||
      !/^retirement-raw\/v2:sha256:[a-f0-9]{64}$/.test(contentDigest) || sourceAccountId === destinationAccountId)
    fail("RETIREMENT_IDENTITY_INVALID", "An exact independently issued source pin and distinct owned accounts are required");
  instant(eventAt);
  const input = immutableConfiguration({ operationId, eventAt, householdId, personId, sourceAccountId, destinationAccountId, scenarioId,
    sourceId, sourceVersion, contentDigest });
  const participant = Object.freeze({ id: participantId, version: singleOriginalCodec, portableCodec: singleOriginalCodec, economicInputs: input,
    prepare: (context, period, opening, work, tier) => {
      if (eventAt >= period.end) return { id: participantId, operations: [] };
      if (eventAt < period.start) return { id: participantId, operations: [{
        descriptor: { id: `d2:retirement-coverage:${period.start}`, domain: "retirement", operationClass: "retirement:coverage",
          sequencingInstant: period.start, dependsOn: [], resourceAccesses: [], traceRefs: [] },
        execute: candidate => ({ ...candidate, facts: coverageFacts() }),
      }] };
      const { raw } = admitSelectedRetirementCash(input, context);
      return createInlineRetirementCashParticipant({ ...raw.cash, originalSource: input }, true, input).prepare(context, period, opening, work, tier);
    },
    observe: (descriptor, _facts, runtime) => {
      if (descriptor.id !== operationId && descriptor.sequencingInstant === eventAt &&
          descriptor.resourceAccesses.some(access => access.accountId === sourceAccountId || access.accountId === destinationAccountId))
        fail("HOUSEHOLD_CONTENTION_UNRESOLVED", "Same-instant shared cash requires an independently authorized cross-source order");
      return runtime;
    },
  } satisfies HouseholdKernelParticipant);
  ownedParticipants.add(participant);
  singleOriginalParticipants.add(participant);
  return participant;
}
registerHouseholdParticipantCodec({ codec: singleOriginalCodec,
  restore: value => createSelectedRetirementCashParticipant(value as SelectedRetirementCashOriginal), owns: ownsSelectedRetirementCash });

export function attachFundedRetirementCashSchedule(kernel: CompiledHouseholdKernel, input: FundedRetirementCashSchedule): CompiledHouseholdKernel {
  if (!same(input.horizon, { start: kernel.horizon.start, end: kernel.horizon.periods.at(-1)!.end }))
    fail("RETIREMENT_HORIZON_INVALID", "Dated RMD plans must bind the full compiled forecast horizon");
  const participant = createFundedRetirementCashSchedule(input), existing = kernel.executable.participants ?? [];
  const prior = existing.find(p => p.id === participant.id);
  if (prior && (prior.version !== participant.version || !same(prior.economicInputs, participant.economicInputs)))
    fail("RETIREMENT_STALE_PARTICIPANT", "An attached retirement schedule cannot be replaced");
  return prior ? kernel : applyHouseholdExecutionOverlay(kernel, { participants: [...existing, participant] });
}

export function attachRetirementCash(kernel: CompiledHouseholdKernel, input: RetirementCashInput) {
  if (input.fundedRmd && !same(input.fundedRmd.horizon, { start: kernel.horizon.start, end: kernel.horizon.periods.at(-1)!.end }))
    fail("RETIREMENT_HORIZON_INVALID", "RMD horizon must equal the full compiled forecast horizon");
  const participant = createRetirementCashParticipant(input);
  const existing = kernel.executable.participants ?? [];
  const prior = existing.find(p => p.id === participant.id);
  if (prior && (prior.version !== participant.version || !same(prior.economicInputs, participant.economicInputs)))
    fail("RETIREMENT_STALE_PARTICIPANT", "Changed retirement source, amount, bank or authorization cannot replace an attached participant");
  const diagnostics: readonly RetirementCashDiagnostic[] = Object.freeze([
    { seam: "S7", sourceEntityPath: "retirementCash", affectedOutput: "retirement_tax", coverage: "incomplete",
      diagnosticCode: "RETIREMENT_TAX_INCOMPLETE", missingFacts: ["Pretax distribution tax characterization"] },
    { seam: "S7", sourceEntityPath: "retirementCash", affectedOutput: "rmd_satisfaction", coverage: "incomplete",
      diagnosticCode: "RETIREMENT_RMD_HISTORY_UNAVAILABLE", missingFacts: ["Canonical portable retirement transaction/allocation journal and source-authenticated annual reconciliation"] },
  ]);
  // Raw re-evaluation, never caller flags. Purported posted history is declined
  // by the binder; no conditional proposal becomes persisted satisfaction.
  const binding = input.rmd ? evaluateWithdrawalRmd(input.rmd.input) : undefined;
  const conditionalRmd = input.rmd && binding?.bundle
    && same(input.rmd.input.withdrawals, input.withdrawals) && same(binding.bundle, input.rmd.bundle)
    ? binding : null;
  return Object.freeze({ kernel: prior ? kernel : applyHouseholdExecutionOverlay(kernel, { participants: [...existing, participant] }),
    diagnosticSeam: "S7" as const, coverage: "incomplete" as const, rmdSatisfaction: "not_applied" as const,
    conditionalRmd, diagnostics });
}
