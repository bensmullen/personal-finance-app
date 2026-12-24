import { describe, expect, it } from "vitest";
import { domainId } from "../../../../src/identity/index.js";
import { applyIraConversionAtomically, createAuthoritativeState } from "../../../../src/state/index.js";
import { civilDate, instant } from "../../../../src/time/index.js";
import { USD, money } from "../../../../src/values/index.js";
import { createRunContext } from "../../../../src/simulation/run.js";
import { createPrimitiveRuntimeStateStore } from "../../../../src/simulation/period.js";
import { iraConversionDigest } from "../../../../src/simulation/d2/integration/retirementLifecycle/iraConversion.js";
import type { ConversionRole } from "../../../../src/simulation/d2/integration/retirementLifecycle/iraConversionSelection.js";
import { createIraCloseoutParticipant, iraCloseoutDigest, registerIraCloseoutOriginals, type IraCloseoutOriginal } from "../../../../src/simulation/d2/integration/retirementLifecycle/iraCloseout.js";
import { fixture as filings, provider } from "../../retirement/conversions/yearChain/fixtures.js";
import { conversionBooks, conversionModel } from "./conversionFixture.js";

function replaceFields<T>(value: T, replacements: Readonly<Record<string, string>>): T {
  if (typeof value === "string") return (replacements[value] ?? value) as T;
  if (Array.isArray(value)) return value.map(item => replaceFields(item, replacements)) as T;
  if (value && Object.getPrototypeOf(value) === Object.prototype)
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replaceFields(item, replacements)])) as T;
  return value;
}

let source: IraCloseoutOriginal | undefined;
const base = conversionModel(12, false);
const filingHistory = replaceFields(filings().facts, { person: base.selection.personId, "US:synthetic": "US" });
registerIraCloseoutOriginals({ read: () => source, returns: provider(filingHistory) });

describe("Observed annual IRA basis at the canonical year end", () => {
  it("reconciles a literal $100 conversion to $80 taxable and $180 carryforward, with closed SEP at zero", () => {
    const { selection, book } = base;
    const run = { ...base.run, asOf: instant("2040-06-01T00:00:00.000Z"), dataCutoff: instant("2040-06-01T00:00:00.000Z") };
    const context = createRunContext({ ...run, baseCurrency: USD });
    const effectiveAt = civilDate("2026-06-01"), operationId = "convert:2026";
    const makeOriginal = <K extends ConversionRole>(role: K) => ({ ...book[role], scope: { ...book[role].scope, ...run, effectiveAt, operationId } });
    const originals = { custody: { ...makeOriginal("custody"), payload: { ...book.custody.payload, sourceCashBefore: money("1000"), destinationCashBefore: money("0") } },
      instruction: { ...makeOriginal("instruction"), payload: { ...book.instruction.payload, gross: money("100") } },
      permission: makeOriginal("permission"), history: makeOriginal("history") };
    conversionBooks.set(run.runId, originals);
    const conversion = { ...selection, effectiveAt, operationId, originals: {
      custody: { ...selection.originals.custody, digest: iraConversionDigest(originals.custody) },
      instruction: { ...selection.originals.instruction, digest: iraConversionDigest(originals.instruction) },
      permission: { ...selection.originals.permission, digest: iraConversionDigest(originals.permission) },
      history: { ...selection.originals.history, digest: iraConversionDigest(originals.history) },
    } };
    const ownerId = domainId("person", selection.personId), from = domainId("account", selection.sourceAccountId);
    const to = domainId("account", selection.destinationAccountId);
    const state = createAuthoritativeState({ accounts: {
      [from]: { id: from, ownerId, kind: "retirement", cash: money("1000") },
      [to]: { id: to, ownerId, kind: "retirement", cash: money("0") },
    } });
    try {
      applyIraConversionAtomically(state, conversion, context);
      const year = replaceFields(filings().input.years[0]!, { person: selection.personId, traditional: from, roth: to, "tx:2026": operationId, "US:synthetic": "US" });
      source = { publisherId: "synthetic-verified-custody-closeout", sourceId: "2026-ira-closeout", revisionId: "v1",
        householdId: selection.householdId, run, publishedAt: instant("2027-04-01T00:00:00.000Z"), knownAt: instant("2027-04-01T00:00:00.000Z"), status: "active", year };
      const participant = createIraCloseoutParticipant({ scenarioId: selection.scenarioId, householdId: selection.householdId, personId: selection.personId,
        taxYear: 2026, publisherId: source.publisherId, sourceId: source.sourceId, revisionId: source.revisionId, digest: iraCloseoutDigest(source) });
      const opening = { state, primitiveState: createPrimitiveRuntimeStateStore() };
      const operation = participant.prepare(context, { start: instant("2026-12-01T00:00:00.000Z"), end: run.simulationEnd }, opening).operations[0]!;
      const actual = operation.execute(opening, new Map());
      const [tax] = actual.facts.taxEconomics!;
      expect(tax?.income.traditionalDistributions).toEqual(money("100"));
      expect(tax?.income.traditionalDistributionBasisRecovered).toEqual(money("20"));
      expect(tax?.iraCloseout?.remainingBasis).toEqual(money("180"));
      expect(tax?.income.traditionalDistributions.minus(tax.income.traditionalDistributionBasisRecovered)).toEqual(money("80"));
      const stale = createAuthoritativeState(state);
      stale.accounts[from]!.cash = money("899.99");
      expect(() => operation.execute({ ...opening, state: stale }, new Map())).toThrow(/year-end value/);
      source = { ...source, status: "withdrawn" };
      expect(() => operation.execute(opening, new Map())).toThrow(/authenticated closeout book/);
    } finally { source = undefined; conversionBooks.delete(run.runId); }
  });
});
