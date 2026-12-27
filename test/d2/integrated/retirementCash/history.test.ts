import { expect, it } from "vitest";
import { RetirementHistoryAttempt, assessRecurringRetirementHistory, registerRetirementHistoryPublisher,
  type RetirementHistoryAddress, type RetirementHistoryBaseline, type RetirementHistoryChange,
  type RetirementHistoryEntry, type RetirementHistoryPublisher, type RetirementHistoryScope,
} from "../../../../src/simulation/d2/integration/retirementCash/history.js";
import { canonicalSerialize, type RunContext } from "../../../../src/simulation/run.js";
import { instant } from "../../../../src/time/index.js";
import { money } from "../../../../src/values/index.js";
import { fixture, ids, input } from "./scenario.js";

const at = (date: string) => instant(`${date}T00:00:00.000Z`);
const context = { ...fixture(24, undefined, "2026-01").context, asOf: at("2028-01-01"), dataCutoff: at("2028-01-01") };
const commencement = at("2020-01-01");
const address = (publisherId: string): RetirementHistoryAddress =>
  ({ publisherId, householdId: ids.household, personId: ids.person, accountId: ids.ira });
type Original = Extract<RetirementHistoryEntry, { kind: "original" }>;
const bytes = (value: unknown) => Buffer.byteLength(canonicalSerialize(value));
const event = (month: string, label = month, withheld = "19.81"): Original => {
  const { withdrawals } = input(fixture(1, undefined, month), label);
  const request = withdrawals.requests[0]!;
  const gross = money("497.63");
  const effectiveAt = at(request.effectiveAt);
  return { kind: "original", operationId: request.operationId, sourceId: `issuer:${label}`, withdrawalId: request.withdrawalId,
    revision: 1, publishedAt: effectiveAt, knownAt: effectiveAt, effectiveAt, net: gross.minus(money(withheld)), withholding: money(withheld),
    input: { ...withdrawals, requests: [{ ...request, grossAmount: gross, authorization: { ...request.authorization!, grossAmount: gross },
      withholding: { ...request.withholding!, instructions: request.withholding!.instructions.map((row, index) =>
        index === 0 ? { ...row, amount: money(withheld) } : row) } }] } };
};
const revised = (entry: Original): Original => {
  const request = entry.input.requests[0]!;
  const grossAmount = request.grossAmount.plus(money("0.01"));
  return { ...entry, revision: entry.revision + 1, publishedAt: at("2026-03-01"), knownAt: at("2026-03-01"),
    net: entry.net.plus(money("0.01")), input: { ...entry.input, requests: [{
      ...request, grossAmount, authorization: { ...request.authorization!, grossAmount },
    }] } };
};
const withdrawn = ({ input: _input, net: _net, withholding: _withholding, ...entry }: Original): RetirementHistoryEntry =>
  ({ ...entry, kind: "withdrawn", revision: entry.revision + 1, publishedAt: at("2026-03-01"), knownAt: at("2026-03-01") });

/** One independently mutable synthetic owner for the actual consumer protocol.
 * Its fence owns exclusion and invalidates swallowed reentrant writes. */
class Publisher {
  readonly scope: RetirementHistoryScope;
  readonly entries = new Map<string, RetirementHistoryEntry>();
  readonly changes: RetirementHistoryChange[] = [];
  readonly metrics = { opens: 0, deltas: 0, guards: 0, returnedBytes: 0 };
  authorityRevision = 0;
  beforeGuard?: () => void;
  insideGuard?: () => void;
  transformBaseline?: (baseline: RetirementHistoryBaseline) => RetirementHistoryBaseline;
  private fenced = false;
  private conflict = false;

  constructor(readonly selection: RetirementHistoryAddress, run = context) {
    const { runId, scenarioId, asOf, dataCutoff, simulationStart, simulationEnd } = run;
    this.scope = { ...selection, version: "retirement-history-scope/v1", runId, scenarioId, asOf,
      dataCutoff, simulationStart, simulationEnd };
  }

  private frontier() {
    return { epoch: this.changes.length, entryCount: this.entries.size, authorityRevision: this.authorityRevision };
  }

  private assertMutable() {
    if (this.fenced) {
      this.conflict = true;
      throw new Error("Revision fence rejects reentrant writes");
    }
  }

  publish(entry: RetirementHistoryEntry) {
    this.assertMutable();
    this.entries.set(entry.operationId, entry);
    this.changes.push({ epoch: this.changes.length + 1, kind: "entry", entry });
  }

  revokeAuthority() {
    this.assertMutable();
    this.changes.push({ epoch: this.changes.length + 1, kind: "authority", authorityRevision: ++this.authorityRevision });
  }

  install(mode: "guard" | "read" = "guard") {
    const port: RetirementHistoryPublisher = {
      publisherId: this.selection.publisherId,
      open: scope => {
        this.metrics.opens++;
        if (canonicalSerialize(scope) !== canonicalSerialize(this.scope)) return undefined;
        const baseline: RetirementHistoryBaseline = { scope: this.scope, frontier: this.frontier(), entries: [...this.entries.values()],
          completeness: "complete_since_commencement", commencement, completeThrough: this.scope.dataCutoff };
        const reply = this.transformBaseline?.(baseline) ?? baseline;
        this.metrics.returnedBytes += bytes(reply);
        return reply;
      },
      changesSince: (scope, frontier) => {
        this.metrics.deltas++;
        if (canonicalSerialize(scope) !== canonicalSerialize(this.scope)) return undefined;
        const reply = { scope: this.scope, frontier: this.frontier(), previousEpoch: frontier.epoch, changes: this.changes.slice(frontier.epoch) };
        this.metrics.returnedBytes += bytes(reply);
        return reply;
      },
      ...(mode === "read" ? {} : { withCurrentRevision: <T>(scope: RetirementHistoryScope, frontier: ReturnType<Publisher["frontier"]>,
        observe: () => T) => {
        this.metrics.guards++;
        this.beforeGuard?.();
        if (this.fenced || canonicalSerialize(scope) !== canonicalSerialize(this.scope) ||
            canonicalSerialize(frontier) !== canonicalSerialize(this.frontier()))
          return { status: "incomplete", reason: "source_changed" } as const;
        this.fenced = true;
        this.conflict = false;
        try {
          const value = observe();
          this.insideGuard?.();
          return this.conflict ? { status: "incomplete", reason: "source_changed" } as const : { status: "current", value } as const;
        } finally { this.fenced = false; }
      } }),
    };
    registerRetirementHistoryPublisher(port);
  }
}

function open(publisher: Publisher, run: RunContext = context) {
  const result = RetirementHistoryAttempt.open(publisher.selection, run);
  if (result.status !== "observed") throw new Error(JSON.stringify(result));
  return result.attempt;
}

it.each(["withdrawal", "amendment"] as const)("rejects a January %s before an unchanged February", kind => {
  const publisher = new Publisher(address(`synthetic-january-${kind}`));
  const january = event("2026-01");
  const february = event("2026-02");
  publisher.publish(january);
  publisher.publish(february);
  publisher.install();
  const attempt = open(publisher);
  expect(attempt.watchOriginal(january.operationId)?.net).toEqual(money("477.82"));
  expect(attempt.watchOriginal(february.operationId)?.withholding).toEqual(money("19.81"));
  publisher.publish(kind === "withdrawal" ? withdrawn(january) : revised(january));
  expect(publisher.entries.get(february.operationId)).toBe(february);
  expect(attempt.observeCurrent()).toEqual({ status: "incomplete", reason: "source_changed" });
  expect(attempt.watchOriginal(february.operationId)).toBeUndefined();
  const cold = open(publisher);
  expect(cold.watchOriginal(january.operationId)?.revision).toBe(kind === "withdrawal" ? undefined : 2);
  expect(cold.watchOriginal(january.operationId)?.net).toEqual(kind === "withdrawal" ? undefined : money("477.83"));
  expect(cold.watchOriginal(february.operationId)?.revision).toBe(1);
});

it.each(["before", "inside"] as const)("rejects a source change %s the synthetic fence without observing stale history", when => {
  const publisher = new Publisher(address(`synthetic-race-${when}`));
  const january = event("2026-01");
  publisher.publish(january);
  publisher.install();
  const attempt = open(publisher);
  attempt.watchOriginal(january.operationId);
  if (when === "before") publisher.beforeGuard = () => publisher.publish(withdrawn(january));
  else publisher.insideGuard = () => expect(() => publisher.publish(withdrawn(january))).toThrow("reentrant writes");
  expect(attempt.observeCurrent()).toEqual({ status: "incomplete", reason: "source_changed" });
  expect(publisher.entries.get(january.operationId)?.kind).toBe(when === "before" ? "withdrawn" : "original");
  expect(attempt.advance()).toEqual({ status: "incomplete", reason: "source_changed" });
  if (when === "inside") publisher.publish(withdrawn(january));
});

it("requires an installed publisher and its guard even with a complete empty inventory", () => {
  const publisher = new Publisher(address("synthetic-read-only"));
  expect(assessRecurringRetirementHistory(address("synthetic-point-reader-only"), context))
    .toEqual({ status: "incomplete", reason: "source_unavailable" });
  publisher.install("read");
  expect(assessRecurringRetirementHistory(publisher.selection, context))
    .toEqual({ status: "unsupported", reason: "publisher_guard_unsupported" });
  const guarded = new Publisher(address("synthetic-empty-guarded"));
  guarded.install();
  expect(assessRecurringRetirementHistory(guarded.selection, context))
    .toEqual({ status: "unsupported", reason: "funded_rmd_route_unsupported" });
  expect(guarded.metrics.guards).toBe(1);
});

it.each(["late", "missing", "one-cent", "owner", "scope", "duplicate", "missing-revision"] as const)("rejects %s on fresh open", kind => {
  const publisher = new Publisher(address(`synthetic-baseline-${kind}`));
  const january = event("2026-01");
  const february = event("2026-02");
  publisher.publish(january);
  publisher.publish(february);
  publisher.transformBaseline = baseline => {
    switch (kind) {
      case "late": return { ...baseline, completeThrough: at("2027-12-31") };
      case "missing": return { ...baseline, entries: [february] };
      case "one-cent": return { ...baseline, entries: [{ ...january, net: money("477.83") }, february] };
      case "owner": return { ...baseline, entries: [january, { ...february, input: {
        ...february.input, requests: february.input.requests.map(row => ({ ...row, personId: ids.other })),
      } }] };
      case "scope": return { ...baseline, scope: { ...baseline.scope, scenarioId: "another-scenario" } };
      case "duplicate": return { ...baseline, entries: [january, { ...february, sourceId: january.sourceId }] };
      case "missing-revision": return { ...baseline, frontier: { ...baseline.frontier, epoch: 3 } };
    }
  };
  publisher.install();
  expect(RetirementHistoryAttempt.open(publisher.selection, context)).toEqual({ status: "incomplete",
    reason: kind === "scope" ? "scope_mismatch" : "history_incomplete" });
});

it.each(["gap", "authority", "revived"] as const)("discards the attempt after a %s in incremental history", kind => {
  const publisher = new Publisher(address(`synthetic-delta-${kind}`));
  const january = event("2026-01");
  const february = event("2026-02");
  publisher.publish(january);
  publisher.install();
  const attempt = open(publisher);
  publisher.publish(february);
  if (kind === "gap") publisher.changes[1] = { ...publisher.changes[1]!, epoch: 3 };
  if (kind === "authority") publisher.revokeAuthority();
  if (kind === "revived") {
    publisher.publish(withdrawn(january));
    publisher.publish({ ...january, revision: 3, knownAt: at("2026-03-02") });
  }
  expect(attempt.advance()).toEqual({ status: "incomplete", reason: kind === "authority" ? "source_changed" : "history_incomplete" });
  expect(attempt.watchOriginal(february.operationId)).toBeUndefined();
});

it("measures real consumer capture and synthetic producer work over 1, 12 and 24 installments", () => {
  const growth = [1, 12, 24].map(count => {
    const run = { ...context, simulationEnd: fixture(count, undefined, "2026-01").context.simulationEnd };
    const publisher = new Publisher(address(`synthetic-growth-${count}`), run);
    publisher.install();
    const attempt = open(publisher, run);
    const retained: Original[] = [];
    for (let i = 0; i < count; i++) {
      const original = event(`${2026 + Math.floor(i / 12)}-${String(i % 12 + 1).padStart(2, "0")}`, undefined, "0");
      publisher.publish(original);
      expect(attempt.observeCurrent()).toEqual({ status: "observed" });
      const captured = attempt.watchOriginal(original.operationId)!;
      expect(captured).not.toBe(original);
      expect(Object.isFrozen(captured.input.requests[0])).toBe(true);
      expect(captured.withholding).toEqual(money("0"));
      retained.push(captured);
    }
    const cold = open(publisher, run);
    for (const original of retained) expect(cold.watchOriginal(original.operationId)).toEqual(original);
    expect(cold.observeCurrent()).toEqual({ status: "observed" });
    return { count, ...publisher.metrics, immutableBytes: bytes(retained), retainedOriginals: retained.length };
  });
  for (const row of growth) {
    expect(row).toMatchObject({ opens: 2, deltas: row.count + 1, guards: row.count + 1, retainedOriginals: row.count });
  }
  for (const key of ["returnedBytes", "immutableBytes", "deltas", "guards"] as const)
    expect(growth[2]![key] / growth[1]![key]).toBeLessThanOrEqual(2.5);
  console.info("#350 retirement history source work", JSON.stringify(growth));
});
