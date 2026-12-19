import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

// F0 only: synthetic publisher and selection markers. No financial writer,
// production registration, actual BANK proof or RMD satisfaction is created.
const scope = Object.freeze({ publisher: "synthetic", household: "h", run: "r", scenario: "s",
  owner: "p", account: "ira", year: 2026, asOf: "2026-12-31", cutoff: "2026-12-31",
  start: "2026-01-01", end: "2027-01-01" });
type Scope = { readonly [K in keyof typeof scope]: K extends "year" ? number : string };
type Original = Readonly<{ id: string; revision: number; authorization: string; owner: string;
  account: string; year: number; effective: string; published: string; known: string; units: string }>;
type Change = Readonly<{ epoch: number; kind: "upsert"; original: Original }>
  | Readonly<{ epoch: number; kind: "withdraw"; id: string; revision: number }>
  | Readonly<{ epoch: number; kind: "authority"; usage: string; authorized: boolean }>;
type Frontier = Readonly<{ scope: Scope; epoch: number; count: number }>;
type Baseline = Readonly<{ frontier: Frontier; originals: readonly Original[]; usage: string; authorized: boolean }>;
type Delta = Readonly<{ frontier: Frontier; previous: number; changes: readonly Change[] }>;
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const digest = (value: Original) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function requireThat(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}
function original(i: number): Original {
  const id = String(i).padStart(2, "0");
  const effective = `2026-${String(Math.ceil(i / 2)).padStart(2, "0")}-${i % 2 ? "01" : "15"}`;
  return Object.freeze({ id, revision: 1, authorization: `approval-${id}`, owner: scope.owner,
    account: scope.account, year: scope.year, effective, published: effective, known: effective, units: "100" });
}

class Publisher {
  private readonly active = new Map<string, Original>();
  private readonly retired = new Set<string>();
  private readonly log: Change[] = [];
  private readonly selected = new Map<string, number>();
  private locked = false;
  private violated = false;
  private usage = "usage-1";
  private authorized = true;
  readonly counts = { points: 0, baselines: 0, deltas: 0, guards: 0, originalBytes: 0, wireBytes: 0 };

  private checkScope(request: Scope) {
    requireThat(equal(request, scope), "scope mismatch");
  }
  private mutable() {
    if (this.locked) {
      this.violated = true;
      throw new Error("mutation or reentry under fence");
    }
  }
  private frontier(): Frontier {
    return Object.freeze({ scope, epoch: this.log.length, count: this.active.size });
  }
  upsert(input: Original) {
    this.mutable();
    const prior = this.active.get(input.id);
    requireThat(!this.retired.has(input.id) && input.revision === (prior?.revision ?? 0) + 1, "revision reuse");
    const value = Object.freeze({ ...input });
    this.active.set(value.id, value);
    this.log.push(Object.freeze({ epoch: this.log.length + 1, kind: "upsert", original: value }));
  }
  withdraw(id: string) {
    this.mutable();
    const prior = this.active.get(id);
    requireThat(prior, "missing original");
    this.active.delete(id);
    this.retired.add(id);
    this.log.push(Object.freeze({ epoch: this.log.length + 1, kind: "withdraw", id, revision: prior.revision }));
  }
  changeAuthority(usage: string, authorized: boolean) {
    this.mutable();
    this.usage = usage;
    this.authorized = authorized;
    this.log.push(Object.freeze({ epoch: this.log.length + 1, kind: "authority", usage, authorized }));
  }
  read(id: string, request: Scope): Original | undefined {
    this.checkScope(request);
    this.counts.points++;
    return this.active.get(id);
  }
  open(request: Scope): Baseline {
    this.checkScope(request);
    this.counts.baselines++;
    const originals = [...this.active.values()];
    const baseline = { frontier: this.frontier(), originals, usage: this.usage, authorized: this.authorized };
    this.counts.originalBytes += originals.reduce((sum, value) => sum + bytes(value), 0);
    this.counts.wireBytes += bytes(baseline);
    return baseline;
  }
  changesSince(request: Scope, previous: Frontier): Delta {
    this.checkScope(request);
    this.checkScope(previous.scope);
    requireThat(Number.isInteger(previous.epoch) && previous.epoch >= 0 && previous.epoch <= this.log.length, "invalid epoch");
    const changes = this.log.slice(previous.epoch);
    const delta = { frontier: this.frontier(), previous: previous.epoch, changes };
    this.counts.deltas++;
    this.counts.originalBytes += changes.reduce((sum, change) => sum + (change.kind === "upsert" ? bytes(change.original) : 0), 0);
    this.counts.wireBytes += bytes(delta);
    return delta;
  }
  isCurrent(request: Scope, frontier: Frontier): boolean {
    this.checkScope(request);
    return equal(frontier, this.frontier());
  }
  // The synthetic selected marker is installed inside the publisher's own
  // synchronous guard. Work can only stage a marker, never install it itself.
  withCurrentRevision(request: Scope, frontier: Frontier, work: () => Original) {
    this.mutable();
    this.counts.guards++;
    requireThat(this.isCurrent(request, frontier), "stale frontier");
    this.locked = true;
    this.violated = false;
    try {
      const candidate = work();
      requireThat(!this.violated, "violated fence");
      requireThat(this.authorized && equal(this.active.get(candidate.id), candidate), "invalid candidate");
      requireThat(!this.selected.has(candidate.id), "duplicate selection");
      this.selected.set(candidate.id, candidate.revision);
    } finally {
      this.locked = false;
    }
  }
  selectedRevision(id: string) { return this.selected.get(id); }
}

// Attempt-scoped consumer. A failed delta poisons the attempt; reopen from
// the independent owner. No recovery by accepting a consumer-supplied root.
class Attempt {
  private readonly active = new Map<string, Original>();
  private readonly approvals = new Map<string, string>();
  private readonly retired = new Set<string>();
  private readonly prefix = new Map<string, number>();
  private frontier: Frontier;
  private usable = false;
  readonly counts = { validatedBytes: 0, prefixChecks: 0, deltaRows: 0 };

  constructor(baseline: Baseline, prefix: readonly Original[] = []) {
    requireThat(equal(baseline.frontier.scope, scope), "scope mismatch");
    requireThat(baseline.authorized && baseline.usage === "usage-1", "authority changed");
    this.frontier = baseline.frontier;
    for (const value of baseline.originals) this.install(value, true);
    requireThat(this.active.size === baseline.frontier.count, "missing original");
    for (const value of prefix) {
      this.counts.prefixChecks++;
      requireThat(equal(this.active.get(value.id), value) && !this.prefix.has(value.id), "invalid prefix");
      this.prefix.set(value.id, value.revision);
    }
    this.usable = true;
  }
  private install(value: Original, baseline: boolean) {
    this.counts.validatedBytes += bytes(value);
    requireThat(value.owner === scope.owner && value.account === scope.account && value.year === scope.year
      && value.effective >= scope.start && value.effective < scope.end && value.effective.startsWith(String(value.year))
      && value.published <= value.known && value.known <= scope.cutoff && value.known <= scope.asOf
      && value.known <= value.effective, "original scope/time");
    const prior = this.active.get(value.id);
    requireThat(!this.retired.has(value.id) && (baseline ? !prior && value.revision > 0 : value.revision === (prior?.revision ?? 0) + 1), "duplicate or revision reuse");
    const owner = this.approvals.get(value.authorization);
    requireThat(owner === undefined || owner === value.id, "authorization alias");
    requireThat(!this.prefix.has(value.id), "invalid prefix");
    this.approvals.set(value.authorization, value.id);
    this.active.set(value.id, value);
  }
  advance(delta: Delta) {
    requireThat(this.usable, "invalid attempt");
    this.usable = false;
    requireThat(equal(delta.frontier.scope, scope) && delta.previous === this.frontier.epoch, "wrong delta base");
    let epoch = delta.previous;
    for (const change of delta.changes) {
      this.counts.deltaRows++;
      requireThat(change.epoch === ++epoch, "epoch gap");
      if (change.kind === "upsert") this.install(change.original, false);
      else if (change.kind === "withdraw") {
        const prior = this.active.get(change.id);
        requireThat(prior && prior.revision === change.revision, "invalid tombstone");
        requireThat(!this.prefix.has(change.id), "invalid prefix");
        this.active.delete(change.id);
        this.retired.add(change.id);
      } else requireThat(change.usage === "usage-1" && change.authorized, "authority changed");
    }
    requireThat(epoch === delta.frontier.epoch && this.active.size === delta.frontier.count, "incomplete delta");
    this.frontier = delta.frontier;
    this.usable = true;
  }
  current(publisher: Publisher) {
    return this.usable && publisher.isCurrent(scope, this.frontier);
  }
  refresh(publisher: Publisher) { this.advance(publisher.changesSince(scope, this.frontier)); }
  select(publisher: Publisher, id: string, during: () => void = () => {}) {
    requireThat(this.usable, "invalid attempt");
    const value = this.active.get(id);
    this.counts.prefixChecks++;
    requireThat(value && !this.prefix.has(id), "missing or duplicate selection");
    publisher.withCurrentRevision(scope, this.frontier, () => { during(); return value; });
    this.prefix.set(id, value.revision);
  }
}

describe("F0 synthetic retirement history feasibility", () => {
  it.each(["withdraw", "revise"] as const)("A point read cannot prove January %s; B/C reject stale history", mutation => {
    const publisher = new Publisher(), january = original(1), february = original(3);
    publisher.upsert(january); publisher.upsert(february);
    const before = publisher.read(february.id, scope);
    const attempt = new Attempt(publisher.open(scope), [january]);
    if (mutation === "withdraw") publisher.withdraw(january.id);
    else publisher.upsert({ ...january, revision: 2, units: "101" });
    expect(publisher.read(february.id, scope)).toEqual(before);
    expect(digest(publisher.read(february.id, scope)!)).toBe(digest(before!));
    expect(attempt.current(publisher)).toBe(false);
    expect(() => attempt.select(publisher, february.id)).toThrow("stale frontier");
    expect(() => attempt.refresh(publisher)).toThrow("invalid prefix");
    expect(publisher.selectedRevision(february.id)).toBeUndefined();
    expect(() => new Attempt(publisher.open(scope), [january])).toThrow("invalid prefix");
  });

  it("B last check races selected commit; C fences mutation and reentry", () => {
    const publisher = new Publisher(), jan = original(1), feb = original(3);
    publisher.upsert(jan); publisher.upsert(feb);
    const attempt = new Attempt(publisher.open(scope), [jan]);
    const checkedThenSelect = (between: () => void) => {
      requireThat(attempt.current(publisher), "stale frontier"); // B's last check
      between();
      return publisher.read(feb.id, scope)?.id;
    };
    expect(checkedThenSelect(() => publisher.withdraw(jan.id))).toBe(feb.id);
    expect(() => attempt.select(publisher, feb.id)).toThrow("stale frontier");
    const fresh = new Attempt(publisher.open(scope));
    expect(() => fresh.select(publisher, feb.id, () => publisher.withdraw(feb.id))).toThrow("mutation or reentry");
    expect(() => fresh.select(publisher, feb.id, () => fresh.select(publisher, feb.id))).toThrow("mutation or reentry");
    expect(() => fresh.select(publisher, feb.id, () => {
      try { publisher.changeAuthority("usage-2", false); } catch { /* swallowed mutation attempt */ }
    })).toThrow("violated fence");
    expect(() => fresh.select(publisher, feb.id, () => { throw new Error("work failed"); })).toThrow("work failed");
    expect(publisher.selectedRevision(feb.id)).toBeUndefined();
    fresh.select(publisher, feb.id);
    expect(publisher.selectedRevision(feb.id)).toBe(1);
    expect(() => fresh.select(publisher, feb.id)).toThrow("duplicate selection");
    publisher.withdraw(feb.id); // after commit: marker persists, release fails
    expect(publisher.selectedRevision(feb.id)).toBe(1);
    expect(fresh.current(publisher)).toBe(false);
    expect(() => fresh.refresh(publisher)).toThrow("invalid prefix");
  });

  it("rejects alias, duplicate, reused tombstone, epoch gap and missing original", () => {
    const publisher = new Publisher(), first = original(1), second = original(2);
    publisher.upsert(first);
    const baseline = publisher.open(scope);
    expect(() => new Attempt({ ...baseline, originals: [] })).toThrow("missing original");
    expect(() => new Attempt({ ...baseline, originals: [first, first] })).toThrow("duplicate");
    publisher.upsert({ ...second, authorization: first.authorization });
    expect(() => new Attempt(baseline).refresh(publisher)).toThrow("authorization alias");
    publisher.withdraw(second.id);
    expect(() => publisher.upsert(second)).toThrow("revision reuse");
    expect(() => publisher.withdraw(second.id)).toThrow("missing original");
    const delta = publisher.changesSince(scope, baseline.frontier);
    expect(() => new Attempt(baseline).advance({ ...delta, changes: delta.changes.slice(1) })).toThrow("epoch gap");
    expect(() => new Attempt(baseline).advance({ ...delta, changes: [] })).toThrow("incomplete delta");
    const tombstonePublisher = new Publisher();
    tombstonePublisher.upsert(first);
    const opening = tombstonePublisher.open(scope);
    tombstonePublisher.withdraw(first.id);
    const withdrawn = tombstonePublisher.changesSince(scope, opening.frontier);
    expect(() => new Attempt(opening).advance({ ...withdrawn, changes: [{ epoch: 2, kind: "withdraw", id: "absent", revision: 1 }] })).toThrow("invalid tombstone");
    const attempt = new Attempt(opening);
    attempt.advance(withdrawn);
    expect(attempt.current(tombstonePublisher)).toBe(true);
    expect(() => attempt.advance(withdrawn)).toThrow("wrong delta base");
  });

  it("accepts complete successive unselected amendments and withdrawal deltas", () => {
    const publisher = new Publisher(), jan = original(1), feb = original(3);
    publisher.upsert(jan);
    const attempt = new Attempt(publisher.open(scope));
    publisher.upsert({ ...jan, revision: 2, units: "101" });
    attempt.refresh(publisher);
    publisher.upsert({ ...jan, revision: 3, units: "102" });
    publisher.upsert(feb);
    attempt.refresh(publisher);
    publisher.withdraw(jan.id);
    attempt.refresh(publisher);
    expect(attempt.current(publisher)).toBe(true);
    expect(() => attempt.select(publisher, jan.id)).toThrow("missing or duplicate selection");
    attempt.select(publisher, feb.id);
    expect(publisher.selectedRevision(feb.id)).toBe(1);
    expect(publisher.selectedRevision(jan.id)).toBeUndefined();
  });

  it("binds independent scope, cutoff, effective time and account/year originals", () => {
    const publisher = new Publisher(); publisher.upsert(original(1));
    for (const key of Object.keys(scope) as (keyof Scope)[]) {
      const wrong = { ...scope, [key]: key === "year" ? 2027 : "wrong" };
      expect(() => publisher.open(wrong)).toThrow("scope mismatch");
    }
    const missingCutoff = { ...scope, cutoff: "" };
    expect(() => publisher.open(missingCutoff)).toThrow("scope mismatch");
    for (const patch of [{ owner: "other" }, { account: "other" }, { year: 2027 },
      { known: "2027-01-01" }, { known: "2026-01-02" }, { published: "2026-01-02" }, { effective: scope.end }]) {
      const other = new Publisher(); other.upsert({ ...original(1), ...patch });
      expect(() => new Attempt(other.open(scope))).toThrow("original scope/time");
    }
  });

  it.each([["usage-2", true], ["usage-1", false]] as const)("invalidates authority without new event (%s, %s)", (usage, authorized) => {
    const publisher = new Publisher(), first = original(1);
    publisher.upsert(first);
    const attempt = new Attempt(publisher.open(scope));
    publisher.changeAuthority(usage, authorized);
    expect(publisher.read(first.id, scope)).toEqual(first);
    expect(attempt.current(publisher)).toBe(false);
    expect(() => attempt.select(publisher, first.id)).toThrow("stale frontier");
    expect(() => attempt.refresh(publisher)).toThrow("authority changed");
    expect(() => new Attempt(publisher.open(scope))).toThrow("authority changed");
  });

  it("bounds 1/12/24 event baseline, delta, prefix and byte work", () => {
    const measure = (n: number) => {
      const publisher = new Publisher(); publisher.upsert(original(1));
      const attempt = new Attempt(publisher.open(scope));
      let uniqueBytes = 0, legacyFullHistoryBytes = 0, cumulative = 0;
      for (let i = 1; i <= n; i++) {
        const value = original(i);
        if (i > 1) { publisher.upsert(value); attempt.refresh(publisher); }
        uniqueBytes += bytes(value);
        cumulative += bytes(value);
        legacyFullHistoryBytes += cumulative;
        attempt.select(publisher, value.id);
        expect(publisher.selectedRevision(value.id)).toBe(1);
      }
      expect(attempt.current(publisher)).toBe(true);
      expect(publisher.counts).toMatchObject({ points: 0, baselines: 1, deltas: n - 1, guards: n, originalBytes: uniqueBytes });
      expect(attempt.counts).toEqual({ validatedBytes: uniqueBytes, prefixChecks: n, deltaRows: n - 1 });
      // Separate cold attempt: one complete baseline, one pass over selected prefix.
      const before = publisher.counts.originalBytes;
      const restored = new Attempt(publisher.open(scope), Array.from({ length: n }, (_, i) => original(i + 1)));
      expect(restored.counts).toEqual({ validatedBytes: uniqueBytes, prefixChecks: n, deltaRows: 0 });
      expect(publisher.counts.originalBytes - before).toBe(uniqueBytes);
      return { n, uniqueBytes, legacyFullHistoryBytes, wireBytes: publisher.counts.wireBytes,
        reads: publisher.counts.baselines + publisher.counts.deltas, prefixChecks: attempt.counts.prefixChecks + restored.counts.prefixChecks };
    };
    const results = [1, 12, 24].map(measure);
    const [, small, large] = results;
    for (const key of ["uniqueBytes", "wireBytes", "reads", "prefixChecks"] as const)
      expect(large![key] / small![key]).toBeLessThanOrEqual(2.5);
    expect(large!.legacyFullHistoryBytes / small!.legacyFullHistoryBytes).toBeGreaterThan(3.5);
    console.info("F0 synthetic source work", results);
  });

  it("exposes no conditional commit through A or B and grants no financial proof", () => {
    const publisher = new Publisher();
    const pointOnly = { read: publisher.read.bind(publisher) };
    const historyOnly = { ...pointOnly, open: publisher.open.bind(publisher), changesSince: publisher.changesSince.bind(publisher) };
    expect("withCurrentRevision" in pointOnly).toBe(false);
    expect("withCurrentRevision" in historyOnly).toBe(false);
    expect(publisher.selectedRevision(original(1).id)).toBeUndefined();
    expect("funding" in original(1)).toBe(false);
    expect("transactionId" in original(1)).toBe(false);
  });
});
