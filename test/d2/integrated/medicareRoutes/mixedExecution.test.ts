import { afterEach, describe, expect, it } from "vitest";
import { claimId } from "../../../../src/semantics/identity.js";
import {
  assertMedicareRouteHistoryFrontier, createAuthoritativeState, createIndexedExecutionState,
  medicareRouteDueCommitmentKey, medicareRouteInventoryKey, medicareRouteMonthCommitmentKey,
  stageMixedMedicareNonmonetaryDue,
} from "../../../../src/state/index.js";
import { prepareMedicareRouteMonthDescriptor } from "../../../../src/simulation/d2/integration/medicareRoutes/index.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { instant } from "../../../../src/time/index.js";
import { money } from "../../../../src/values/index.js";
import { bank, household, person } from "../medicareBank/scenario.js";
import { nativeMonthBook } from "./nativeMonthScenario.js";

const book = nativeMonthBook();
const month = book.author("2026-06", [
  { award: false, elected: ["part_a"], base: { part_a: "0" } },
  { award: false, elected: [] },
]);
book.install();

const opening = () => createAuthoritativeState({ accounts: {
  [bank()]: { id: bank(), kind: "checking", ownerId: household, cash: money("10.17") },
} });
const at = (day: string) => instant(`${day}T00:00:00.000Z`);
const { input } = month;
const { asOf, dataCutoff, period } = input.reference.query;
const coordinates = { runId: input.runId, scenarioId: input.scenarioId, asOf, dataCutoff };
const inventoryKeys = [person(0), person(1)].map(member => medicareRouteInventoryKey(household, member, period.start));
const zeroKey = claimId(JSON.stringify(["medicare", household, person(0), "part_a", period.start]));

afterEach(() => {
  delete month.publishers.controls.route;
  month.reset();
});

describe("mixed Medicare nonmonetary staging", () => {
  it("commits the source-selected zero and both inventories without economic writes", () => {
    const { descriptor } = prepareMedicareRouteMonthDescriptor(input);
    const before = opening();
    const initial = canonicalSerialize(before);
    const first = stageMixedMedicareNonmonetaryDue(before, descriptor, {
      ...coordinates, key: inventoryKeys[0]!, eventAt: at(month.document.request.inventories[0]!.eventAt),
    });
    const second = stageMixedMedicareNonmonetaryDue(first, descriptor, {
      ...coordinates, key: inventoryKeys[1]!, eventAt: at(month.document.request.inventories[1]!.eventAt),
    });
    const after = stageMixedMedicareNonmonetaryDue(second, descriptor, {
      ...coordinates, key: zeroKey, eventAt: at("2026-06-03"),
    });
    const rows = after.medicareRouteDueCoverage!;
    expect(Object.keys(rows).sort()).toStrictEqual([...inventoryKeys, zeroKey].sort());
    expect(rows[zeroKey]).toMatchObject({ kind: "zero", claimId: zeroKey, eventAt: at("2026-06-03") });
    expect(rows[inventoryKeys[0]!]).toMatchObject({ kind: "inventory", personId: person(0) });
    expect(rows[inventoryKeys[1]!]).toMatchObject({ kind: "inventory", personId: person(1) });
    const noElection = rows[inventoryKeys[1]!]!;
    expect(noElection.kind === "inventory" && noElection.excluded.map(row => row.part).sort()).toStrictEqual([
      "advantage", "medigap", "part_a", "part_b", "part_d", "supplement",
    ]);
    expect(after.medicareRouteMonths![descriptor.monthKey]).toBe(first.medicareRouteMonths![descriptor.monthKey]);
    expect(rows[inventoryKeys[0]!]).toBe(first.medicareRouteDueCoverage![inventoryKeys[0]!]);
    expect(after.accounts[bank()]!.cash.equals(money("10.17"))).toBe(true);
    expect(Object.keys(after.liabilities)).toStrictEqual([]);
    expect(Object.keys(after.obligations)).toStrictEqual([]);
    expect(after.ssaMedicarePayments).toBeUndefined();
    expect(after.d2PostedTransactions).toBeUndefined();
    const { externalIdempotencyKeys, ...economicIdentities } = after.identities;
    expect(Object.values(economicIdentities).map(ids => [...ids])).toStrictEqual([[], [], [], []]);
    expect([...externalIdempotencyKeys].sort()).toStrictEqual([
      medicareRouteMonthCommitmentKey(descriptor.monthKey, descriptor),
      ...Object.entries(rows).map(([key, row]) => medicareRouteDueCommitmentKey(key, row)),
    ].sort());
    const frontier = { ...coordinates, simulationStart: at(period.start), committedThrough: at(period.endExclusive) };
    expect(() => assertMedicareRouteHistoryFrontier(second, before, [descriptor], frontier)).toThrow(/due coverage/);
    assertMedicareRouteHistoryFrontier(after, before, [descriptor], frontier);
    expect(() => createIndexedExecutionState(after)).toThrow(/future execution mode/);
    expect(canonicalSerialize(before)).toBe(initial);
  });

  it("refuses rescheduled, duplicate and withdrawn source events atomically", () => {
    const { descriptor } = prepareMedicareRouteMonthDescriptor(input);
    const before = opening();
    const event = { ...coordinates, key: inventoryKeys[0]!, eventAt: at(month.document.request.inventories[0]!.eventAt) };
    expect(() => stageMixedMedicareNonmonetaryDue(before, descriptor, { ...event, eventAt: at("2026-06-30") })).toThrow();
    const after = stageMixedMedicareNonmonetaryDue(before, descriptor, event);
    const snapshot = canonicalSerialize(after);
    expect(() => stageMixedMedicareNonmonetaryDue(after, descriptor, event)).toThrow(/already has due coverage/);
    month.publishers.controls.route = () => undefined;
    expect(() => stageMixedMedicareNonmonetaryDue(after, descriptor, { ...coordinates, key: zeroKey, eventAt: at("2026-06-03") })).toThrow();
    expect(canonicalSerialize(after)).toBe(snapshot);
    expect(before.medicareRouteDueCoverage).toBeUndefined();
  });
});
