import { beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAuthoritativeState, legacyPaidExpenseReplayCommitments, observeAuthoritativeSourceHistory,
  registerHouseholdEconomicOriginalAuthority, type D2PostedTransactionProof } from "../../../../src/state/index.js";
import { idempotencyKey } from "../../../../src/identity/index.js";
import { claimId } from "../../../../src/semantics/identity.js";
import { sha256 } from "../../../../src/rules/tax/t1b/contentIdentity.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { money } from "../../../../src/values/index.js";
import { canonicalSerialize, createInputFingerprint } from "../../../../src/simulation/run.js";
import { composeMedicareObligations } from "../../../../src/simulation/d2/health/medicare/coordination/index.js";
import { applyHouseholdExecutionOverlay, replayHouseholdForecastWindow, runHouseholdKernel,
  type HouseholdKernelParticipant } from "../../../../src/simulation/householdExecution.js";
import { createPortableHouseholdReplayArtifact, restorePortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { portableHouseholdParticipant, restoreHouseholdParticipant } from "../../../../src/simulation/r3/participantCodec.js";
import { attachMedicareBank, medicareBankIrmaaExpenseDigest, type MedicareBankInput } from "../../../../src/simulation/d2/integration/medicareBank/index.js";
import { registerHouseholdExpenseOriginalProvider } from "../../../../src/simulation/d2/integration/householdBank/expenses.js";
import { bank, confirmations, payable, person, request } from "./scenario.js";
import { baseCutoff, control, installIrmaaPublishers, nativeIrmaaFixture, publishIrmaa, resetIrmaaPublishers, resetIrmaaReadCounts,
  syntheticIrmaaRequest, withGrant } from "./irmaaScenario.js";
import { attached as legacyNative, ids as legacyIds, install as installLegacyNative,
  request as legacyNativeRequest } from "../householdBankRetirementMedicare/scenario.js";

installIrmaaPublishers();
installLegacyNative();
beforeEach(resetIrmaaPublishers);

const attach = (input: MedicareBankInput) => {
  const attached = attachMedicareBank(input);
  expect(attached.diagnostics).toEqual([]);
  return attached.kernel;
};
const positive = (months = 1, cash = "10000") => {
  const f = nativeIrmaaFixture(months, cash);
  return { ...f, input: publishIrmaa(syntheticIrmaaRequest(), f.context, f.kernel) };
};
const rollback = (f: Pick<ReturnType<typeof positive>, "state" | "context">, kernel: MedicareBankInput["kernel"],
  diagnostic: string | { code: string; message: string }, context = f.context, resultTier: "summary" | "detail" = "summary") => {
  const before = canonicalSerialize(f.state);
  const result = resultTier === "detail"
    ? runHouseholdKernel({ kernel, runContext: context, resultTier: "detail" })
    : runHouseholdKernel({ kernel, runContext: context });
  expect(result.status).toBe("incomplete");
  expect(result.periods).toEqual([]);
  expect(result.stoppedAt).toBe(context.simulationStart);
  if (typeof diagnostic === "string") expect(JSON.stringify(result.diagnostics)).toContain(diagnostic);
  else expect(result.diagnostics).toContainEqual(expect.objectContaining(diagnostic));
  // Includes BANK, payables, claims, journal identities, and posting proofs.
  expect(canonicalSerialize(result.state)).toBe(before);
  expect(canonicalSerialize(f.state)).toBe(before);
};
const expectNoOriginalReads = () => {
  expect(control.expenseReads).toBe(0);
  expect(Object.values(control.inventories).map(c => c.reads)).toEqual([0, 0, 0, 0, 0]);
};
function expectIrsPublicationRace(f: ReturnType<typeof positive>, kernel: MedicareBankInput["kernel"],
  tier: "summary" | "detail", diagnostic: { code: string; message: string }): void {
  resetIrmaaReadCounts();
  const expenseClaims: string[] = [], changedReturns: string[] = [];
  control.expense = v => { expenseClaims.push(v.original.claimId); return v; };
  control.legal = (kind, _q, docs) => {
    if (kind !== "returns" || control.expenseReads !== 2) return docs;
    return docs.map(doc => {
      changedReturns.push(doc.claimId);
      return { ...doc, publication: "same amount, amended IRS publication" };
    });
  };
  rollback(f, kernel, diagnostic, f.context, tier);
  const first = f.input.confirmed.find(b => b.obligation.part === "part_b")!;
  const event = f.input.irmaaPins!.find(pin => pin.query.part === "part_b")!.query.eventAt;
  const claim = `obligation:recognition:expense:${first.expenseId}:${event}`;
  expect(expenseClaims).toEqual([claim, claim]);
  expect(control.expenseReads).toBe(2);
  // First qualification reads and verifies both Parts. The second reads the
  // amended return twice for the first pin and fails before the peer pin.
  expect(control.inventories.returns.reads).toBe(8);
  const returnClaim = `irs:filed:${f.input.request.irmaa.histories[0]!.taxReturnRef}`;
  expect(changedReturns).toEqual([returnClaim, returnClaim]);
}
const rejectAttachment = (i: MedicareBankInput, message: string) => {
  const rejected = attachMedicareBank(i);
  expect(rejected.kernel).toBe(i.kernel);
  expect(rejected.admittedOperationIds).toEqual([]);
  expect(rejected.diagnostics[0]?.diagnosticCode).toBe("MEDICARE_IRMAA_ORIGINAL_NOT_ADMITTED");
  expect(rejected.diagnostics[0]?.missingFacts.join(" ")).toContain(message);
};

function resign(input: MedicareBankInput, irmaaPins: NonNullable<MedicareBankInput["irmaaPins"]>): MedicareBankInput {
  return { ...input, irmaaPins, confirmed: input.confirmed.map(b => {
    const { householdExpenseSource: s, ...facts } = b;
    const pin = irmaaPins.find(p => p.query.part === b.obligation.part);
    if (!s || !pin) return b;
    return { ...facts, householdExpenseSource: { ...s, original: { ...s.original,
      digest: medicareBankIrmaaExpenseDigest(s.original, pin, facts, irmaaPins.filter(peer => peer !== pin)) } } };
  }) };
}

describe("independent standalone Medicare BANK IRMAA", () => {
  it.each([false, true])("pays literal B/D cents from independent original facts (grant %s)", grant => {
    const f = nativeIrmaaFixture();
    const r = syntheticIrmaaRequest();
    const i = publishIrmaa(grant ? withGrant(r) : r, f.context, f.kernel), kernel = attach(i);
    expect(attach({ ...i, kernel })).toBe(kernel);
    const observed: string[] = [];
    control.expense = v => { observed.push(v.original.claimId); return v; };
    const result = runHouseholdKernel({ kernel, runContext: f.context, resultTier: "detail" });
    expect(result.periods, JSON.stringify(result.diagnostics)).toHaveLength(1);
    expect(result.state.accounts[bank()]!.cash.equals(money("9763.99"))).toBe(true);
    expect(result.state.ssaMedicarePayments).toBeUndefined();
    const proofs = Object.values(result.state.d2PostedTransactions!);
    expect(proofs).toHaveLength(2);
    for (const b of i.confirmed) {
      const amount = money(b.obligation.part === "part_b" ? "103.58" : "132.43");
      const event = i.irmaaPins!.find(pin => pin.query.part === b.obligation.part)!.query.eventAt;
      const recognition = `recognition:expense:${b.expenseId}:${event}`;
      const claim = `obligation:${recognition}`, settlement = `settlement:${claim}`;
      const proof = proofs.find(p => p.transaction.id === `tx:${settlement}`)!;
      expect(result.state.obligations[claimId(claim)]!.originalAmount.equals(amount)).toBe(true);
      expect(result.state.obligations[claimId(claim)]!.settlementIds).toEqual([settlement]);
      expect(result.periods[0]!.transactions.some(tx => tx.id === `tx:recognition:${recognition}`)).toBe(true);
      expect(proof.registration).toMatchObject({ operationId: settlement, bankAccountId: bank(), personId: person(),
        kind: "household_domain", evidence: { version: "household-domain-posting/v2", originals: [{
          beneficiary: person(), original: b.householdExpenseSource!.original,
        }] } });
      expect(proof.transaction.legs[0]).toMatchObject({ type: "liability", entityId: payable(b.obligation.part) });
      expect(proof.transaction.legs[1]).toMatchObject({ type: "cash", accountId: bank(), cashFlowClass: "operating" });
      expect(proof.transaction.legs.every(leg => leg.amount.equals(amount))).toBe(true);
      expect(observed.filter(id => id === claim).length).toBeGreaterThanOrEqual(3);
    }
    expect(control.inventories.determinations.reads).toBeGreaterThan(2);
    expect(control.inventories[grant ? "lifeEvents" : "returns"].reads).toBeGreaterThan(2);
    expect(control.inventories[grant ? "returns" : "lifeEvents"].reads).toBe(0);
  });

  it("rechecks explicit zero total and recognizes an unfunded zero-surcharge bill without a paid proof", () => {
    const f = nativeIrmaaFixture(1, "10");
    const r = request("2026-06", ["part_b", "part_d", "part_a"], 0, { b: "0", d: "0" },
      { part_b: "0", part_d: "28.13", part_a: "0" });
    const i = publishIrmaa(r, f.context, f.kernel), kernel = attach(i);
    expect(i.irmaaPins).toHaveLength(2);
    expect(i.confirmed).toHaveLength(1);
    expect(kernel.executable.cashFlowInput?.expenses).toHaveLength(1);
    const seen = new Set<string>();
    control.legal = (kind, q, docs) => { if (kind === "determinations") seen.add(q.part); return docs; };
    const result = runHouseholdKernel({ kernel, runContext: f.context });
    expect(result.periods, JSON.stringify(result.diagnostics)).toHaveLength(1);
    expect(seen).toEqual(new Set(["part_b", "part_d"]));
    expect(result.state.accounts[bank()]!.cash.equals(money("10"))).toBe(true);
    expect(Object.values(result.state.d2PostedTransactions ?? {})).toEqual([]);
    const claims = Object.values(result.state.obligations);
    expect(claims).toHaveLength(1);
    expect(claims[0]!.originalAmount.equals(money("28.13"))).toBe(true);
    expect(claims[0]!.settlementIds).toEqual([]);
    expect(control.expenseReads).toBe(2);
    control.legal = (kind, q, docs) => kind === "determinations" && q.part === "part_b" ? undefined : docs;
    rollback(f, kernel, "MEDICARE_IRMAA_ORIGINAL_NOT_ADMITTED");
  });

  it("supports multiple members with a different payer and compatible non-B/D", () => {
    const f = nativeIrmaaFixture(1, "500", 2);
    const a = syntheticIrmaaRequest(), b = request("2026-06", ["part_b", "part_a"], 1, { b: "23.47", d: "12.36" },
      { part_b: "40.05", part_a: "0" });
    const members = [person(), person(1)];
    const r = { ...a, premiums: { ...a.premiums, memberIds: members,
      coverages: [...a.premiums.coverages, ...b.premiums.coverages.map(c => c.route.kind === "aftertax_bank"
        ? { ...c, route: { ...c.route, payerId: person(), sourceAccountId: bank() } } : c)],
      coordination: [...a.premiums.coordination, ...b.premiums.coordination] },
      irmaa: { ...a.irmaa, personIds: members, enrollments: [...a.irmaa.enrollments, ...b.irmaa.enrollments],
        histories: [...a.irmaa.histories, ...b.irmaa.histories] },
      inventories: [...a.inventories, ...b.inventories] };
    const i = publishIrmaa(r, f.context, f.kernel);
    const result = runHouseholdKernel({ kernel: attach(i), runContext: f.context });
    expect(result.periods, JSON.stringify(result.diagnostics)).toHaveLength(1);
    expect(result.state.accounts[bank()]!.cash.equals(money("200.47"))).toBe(true);
    const proof = Object.values(result.state.d2PostedTransactions!).find(p => p.registration.kind === "household_domain" &&
      p.registration.evidence.originals[0]?.beneficiary === person(1))!;
    expect(proof.registration.personId).toBe(person());
    expect(result.state.accounts[bank(1)]!.cash.equals(money("500"))).toBe(true);
  });

  it("rejects missing, duplicate, extra, forged and misaddressed pins and forbids legacy admission of the dedicated source", () => {
    const { input: i } = positive(), [b, d] = i.irmaaPins!;
    rejectAttachment({ ...i, irmaaPins: [b!] }, "exactly one");
    rejectAttachment({ ...i, irmaaPins: [b!, b!] }, "exactly one");
    rejectAttachment({ ...i, irmaaPins: [b!, d!, d!] }, "exactly one");
    rejectAttachment({ ...i, irmaaPins: [{ ...b!, candidateDigest: `sha256:${"a".repeat(64)}` }, d!] }, "pinned native");
    rejectAttachment(resign(i, [{ ...b!, candidateDigest: `sha256:${"a".repeat(64)}` }, d!]), "candidate or legal");
    rejectAttachment(resign(i, [{ ...b!, publisherId: "wrong-legal-publisher" }, d!]), "publisher or historical cutoff");
    for (const delta of [{ personId: person(1) }, { coverageId: "other" }, { period: { ...b!.query.period, start: civilDate("2026-06-02") } },
      { eventAt: instant("2026-06-03T00:00:00.000Z") }, { birthDate: civilDate("1950-01-03") }]) {
      const forged = resign(i, [{ ...b!, query: { ...b!.query, ...delta } }, d!]);
      const rejected = attachMedicareBank(forged);
      expect(rejected.kernel).toBe(i.kernel);
      expect(rejected.diagnostics[0]?.diagnosticCode).toBe("MEDICARE_IRMAA_ORIGINAL_NOT_ADMITTED");
    }
    const { version: _version, irmaaPins: _pins, ...legacy } = i;
    rejectAttachment(legacy, "dedicated IRMAA");
    expect(() => registerHouseholdExpenseOriginalProvider({ family: "medicare",
      publisherId: i.confirmed[0]!.householdExpenseSource!.original.publisherId, readOriginal: () => undefined })).toThrow();
  });

  it("checks birth date against the independent enrollment even when the expense address is consistently re-signed", () => {
    const f = nativeIrmaaFixture();
    const i = publishIrmaa(request("2026-06", ["part_b"]), f.context, f.kernel);
    const [pin] = i.irmaaPins!;
    const before = control.inventories.enrollments.reads;
    rejectAttachment(resign(i, [{ ...pin!, query: { ...pin!.query, birthDate: civilDate("1950-01-03") } }]), "candidate or legal");
    expect(control.inventories.enrollments.reads).toBeGreaterThan(before);
  });

  it("denies a same-dollar substituted request and an unused return even with regenerated confirmations", () => {
    const { input: i } = positive(), raw = i.request.irmaa, h = raw.histories[0]!;
    for (const histories of [[{ ...h, magi: money("101") }], [h, { ...h, taxYear: h.taxYear - 1 }]]) {
      const request = { ...i.request, irmaa: { ...raw, histories } };
      const confirmed = confirmations(request).map(b => ({ ...b, householdExpenseSource:
        i.confirmed.find(v => v.obligation.part === b.obligation.part)!.householdExpenseSource! }));
      rejectAttachment(resign({ ...i, request, confirmed }, i.irmaaPins!), "Scoped IRMAA histories");
    }
  });

  it("checks the full raw filing state, legal tier and determination rather than their dollar totals", () => {
    const f = nativeIrmaaFixture(), r = syntheticIrmaaRequest(), rule = r.irmaa.rules[0]!, table = rule.tables[0]!;
    const withFilingChoices = { ...r, irmaa: { ...r.irmaa, rules: [{ ...rule, tables: [
      table, { ...table, filingStatus: "head_of_household" },
    ] }] } };
    const filed = publishIrmaa(withFilingChoices, f.context, f.kernel);
    const apply = (i: MedicareBankInput, irmaa: MedicareBankInput["request"]["irmaa"]) => {
      const request = { ...i.request, irmaa };
      const confirmed = confirmations(request).map(b => ({ ...b, householdExpenseSource:
        i.confirmed.find(c => c.obligation.part === b.obligation.part)!.householdExpenseSource! }));
      return resign({ ...i, request, confirmed }, i.irmaaPins!);
    };
    rejectAttachment(apply(filed, { ...withFilingChoices.irmaa, histories: withFilingChoices.irmaa.histories.map(h =>
      ({ ...h, filingStatus: "head_of_household" })) }), "Scoped IRMAA histories");
    rejectAttachment(apply(filed, { ...withFilingChoices.irmaa, rules: withFilingChoices.irmaa.rules.map(rule =>
      ({ ...rule, tables: rule.tables.map(table => ({ ...table, tiers: table.tiers.map(tier => ({ ...tier, id: "same-dollar-tier" })) })) })) }),
    "Scoped IRMAA rules");
    const granted = publishIrmaa(withGrant(r), f.context, f.kernel);
    rejectAttachment(apply(granted, { ...granted.request.irmaa, overrides: granted.request.irmaa.overrides.map(o =>
      ({ ...o, determinationId: "different-same-dollar-override" })) }), "Scoped IRMAA overrides");
  });

  it("refuses a changed signed expense address or an unavailable original after the unpaid recognition attempt", () => {
    const f = positive(1, "1"), i = f.input;
    const wrongRevision = i.confirmed.map(b => ({ ...b, householdExpenseSource: { ...b.householdExpenseSource!,
      original: { ...b.householdExpenseSource!.original, revisionId: "wrong-revision" } } }));
    const forgedKernel = attach(resign({ ...i, confirmed: wrongRevision }, i.irmaaPins!));
    rollback(f, forgedKernel, "HOUSEHOLD_EXPENSE_ORIGINAL_NOT_ADMITTED");
    expect(control.expenseReads).toBeGreaterThan(0);
    control.expenseReads = 0;
    control.expense = v => control.expenseReads === 2 ? undefined : v;
    rollback(f, attach(i), "HOUSEHOLD_EXPENSE_ORIGINAL_NOT_ADMITTED");
    expect(control.expenseReads).toBe(2);
  });

  it("refuses a run cutoff before the attachment source clock without publisher reads", () => {
    const f = positive(), kernel = attach(f.input);
    resetIrmaaReadCounts();
    rollback(f, kernel, { code: "MEDICARE_SOURCE_AFTER_CUTOFF",
      message: "Source-bound Medicare execution requires USD and event/run-known sources" },
    { ...f.context, dataCutoff: instant("2025-12-31T00:00:00.000Z") });
    expectNoOriginalReads();
  });

  it("refuses a due pin at a different cutoff after the attachment source clock passes", () => {
    const f = positive(), kernel = attach(f.input);
    resetIrmaaReadCounts();
    const later = instant("2026-01-02T00:00:00.000Z");
    rollback(f, kernel, { code: "MEDICARE_IRMAA_ORIGINAL_NOT_ADMITTED",
      message: "Due IRMAA original differs from the run data cutoff" }, { ...f.context, asOf: later, dataCutoff: later });
    expectNoOriginalReads();
  });

  it.each(["summary", "detail"] as const)("rejects a paid writer IRS publication race in %s", tier => {
    const f = positive(), kernel = attach(f.input);
    expectIrsPublicationRace(f, kernel, tier, { code: "D2_SETTLEMENT_RECEIPT_INVALID",
      message: "Independent economic ORIGINAL missing, amended, withdrawn or journal changed" });
  });

  it.each(["summary", "detail"] as const)("rejects an unfunded IRS publication race before retaining recognition in %s", tier => {
    const f = positive(1, "1"), kernel = attach(f.input);
    expectIrsPublicationRace(f, kernel, tier, { code: "VERTICAL_SLICE_2_INPUT_INVALID",
      message: "HOUSEHOLD_EXPENSE_ORIGINAL_NOT_ADMITTED" });
  });

  it("rejects publisher changes after binder evaluation while leaving its expense journals and reference intact", () => {
    const f = positive(), kernel = attach(f.input);
    let reads = 0;
    control.legal = (kind, q, docs) => kind === "determinations" && q.part === "part_b" && ++reads >= 3 ? undefined : docs;
    rollback(f, kernel, "HOUSEHOLD_EXPENSE_ORIGINAL_NOT_ADMITTED");
    expect(reads).toBe(3);
  });

  it.each(["rules", "enrollments", "returns", "determinations", "lifeEvents"] as const)(
    "fails closed on unavailable %s, including the empty alternatives branch", kind => {
      const f = nativeIrmaaFixture();
      const r = syntheticIrmaaRequest();
      const i = publishIrmaa(kind === "lifeEvents" ? withGrant(r) : r, f.context, f.kernel);
      let unavailable = 0;
      control.legal = (field, _q, docs) => {
        if (field !== kind) return docs;
        unavailable++;
        return undefined;
      };
      rejectAttachment(i, "candidate or legal");
      expect(unavailable).toBeGreaterThan(0);
      expect(control.expenseReads).toBe(0);
    });

  it("rejects misissued, competing, late or superseding originals and invalid return/grant/life-event terms", () => {
    const f = nativeIrmaaFixture();
    for (const mode of ["issuer", "competing", "late", "superseding", "draft", "lookback", "grant", "life"] as const) {
      delete control.legal;
      const r = syntheticIrmaaRequest();
      const i = publishIrmaa(mode === "grant" || mode === "life" ? withGrant(r) : r, f.context, f.kernel);
      let changed = 0;
      control.legal = (kind, _q, docs) => {
        const target = mode === "draft" || mode === "lookback" ? "returns"
          : mode === "grant" ? "determinations" : mode === "life" ? "lifeEvents" : "rules";
        if (kind !== target || !docs[0]) return docs;
        changed++;
        const [doc] = docs, value = doc!.value as Record<string, unknown>;
        switch (mode) {
          case "issuer": return [{ ...doc!, issuer: "IRS" }];
          case "competing": return [doc!, { ...doc!, claimId: "competing-cms-rule" }];
          case "late": return [{ ...doc!, knownAt: instant("2026-06-05T00:00:00.000Z") }];
          case "superseding": return [doc!, { ...doc!, claimId: "amended-rule", version: "v2",
            knownAt: instant("2025-12-30T00:00:00.000Z"), supersedes: [doc!.claimId] }];
          case "draft": return [{ ...doc!, value: { ...value, status: "draft" } }];
          case "lookback": return [{ ...doc!, value: { ...value, income: { ...value.income as object, taxYear: 2023 } } }];
          case "grant": return [{ ...doc!, value: { ...value, granted: false } }];
          case "life": return [{ ...doc!, value: { ...value, kind: "unsupported-legal-event" } }];
        }
      };
      rejectAttachment(i, "candidate or legal");
      expect(changed, mode).toBeGreaterThan(0);
    }
  });

  it("does no original reads during codec restore, and actual prepared VS2 streams still have to match", () => {
    const f = positive(), kernel = attach(f.input);
    const guard = kernel.executable.participants![0]!, wire = portableHouseholdParticipant(guard);
    const reads = canonicalSerialize(control.inventories);
    expect(restoreHouseholdParticipant(wire).id).toBe(guard.id);
    expect(() => restoreHouseholdParticipant({ ...wire, codec: "d2-medicare-bank/v1", version: "medicare-bank/v1" }))
      .toThrow(/Legacy BANK codec refuses/);
    expect(canonicalSerialize(control.inventories)).toBe(reads);
    const cash = kernel.cash!.input;
    const expenses = cash.expenses.map(({ householdExpenseSource: _source, ...s }) => s);
    const stale = { kernel, overlay: { cashFlowInput: { ...cash, expenses } }, runContext: f.context };
    for (const result of [runHouseholdKernel(stale), runHouseholdKernel({ ...stale, resultTier: "detail" })]) {
      expect(result.diagnostics.map(d => d.code)).toContain("MEDICARE_EXECUTION_BINDING_MISMATCH");
      expect(result.periods).toEqual([]);
      expect(canonicalSerialize(result.state)).toBe(canonicalSerialize(f.state));
    }
    expect(control.expenseReads).toBe(0);
  });

  it.each([
    { fact: "rules", tier: "summary", d: "0" },
    { fact: "enrollments", tier: "detail", d: "28.13" },
  ] as const)("reconciles restored zero totals against the full due $fact in $tier", ({ fact, tier, d }) => {
    const f = nativeIrmaaFixture(2);
    const r = request("2026-06", ["part_b", "part_d"], 0, { b: "0", d: "0" }, { part_b: "0", part_d: d });
    const rule = r.irmaa.rules[0]!, unused = { ...rule.tables[0]!, filingStatus: "head_of_household" };
    const raw = { ...r.irmaa, rules: [{ ...rule, tables: [...rule.tables, unused] }] };
    const i = publishIrmaa({ ...r, irmaa: raw }, f.context, f.kernel), kernel = attach(i);
    const wire = portableHouseholdParticipant(kernel.executable.participants![0]!);
    resetIrmaaReadCounts();
    const restored = restoreHouseholdParticipant(wire);
    const compiled = applyHouseholdExecutionOverlay(kernel, { participants: [restored] });
    expectNoOriginalReads();
    const valid = runHouseholdKernel({ kernel: compiled, runContext: f.context, resultTier: "detail" });
    expect(valid.periods, JSON.stringify(valid.diagnostics)).toHaveLength(2);
    expect(valid.periods[0]!.transactions.map(tx => tx.type)).toEqual(d === "0" ? [] : ["expense_recognition", "expense_settlement"]);
    expect(valid.state.accounts[bank()]!.cash.equals(money(d === "0" ? "10000" : "9971.87"))).toBe(true);
    expect(Object.values(valid.state.d2PostedTransactions ?? {})).toHaveLength(d === "0" ? 0 : 1);
    if (d === "0") {
      expect(control.inventories.rules.reads).toBe(6);
      expect(control.inventories.enrollments.reads).toBe(6);
      expect(control.expenseReads).toBe(0);
    }

    const changed = { ...i.request, irmaa: fact === "rules" ? { ...raw, rules: [{ ...rule, tables: [rule.tables[0]!,
      { ...unused, tiers: unused.tiers.map(t => ({ ...t, id: "changed-unused-tier" })) }] }] }
      : { ...raw, enrollments: raw.enrollments.map(e => e.part === "part_d"
        ? { ...e, source: { ...e.source, sourcePublication: "changed peer enrollment publication" } } : e) } };
    expect(canonicalSerialize(composeMedicareObligations(changed))).toBe(canonicalSerialize(composeMedicareObligations(i.request)));
    const july = attach(publishIrmaa(syntheticIrmaaRequest("2026-07"), f.context, kernel));
    resetIrmaaReadCounts();
    const tampered = restoreHouseholdParticipant({ ...wire, economicInputs: { version: i.version, asOf: i.asOf,
      request: changed, confirmed: i.confirmed, irmaaPins: i.irmaaPins } });
    expect(tampered.id).toBe(restored.id);
    expectNoOriginalReads();
    const scopes: string[] = [];
    control.legal = (kind, q, docs) => {
      if (kind === fact) scopes.push(`${q.period.start}/${q.part}`);
      return docs;
    };
    rollback(f, applyHouseholdExecutionOverlay(july, { participants: july.executable.participants!.map(p =>
      p.id === tampered.id ? tampered : p) }), { code: "MEDICARE_IRMAA_ORIGINAL_NOT_ADMITTED",
      message: `Scoped IRMAA ${fact} differs from the union of independently consumed originals` }, f.context, tier);
    expect(control.expenseReads).toBe(0);
    // Fingerprint preparation and transactional preparation each observe
    // both independent June inventories twice before raw reconciliation fails.
    expect(scopes.sort()).toEqual(["part_b", "part_d"].flatMap(part => Array<string>(4).fill(`2026-06-01/${part}`)));
  });

  it("retains only an independently requalified committed prefix after a later legal original fails", () => {
    const f = positive(2), june = attach(f.input);
    const july = publishIrmaa(syntheticIrmaaRequest("2026-07"), f.context, june);
    const kernel = attach(july), before = canonicalSerialize(f.state);
    let failedJuly = false, rereadJune = false;
    control.legal = (kind, q, docs) => {
      if (kind !== "returns") return docs;
      if (q.period.start === "2026-07-01") { failedJuly = true; return undefined; }
      if (failedJuly) rereadJune = true;
      return docs;
    };
    const result = runHouseholdKernel({ kernel, runContext: f.context });
    expect(result.periods).toHaveLength(1);
    expect(JSON.stringify(result.diagnostics)).toContain("HOUSEHOLD_EXPENSE_ORIGINAL_NOT_ADMITTED");
    expect(failedJuly).toBe(true);
    expect(rereadJune).toBe(true);
    expect(Object.values(result.state.d2PostedTransactions!)).toHaveLength(2);
    expect(result.state.accounts[bank()]!.cash.equals(money("9763.99"))).toBe(true);
    expect(canonicalSerialize(f.state)).toBe(before);
  });
});

describe("strict paid-v2 archive authority", () => {
  it("retains the registered proof floor when the caller mutates its authority and rejects duplicate registration", () => {
    const f = positive(), result = runHouseholdKernel({ kernel: attach(f.input), runContext: f.context });
    const proof = Object.values(result.state.d2PostedTransactions ?? {})[0];
    if (proof?.registration.kind !== "household_domain" || proof.registration.evidence.version !== "household-domain-posting/v2")
      throw new Error("Expected genuine paid v2");
    const publisherId = "test-immutable-medicare-floor";
    let qualifications = 0;
    const authority: { requiresPaidExpenseBinding?: true; qualify: () => undefined } = {
      requiresPaidExpenseBinding: true, qualify: () => { qualifications++; return undefined; },
    };
    registerHouseholdEconomicOriginalAuthority("medicare", publisherId, authority);
    delete authority.requiresPaidExpenseBinding;
    expect(() => registerHouseholdEconomicOriginalAuthority("medicare", publisherId, authority))
      .toThrow("HOUSEHOLD_ECONOMIC_AUTHORITY_DUPLICATE");
    const r = proof.registration, v2 = proof.registration.evidence;
    const { paidExpenseBinding, ...evidence } = v2;
    const originals = evidence.originals.map(w => ({ ...w, original: { ...w.original, publisherId } }));
    const archived: D2PostedTransactionProof = { ...proof, registration: { ...r,
      evidence: { ...evidence, originals, version: "household-domain-posting/v1" } } };
    const regenerated: D2PostedTransactionProof = { ...proof, registration: { ...r,
      evidence: { ...v2, originals, paidExpenseBinding } } };
    expect(() => legacyPaidExpenseReplayCommitments(archived, regenerated)).toThrow(/requires paid expense proof v2/);
    expect(qualifications).toBe(0);
  });

  it.each([1, 13])("refuses the exact legacy projection in direct state, comparison and portable restore (%s months)", months => {
    const f = positive(months);
    const forecast = runHouseholdKernel({ kernel: attach(f.input), runContext: f.context });
    expect(forecast.periods, JSON.stringify(forecast.diagnostics)).toHaveLength(months);
    const state = forecast.state, proof = Object.values(state.d2PostedTransactions!)[0]!;
    if (proof.registration.kind !== "household_domain" || proof.registration.evidence.version !== "household-domain-posting/v2")
      throw new Error("Expected genuine paid v2");
    const { paidExpenseBinding, ...evidence } = proof.registration.evidence;
    const registration = { ...proof.registration, evidence: { ...evidence, version: "household-domain-posting/v1" as const } };
    const projection = { ...proof, registration };
    const body = (r: typeof proof.registration) => canonicalSerialize({ transactionId: proof.transaction.id, writer: proof.writer, registration: r });
    const oldKey = idempotencyKey("d2-shared:posted-proof", body(registration));
    const newKey = idempotencyKey("d2-shared:posted-proof", `sha256:${sha256(body(proof.registration))}`);
    expect(state.identities.externalIdempotencyKeys).toContain(newKey);
    expect(() => createAuthoritativeState(state)).not.toThrow();
    const originalState = canonicalSerialize(state);
    const expectFloor = /requires paid expense proof v2/;
    expect(() => createAuthoritativeState({ ...state,
      d2PostedTransactions: { ...state.d2PostedTransactions, [proof.transaction.id]: projection },
      identities: { ...state.identities, externalIdempotencyKeys: state.identities.externalIdempotencyKeys
        .map(k => k === newKey ? oldKey : k) } })).toThrow(expectFloor);
    expect(() => legacyPaidExpenseReplayCommitments(projection, proof)).toThrow(expectFloor);
    const artifact = createPortableHouseholdReplayArtifact(forecast);
    let bindings = 0, keys = 0;
    const encoded = JSON.stringify(JSON.parse(artifact.encoded, (_key, value) => {
      if (value === newKey) { keys++; return oldKey; }
      if (value?.kind !== "record" || !Array.isArray(value.value) ||
          !value.value.some(([key, content]: [string, unknown]) => key === "paidExpenseBinding" && content === paidExpenseBinding)) return value;
      bindings++;
      return { ...value, value: value.value.filter(([key]: [string, unknown]) => key !== "paidExpenseBinding")
        .map(([key, content]: [string, unknown]) => [key, key === "version" ? "household-domain-posting/v1" : content]) };
    }));
    expect([bindings, keys]).toEqual([1, 1]);
    const tampered = { ...artifact, encoded, integrity: createInputFingerprint({ runContext: f.context, openingState: encoded }) };
    let cause: unknown;
    try { restorePortableHouseholdReplayArtifact(tampered); } catch (error) { cause = (error as Error).cause; }
    expect(String(cause)).toMatch(expectFloor);
    const cold = restorePortableHouseholdReplayArtifact(artifact);
    expect(restorePortableHouseholdReplayArtifact(artifact)).toBe(cold);
    const selected = forecast.periods.at(-1)!.period;
    expect(canonicalSerialize(replayHouseholdForecastWindow(cold, selected).state)).toBe(originalState);
    expect(canonicalSerialize(state)).toBe(originalState);
  });

  it("observes a newly known amendment at the real current cutoff without changing the pinned historical query", () => {
    const f = positive(2), forecast = runHouseholdKernel({ kernel: attach(f.input), runContext: f.context });
    expect(forecast.periods, JSON.stringify(forecast.diagnostics)).toHaveLength(2);
    const artifact = createPortableHouseholdReplayArtifact(forecast), cold = restorePortableHouseholdReplayArtifact(artifact);
    const later = instant("2026-02-01T00:00:00.000Z");
    const seen = new Set<string>();
    control.legal = (kind, q, docs) => {
      if (kind !== "returns") return docs;
      seen.add(q.knownAt);
      return q.knownAt === baseCutoff ? docs : docs.map(d => ({ ...d, claimId: "amended-return", knownAt: later,
        supersedes: [d.claimId] }));
    };
    const committed = canonicalSerialize(forecast.state);
    expect(() => observeAuthoritativeSourceHistory(forecast.state, { asOf: later, dataCutoff: later })).toThrow(/Independent economic ORIGINAL/);
    expect(seen).toEqual(new Set([baseCutoff, later]));
    const reads = control.expenseReads;
    // A historical replay observes the archived cutoff, then rejects when
    // the original at that same cutoff is withdrawn before window release.
    control.legal = (kind, _q, docs) => kind === "determinations" ? undefined : docs;
    expect(() => replayHouseholdForecastWindow(cold, forecast.periods[1]!.period)).toThrow();
    expect(() => restorePortableHouseholdReplayArtifact(artifact)).toThrow();
    expect(control.expenseReads).toBeGreaterThan(reads);
    expect(canonicalSerialize(forecast.state)).toBe(committed);
  });

  it("rejects an empty-to-grant change and reobserves a committed prefix at an external callback boundary", () => {
    const f = positive(2), kernel = attach(f.input);
    const result = runHouseholdKernel({ kernel, runContext: f.context });
    expect(result.periods).toHaveLength(2);
    const later = instant("2026-02-01T00:00:00.000Z");
    let currentReads = 0;
    control.legal = (kind, q, docs) => {
      if (kind !== "determinations" || q.knownAt !== later) return docs;
      currentReads++;
      return [{ issuer: "SSA", sourceId: "new-override", claimId: "new-grant", version: "1", publication: "late grant",
        supersedes: [], publishedAt: later, knownAt: later, value: { granted: true } }];
    };
    expect(() => observeAuthoritativeSourceHistory(result.state, { asOf: later, dataCutoff: later })).toThrow(/Independent economic ORIGINAL/);
    expect(currentReads).toBeGreaterThan(0);
    let callback = false, rejectedRead = false;
    control.legal = (kind, _q, docs) => {
      if (callback && kind === "determinations") { rejectedRead = true; return undefined; }
      return docs;
    };
    const external: HouseholdKernelParticipant = { id: "external-irmaa-witness", version: "test/v1", economicInputs: {},
      prepare: (_context, period) => {
        if (period.start === result.periods[1]!.period.start) callback = true;
        return { id: "external-irmaa-witness", operations: [] };
      } };
    expect(() => runHouseholdKernel({ kernel, runContext: f.context, participants: [external] })).toThrow(/Independent economic ORIGINAL/);
    expect(callback).toBe(true);
    expect(rejectedRead).toBe(true);
    expect(f.state.accounts[bank()]!.cash.equals(money("10000"))).toBe(true);
  });

  it("cold restores a skipped due month from independently reconstructed originals in a fresh process", () => {
    const f = positive(2), forecast = runHouseholdKernel({ kernel: attach(f.input), runContext: f.context });
    expect(forecast.periods, JSON.stringify(forecast.diagnostics)).toHaveLength(2);
    const artifact = createPortableHouseholdReplayArtifact(forecast), selected = forecast.periods[1]!.period;
    const directory = mkdtempSync(join(tmpdir(), "pfm-irmaa-originals-")), path = join(directory, "replay.json");
    try {
      for (const mode of ["registered", "no-legal", "no-expense"]) {
        writeFileSync(path, JSON.stringify({ artifact, selected, mode }));
        const child = spawnSync(process.execPath, [fileURLToPath(new URL("../../../../node_modules/vite-node/vite-node.mjs", import.meta.url)),
          fileURLToPath(new URL("./irmaaPortableWorker.ts", import.meta.url))], { encoding: "utf8", timeout: 10_000,
          env: { ...process.env, PFM_IRMAA_REPLAY_FIXTURE: path } });
        expect(child.status, child.stderr).toBe(0);
        expect(JSON.parse(child.stdout)).toEqual(mode === "registered" ? { cash: money("9763.99").toJSON(), expenseRead: true }
          : { rejected: true, expenseRead: mode === "no-legal" });
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 35_000);

  it("admits a mixed archive containing an ordinary v1 expense and independently sourced strict v2 expenses", () => {
    const f = legacyNative({ retirement: false, cash: "1000", months: 2 });
    const config = publishIrmaa(legacyNativeRequest("2026-07"), f.context, f.kernel);
    const result = runHouseholdKernel({ kernel: attach(config), runContext: f.context });
    expect(result.periods, JSON.stringify(result.diagnostics)).toHaveLength(2);
    const state = result.state;
    const proof = Object.values(state.d2PostedTransactions!).find(p => p.transaction.date.startsWith("2026-06"))!;
    if (proof.registration.kind !== "household_domain" || proof.registration.evidence.version !== "household-domain-posting/v2")
      throw new Error("Expected a genuine ordinary-source paid expense");
    const { paidExpenseBinding, ...evidence } = proof.registration.evidence;
    const registration = { ...proof.registration, evidence: { ...evidence, version: "household-domain-posting/v1" as const } };
    const projection = { ...proof, registration };
    const commitments = legacyPaidExpenseReplayCommitments(projection, proof)!;
    expect(commitments.archived).not.toBe(commitments.regenerated);
    const artifact = createPortableHouseholdReplayArtifact(result);
    const encoded = JSON.stringify(JSON.parse(artifact.encoded, (_key, value) => {
      if (value === commitments.regenerated) return commitments.archived;
      if (value?.kind !== "record" || !Array.isArray(value.value) ||
          !value.value.some(([key, content]: [string, unknown]) => key === "paidExpenseBinding" && content === paidExpenseBinding)) return value;
      return { ...value, value: value.value.filter(([key]: [string, unknown]) => key !== "paidExpenseBinding")
        .map(([key, content]: [string, unknown]) => [key, key === "version" ? "household-domain-posting/v1" : content]) };
    }));
    const restored = restorePortableHouseholdReplayArtifact({ ...artifact, encoded,
      integrity: createInputFingerprint({ runContext: f.context, openingState: encoded }) });
    expect(replayHouseholdForecastWindow(restored, result.periods[1]!.period).state.accounts[legacyIds.bank]!.cash.equals(money("600")))
      .toBe(true);
  });
});

it("bounds paid proofs, legal pins and each legal inventory on 1/12/24 actual two-Part months", () => {
  const measures: number[][] = [];
  for (const months of [1, 12, 24]) {
    resetIrmaaPublishers();
    const f = nativeIrmaaFixture(months, "10000", 1, "2026-01");
    let kernel = f.kernel;
    let pinBytes = 0;
    for (let n = 0; n < months; n++) {
      const month = new Date(Date.UTC(2026, n, 1)).toISOString().slice(0, 7);
      const r = syntheticIrmaaRequest(month);
      const i = publishIrmaa(n % 2 === 0 ? r : withGrant(r), f.context, kernel);
      pinBytes += Buffer.byteLength(canonicalSerialize(i.irmaaPins));
      kernel = attach(i);
    }
    const forecast = runHouseholdKernel({ kernel, runContext: f.context });
    expect(forecast.periods, JSON.stringify(forecast.diagnostics)).toHaveLength(months);
    expect(Object.values(forecast.state.d2PostedTransactions!)).toHaveLength(months * 2);
    expect(forecast.state.accounts[bank()]!.cash.equals(money({ 1: "9763.99", 12: "7167.88", 24: "4335.76" }[months as 1 | 12 | 24]))).toBe(true);
    const proof = canonicalSerialize(forecast.state.d2PostedTransactions);
    expect(proof).not.toMatch(/legalEvidence|permittedLifeEvents|filedAt|candidateDigest|inventoryDigests/);
    expect(control.expenseReads).toBeGreaterThanOrEqual(months * 2);
    expect(control.expenseReads).toBeLessThanOrEqual(months * 32);
    for (const kind of ["rules", "enrollments", "returns", "determinations"] as const) {
      expect(control.inventories[kind].reads).toBeGreaterThan(months * 2);
      expect(control.inventories[kind].reads).toBeLessThanOrEqual(months * 220);
    }
    if (months > 1) expect(control.inventories.lifeEvents.reads).toBeGreaterThan(months * 2);
    measures.push([pinBytes, Buffer.byteLength(proof), control.expenseReads,
      ...Object.values(control.inventories).flatMap(c => [c.reads, c.bytes])]);
  }
  for (const [i, aggregate] of measures[2]!.entries())
    expect(aggregate).toBeLessThanOrEqual(measures[1]![i]! * 2.1);
}, 20_000);
