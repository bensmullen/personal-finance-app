import { instant, type Instant } from "../../../../time/index.js";
import { canonicalSerialize, type RunContext } from "../../../run.js";
import { captureSourceData } from "../../../r3/compiledHousehold.js";
import { evaluateWithdrawals, type WithdrawalInput } from "../../retirement/withdrawals/index.js";
import type { Money } from "../../../../values/index.js";

/** Optional host-owned observation protocol. No authority to post or grant RMD
 * satisfaction flows from this port. It does not replace legacy point readers. */
export interface RetirementHistoryAddress {
  readonly publisherId: string;
  readonly householdId: string;
  readonly personId: string;
  readonly accountId: string;
}
export interface RetirementHistoryScope extends RetirementHistoryAddress {
  readonly version: "retirement-history-scope/v1";
  readonly runId: string;
  readonly scenarioId: string;
  readonly asOf: Instant;
  readonly dataCutoff: Instant;
  readonly simulationStart: Instant;
  readonly simulationEnd: Instant;
}

interface Occurrence {
  readonly operationId: string;
  readonly sourceId: string;
  readonly withdrawalId: string;
  readonly revision: number;
  readonly publishedAt: Instant;
  readonly knownAt: Instant;
  readonly effectiveAt: Instant;
}
export type RetirementHistoryEntry = Readonly<Occurrence & (
  | { kind: "original"; input: WithdrawalInput; net: Money; withholding: Money }
  | { kind: "withdrawn" }
)>;
type Original = Extract<RetirementHistoryEntry, { kind: "original" }>;

export interface RetirementHistoryFrontier {
  /** Owned by the publisher. Every effective in-scope revision increments it. */
  readonly epoch: number;
  readonly authorityRevision: number;
  readonly entryCount: number;
}
interface HistoryReply {
  readonly scope: RetirementHistoryScope;
  readonly frontier: RetirementHistoryFrontier;
}
export interface RetirementHistoryBaseline extends HistoryReply {
  readonly completeness: "complete_since_commencement";
  readonly commencement: Instant;
  readonly completeThrough: Instant;
  readonly entries: readonly RetirementHistoryEntry[];
}
export type RetirementHistoryChange = Readonly<{ epoch: number } & (
  | { kind: "entry"; entry: RetirementHistoryEntry }
  | { kind: "authority"; authorityRevision: number }
)>;
export interface RetirementHistoryDelta extends HistoryReply {
  readonly previousEpoch: number;
  readonly changes: readonly RetirementHistoryChange[];
}
export type RetirementHistoryGuardResult<T> =
  | { readonly status: "current"; readonly value: T }
  | { readonly status: "incomplete"; readonly reason: "source_changed" | "source_unavailable" };

export interface RetirementHistoryPublisher {
  readonly publisherId: string;
  readonly open: (scope: RetirementHistoryScope) => RetirementHistoryBaseline | undefined;
  readonly changesSince: (scope: RetirementHistoryScope, frontier: RetirementHistoryFrontier) => RetirementHistoryDelta | undefined;
  /** A publisher that implements this member must synchronously fence all
   * in-scope revisions, including authorization/usage, for the entire callback.
   * Invoke it exactly once on the requested revision or reject without invoking
   * it. A second read, lease, digest or consumer lock cannot implement this. */
  readonly withCurrentRevision?: <T>(scope: RetirementHistoryScope, frontier: RetirementHistoryFrontier,
    observe: () => T) => RetirementHistoryGuardResult<T>;
}
type HistoryFailureReason = "source_unavailable" | "history_incomplete" | "scope_mismatch" | "source_changed";
type HistoryFailure = Readonly<{ status: "incomplete"; reason: HistoryFailureReason }>;
const failure = (reason: HistoryFailureReason): HistoryFailure => ({ status: "incomplete", reason });
const publishers = new Map<string, RetirementHistoryPublisher>();
const label = (id: string) => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:~-]{0,127}$/.test(id);
const counter = (n: number) => Number.isSafeInteger(n) && n >= 0;
const validInstant = (value: Instant) => instant(value) === value;
const same = (a: unknown, b: unknown) => canonicalSerialize(a) === canonicalSerialize(b);
const maxEntries = 4096;
const maxChanges = 256;

/** Trust enrollment belongs to the application/worker host, never a request or
 * replay artifact. A publisher ID cannot be reassigned in a running process. */
export function registerRetirementHistoryPublisher(publisher: RetirementHistoryPublisher): void {
  const { publisherId, open, changesSince, withCurrentRevision } = publisher;
  if (!label(publisherId) || publishers.has(publisherId) || typeof open !== "function" ||
      typeof changesSince !== "function" || (withCurrentRevision !== undefined && typeof withCurrentRevision !== "function"))
    throw new Error("Invalid or duplicate retirement history publisher");
  publishers.set(publisherId, Object.freeze({ publisherId, open: open.bind(publisher), changesSince: changesSince.bind(publisher),
    ...(withCurrentRevision === undefined ? {} : { withCurrentRevision: withCurrentRevision.bind(publisher) }) }));
}

function observationScope(address: RetirementHistoryAddress, run: RunContext): RetirementHistoryScope {
  const { publisherId, householdId, personId, accountId } = address;
  const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = run;
  if (![publisherId, householdId, personId, accountId, runId, scenarioId].every(label) ||
      ![asOf, dataCutoff, simulationStart, simulationEnd].every(validInstant) ||
      dataCutoff > asOf || simulationStart >= simulationEnd) throw new Error("Invalid retirement history scope");
  return Object.freeze({ version: "retirement-history-scope/v1", publisherId, householdId, personId, accountId, runId,
    scenarioId, asOf, dataCutoff, simulationStart, simulationEnd });
}

const originalIdentities = (entry: Original) => {
  const request = entry.input.requests[0]!;
  const withholding = request.withholding!;
  return {
    authorizations: [request.authorization!.id, ...withholding.instructions.map(i => i.authorizationId)],
    withholding: [withholding.id, ...withholding.instructions.map(i => i.id)],
  };
};

function validEntry(entry: RetirementHistoryEntry, scope: RetirementHistoryScope, commencement: Instant): boolean {
  if (![entry.operationId, entry.sourceId, entry.withdrawalId].every(label) || !counter(entry.revision) || entry.revision === 0 ||
      ![entry.publishedAt, entry.knownAt, entry.effectiveAt].every(validInstant) ||
      entry.publishedAt > entry.knownAt || entry.knownAt > scope.dataCutoff ||
      entry.effectiveAt < commencement || entry.effectiveAt > scope.dataCutoff) return false;
  if (entry.kind === "withdrawn") return entry.revision > 1 && !Object.hasOwn(entry, "input");
  if (entry.kind !== "original") return false;
  const { input } = entry;
  const [request] = input.requests;
  const [cash] = input.cash;
  // Only the observed event and its own inputs travel per revision. The
  // publisher's frontier is responsible for continuity of earlier authority.
  if (!request || !cash || input.requests.length !== 1 || input.cash.length !== 1 ||
      input.usage.operationIds.length || input.usage.withdrawalIds.length || input.usage.authorizationIds.length ||
      input.householdId !== scope.householdId || input.knownAt > entry.knownAt.slice(0, 10) ||
      request.operationId !== entry.operationId || request.withdrawalId !== entry.withdrawalId ||
      request.householdId !== scope.householdId || request.personId !== scope.personId ||
      request.sourceAccountId !== scope.accountId || cash.accountId !== scope.accountId ||
      `${request.effectiveAt}T00:00:00.000Z` !== entry.effectiveAt) return false;
  const evaluation = evaluateWithdrawals(input);
  const candidate = evaluation.candidates[0];
  return evaluation.coverage === "complete" && candidate !== undefined &&
    entry.net.amount.fitsScale(2) && entry.withholding.amount.fitsScale(2) &&
    candidate.netAmount.equals(entry.net) && candidate.withholdingAmount.equals(entry.withholding);
}

const claimIdentities = (owners: Map<string, string>, ids: readonly string[], operationId: string): boolean => {
  if (new Set(ids).size !== ids.length || ids.some(id => !label(id) || (owners.has(id) && owners.get(id) !== operationId)))
    return false;
  for (const id of ids) owners.set(id, operationId);
  return true;
};

const replyMatches = (scope: RetirementHistoryScope, reply: HistoryReply) => same(reply.scope, scope) &&
  counter(reply.frontier.epoch) && counter(reply.frontier.authorityRevision) &&
  counter(reply.frontier.entryCount) && reply.frontier.entryCount <= maxEntries &&
  reply.frontier.epoch >= reply.frontier.entryCount && reply.frontier.epoch >= reply.frontier.authorityRevision;

/** A private, disposable index for one fresh observation attempt. It is neither
 * serializable authority nor a second transaction or annual usage journal. */
export class RetirementHistoryAttempt {
  readonly #scope: RetirementHistoryScope;
  readonly #publisher: RetirementHistoryPublisher;
  readonly #commencement: Instant;
  readonly #entries = new Map<string, RetirementHistoryEntry>();
  readonly #sources = new Set<string>();
  readonly #withdrawals = new Set<string>();
  readonly #authorizationOwners = new Map<string, string>();
  readonly #withholdingOwners = new Map<string, string>();
  readonly #watched = new Set<string>();
  #frontier: RetirementHistoryFrontier;
  #invalid: HistoryFailure | undefined;
  #reading = false;

  private constructor(scope: RetirementHistoryScope, publisher: RetirementHistoryPublisher, baseline: RetirementHistoryBaseline) {
    this.#scope = scope;
    this.#publisher = publisher;
    this.#commencement = baseline.commencement;
    this.#frontier = baseline.frontier;
    let remainingRevisions = baseline.frontier.epoch - baseline.frontier.authorityRevision;
    for (const entry of baseline.entries) {
      if (this.#entries.has(entry.operationId) || !this.#install(entry) || entry.revision > remainingRevisions)
        throw new Error("Invalid retirement history entry");
      remainingRevisions -= entry.revision;
    }
    if (remainingRevisions !== 0) throw new Error("Incomplete retirement revision inventory");
  }

  static open(address: RetirementHistoryAddress, run: RunContext): HistoryFailure |
      { readonly status: "observed"; readonly attempt: RetirementHistoryAttempt } {
    let scope: RetirementHistoryScope;
    try { scope = observationScope(address, run); } catch { return failure("scope_mismatch"); }
    const publisher = publishers.get(scope.publisherId);
    if (!publisher) return failure("source_unavailable");
    let reply: RetirementHistoryBaseline | undefined;
    try { reply = publisher.open(scope); } catch { return failure("source_unavailable"); }
    try {
      if (!reply || !Array.isArray(reply.entries) || reply.entries.length > maxEntries) return failure("history_incomplete");
      const baseline = captureSourceData(reply);
      if (!same(scope, baseline.scope)) return failure("scope_mismatch");
      if (!replyMatches(scope, baseline) || baseline.completeness !== "complete_since_commencement" ||
          !validInstant(baseline.commencement) || baseline.commencement > scope.dataCutoff ||
          baseline.completeThrough !== scope.dataCutoff || baseline.entries.length !== baseline.frontier.entryCount)
        return failure("history_incomplete");
      return { status: "observed", attempt: new RetirementHistoryAttempt(scope, publisher, baseline) };
    } catch { return failure("history_incomplete"); }
  }

  #install(entry: RetirementHistoryEntry): boolean {
    if (!validEntry(entry, this.#scope, this.#commencement)) return false;
    const prior = this.#entries.get(entry.operationId);
    if (prior ? prior.kind === "withdrawn" || entry.revision !== prior.revision + 1 ||
      entry.sourceId !== prior.sourceId || entry.withdrawalId !== prior.withdrawalId ||
      entry.effectiveAt !== prior.effectiveAt || entry.publishedAt < prior.publishedAt || entry.knownAt < prior.knownAt :
      this.#sources.has(entry.sourceId) || this.#withdrawals.has(entry.withdrawalId)) return false;
    if (entry.kind === "original") {
      const ids = originalIdentities(entry);
      if (!claimIdentities(this.#authorizationOwners, ids.authorizations, entry.operationId) ||
          !claimIdentities(this.#withholdingOwners, ids.withholding, entry.operationId)) return false;
    }
    this.#entries.set(entry.operationId, entry);
    this.#sources.add(entry.sourceId);
    this.#withdrawals.add(entry.withdrawalId);
    return true;
  }

  #reject(reason: HistoryFailureReason): HistoryFailure {
    return this.#invalid ??= failure(reason);
  }

  /** Pin an already observed occurrence for the life of this attempt. Any
   * amendment or withdrawal of it, including one earlier than the horizon,
   * invalidates the attempt even when a later event is unchanged. */
  watchOriginal(operationId: string): Original | undefined {
    if (this.#invalid || this.#reading) return undefined;
    const entry = this.#entries.get(operationId);
    if (entry?.kind !== "original") return undefined;
    this.#watched.add(operationId);
    return entry;
  }

  advance(): HistoryFailure | { readonly status: "observed" } {
    if (this.#invalid) return this.#invalid;
    if (this.#reading) return this.#reject("history_incomplete");
    this.#reading = true;
    try {
      let reply: RetirementHistoryDelta | undefined;
      try { reply = this.#publisher.changesSince(this.#scope, this.#frontier); }
      catch { return this.#reject("source_unavailable"); }
      if (this.#invalid) return this.#invalid;
      if (!reply) return this.#reject("source_unavailable");
      if (!Array.isArray(reply.changes) || reply.changes.length > maxChanges) return this.#reject("history_incomplete");
      const delta = captureSourceData(reply);
      let epoch = this.#frontier.epoch;
      if (!same(this.#scope, delta.scope)) return this.#reject("scope_mismatch");
      if (!replyMatches(this.#scope, delta) || delta.previousEpoch !== epoch ||
          delta.frontier.epoch - epoch !== delta.changes.length ||
          delta.frontier.entryCount < this.#entries.size) return this.#reject("history_incomplete");
      for (const change of delta.changes) {
        if (change.epoch !== ++epoch) return this.#reject("history_incomplete");
        if (change.kind === "authority") return this.#reject(
          change.authorityRevision === this.#frontier.authorityRevision + 1 ? "source_changed" : "history_incomplete");
        if (change.kind !== "entry") return this.#reject("history_incomplete");
        const { entry } = change;
        if (!this.#entries.has(entry.operationId) && (entry.kind === "withdrawn" || entry.revision !== 1))
          return this.#reject("history_incomplete");
        if (!this.#install(entry)) return this.#reject("history_incomplete");
        if (this.#watched.has(entry.operationId)) return this.#reject("source_changed");
      }
      if (delta.frontier.authorityRevision !== this.#frontier.authorityRevision || delta.frontier.entryCount !== this.#entries.size)
        return this.#reject("history_incomplete");
      this.#frontier = delta.frontier;
      return { status: "observed" };
    } catch { return this.#reject("history_incomplete"); }
    finally { this.#reading = false; }
  }

  /** Exercise only fenced observation. There is intentionally no production
   * financial callback. A future selected writer needs its actual canonical
   * promotion and source/usage validation inside the producer-owned fence. */
  observeCurrent(): HistoryFailure | { readonly status: "observed" } |
      { readonly status: "unsupported"; readonly reason: "publisher_guard_unsupported" } {
    const advanced = this.advance();
    if (advanced.status !== "observed") return advanced;
    const guard = this.#publisher.withCurrentRevision;
    if (!guard) return { status: "unsupported", reason: "publisher_guard_unsupported" };
    const marker = Object.freeze({});
    let calls = 0;
    let active = true;
    this.#reading = true;
    try {
      const result = guard(this.#scope, this.#frontier, () => {
        if (!active || ++calls !== 1) throw new Error("Invalid retirement publisher guard callback");
        return marker;
      });
      if (this.#invalid) return this.#invalid;
      if (result.status === "incomplete") return this.#reject(result.reason === "source_changed" ? "source_changed" : "source_unavailable");
      return result.status === "current" && calls === 1 && result.value === marker
        ? { status: "observed" } : this.#reject("history_incomplete");
    } catch { return this.#reject("source_unavailable"); }
    finally { active = false; this.#reading = false; }
  }
}

export type RecurringRetirementReadiness = HistoryFailure |
  { readonly status: "unsupported"; readonly reason: "publisher_guard_unsupported" | "funded_rmd_route_unsupported" };

/** The ordinary recurring request cannot produce cash or annual applied credit.
 * Independent BANK, legal and canonical funded-route authority are still needed
 * even when a host can freshly observe a complete fenced custodian ledger. */
export function assessRecurringRetirementHistory(address: RetirementHistoryAddress, run: RunContext): RecurringRetirementReadiness {
  const opened = RetirementHistoryAttempt.open(address, run);
  if (opened.status !== "observed") return opened;
  const current = opened.attempt.observeCurrent();
  return current.status === "observed" ? { status: "unsupported", reason: "funded_rmd_route_unsupported" } : current;
}
