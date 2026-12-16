import { failValidation } from "../../../../diagnostics/index.js";
import type { Instant } from "../../../../time/index.js";

let active: Map<string, string> | undefined;
let replayCapture: ((key: string, observation: ReplayObservation) => void) | undefined;

interface ReplayObservation {
  readonly owner: "lender" | "bank" | "issuer";
  readonly domain: "fixed_loan_original" | "consumer_debt_original";
  readonly digest: string;
  readonly readDigest: () => string;
  readonly eventAt?: Instant;
}

type OriginalRecheck = (issuerReads?: Map<string, string>) => void;

/** An exact issuer query can occur in multiple dispatches. Reuse its fresh
 * answer only within this synchronous validation pass. BANK and lender reads
 * retain their own boundaries. Each callback or release starts a new pass. */
export function recheckDebtObservationPhase(checks: readonly OriginalRecheck[]): void {
  const issuerReads = new Map<string, string>();
  for (const check of checks) check(issuerReads);
}

/** Execution is synchronous. The scheduler shares period-local observations
 * of each exact event query across speculative work and final dispatch. */
export function withFixedLoanOriginalObservations<T>(observations: Map<string, string>, execute: () => T): T {
  const previous = active;
  active = observations;
  try {
    return execute();
  } finally {
    active = previous;
  }
}

export function observeFixedLoanOriginal(owner: ReplayObservation["owner"], queryKey: string, digest: string, readDigest: () => string,
  eventAt?: Instant, domain: ReplayObservation["domain"] = owner === "issuer" ? "consumer_debt_original" : "fixed_loan_original"): void {
  const key = `${owner}:${queryKey}`;
  const previous = active?.get(key);
  if (previous !== undefined && previous !== digest)
    changed(domain);
  active?.set(key, digest);
  replayCapture?.(key, { owner, domain, digest, readDigest, ...(eventAt === undefined ? {} : { eventAt }) });
}

function changed(domain: ReplayObservation["domain"]): never {
  return failValidation({ severity: "error", code: domain === "consumer_debt_original" ? "B1_DEBT_ORIGINAL_CHANGED" : "FIXED_LOAN_ORIGINAL_CHANGED",
    entityType: domain, message: "Source original changed during execution or since replay admission" });
}

/** Retain one private recheck per exact query reconstructed from the execution
 * basis, including qualified lender reads without postings and BANK denials
 * observed in discarded alternatives. Never take this inventory from the wire. */
export function captureFixedLoanReplayObservations<T>(execute: () => T,
  keep?: (result: T, eventAt: Instant | undefined) => boolean,
  bindActive?: (observe: (() => void) | undefined) => void): { readonly result: T; readonly recheck: OriginalRecheck } {
  const bank = new Map<string, ReplayObservation>(), lender = new Map<string, ReplayObservation>();
  const previous = replayCapture;
  replayCapture = (key, observation) => {
    const inventory = observation.owner === "bank" ? bank : lender;
    const prior = inventory.get(key);
    if (prior === undefined) inventory.set(key, observation);
    else if (prior.digest !== observation.digest) changed(observation.domain);
    previous?.(key, observation);
  };
  const reobserve = (observations: Iterable<readonly [string, ReplayObservation]>, issuerReads?: Map<string, string>) => {
    for (const [key, { digest, readDigest, owner, domain }] of observations) {
      if (owner !== "issuer") issuerReads?.clear();
      const reusable = owner === "issuer" ? issuerReads : undefined;
      const actual = reusable?.get(key) ?? readDigest();
      if (actual !== digest) changed(domain);
      reusable?.set(key, actual);
    }
  };
  try {
    bindActive?.(() => { reobserve(bank); reobserve(lender); });
    const result = execute();
    const observations = [...bank, ...lender].filter(([, row]) => keep?.(result, row.eventAt) ?? true);
    return { result, recheck: issuerReads => reobserve(observations, issuerReads) };
  } finally {
    replayCapture = previous;
    bindActive?.(undefined);
  }
}

const standaloneObservations = new WeakMap<object, () => void>();

/** Retain exact committed occurrence reads even when no journal was needed. */
export function observeStandaloneFixedLoanRun<T extends { readonly reachedThrough?: Instant }>(execute: () => T): T {
  const { result, recheck } = captureFixedLoanReplayObservations(execute, (run, at) =>
    at !== undefined && run.reachedThrough !== undefined && at < run.reachedThrough);
  recheck();
  standaloneObservations.set(result, recheck);
  return result;
}

export const reobserveStandaloneFixedLoanRun = (result: object): void => { standaloneObservations.get(result)?.(); };
