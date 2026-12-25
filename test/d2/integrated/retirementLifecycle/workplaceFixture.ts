import { createHouseholdForecastRequest } from "../../../../src/application/householdProjection.js";
import { createSyntheticPersonalDraft } from "../../../../src/application/personalMvp.js";
import { workplaceAccountTypes } from "../../../../src/application/compiler/retirementSources.js";
import { domainId } from "../../../../src/identity/index.js";
import type { JsonValue, PortableModelEnvelope } from "../../../../src/model/modelVersion.js";
import { registerWorkplaceCashOriginals } from "../../../../src/simulation/d2/integration/retirementLifecycle/workplaceCash.js";
import type { WorkplaceCashSelection } from "../../../../src/simulation/d2/integration/retirementLifecycle/workplaceSelection.js";
import { capacityKey } from "../../../../src/simulation/d2/retirement/plans/index.js";
import type { HistoricalCapacity, HistoricalOperation, OriginalProvider } from "../../../../src/simulation/d2/retirement/plans/originalBinding/types.js";
import { createAuthoritativeState } from "../../../../src/state/index.js";
import { civilDate } from "../../../../src/time/index.js";
import { money } from "../../../../src/values/index.js";
import { scenario, type Route } from "../../retirement/plans/originalBinding/fixtures.js";
import { fixture, ids, uuid } from "../retirementCash/scenario.js";

export const books = new Map<string, readonly OriginalProvider[]>();
registerWorkplaceCashOriginals(run => books.get(run.runId) ?? []);
export const accountId = domainId("account", uuid(301));

export function publishedEmployer(family: Route["family"], signed = true, months = 1, operationPublication = false) {
  const source = scenario([{ family, payer: "employer", person: ids.person }]);
  source.edit("plan", o => ({ ...o, householdId: ids.household, payload: { members: o.payload.members.map(m => ({ ...m, destinationAccountId: accountId })) } }));
  source.edit("funding", o => ({ ...o, householdId: ids.household, payload: { authorizations: o.payload.authorizations.map(a => ({
    ...a, destinationAccountId: accountId, ...(signed ? { employerCashSettlement: { deposited: money("1.01"),
      destinationCashBefore: money("150.27"), settledAt: a.effectiveAt } } : {}),
  })) } }));
  source.edit("legal", o => ({ ...o, householdId: ids.household, payload: { ...o.payload,
    permissions: o.payload.permissions.map(p => ({ ...p, destinationAccountId: accountId })) } }));
  source.edit("history", o => ({ ...o, householdId: ids.household }));
  const state = createAuthoritativeState({ accounts: {
    [accountId]: { id: accountId, ownerId: ids.person, kind: "retirement", cash: money("150.27") },
    [ids.bank]: { id: ids.bank, ownerId: ids.person, kind: "checking", cash: money("19.82") },
  } });
  const f = fixture(months, state, "2026-02"), funding = source.originals.find(o => o.role === "funding")!;
  const event = funding.payload.authorizations[0]!;
  const selection: WorkplaceCashSelection = { scenarioId: f.context.scenarioId, householdId: ids.household, personId: ids.person,
    destinationAccountId: accountId, family, effectiveAt: event.effectiveAt, operationId: event.operationId, pins: source.request().pins,
    ...(operationPublication ? { publicationScope: "operation" } : {}),
  };
  return { source, f, selection };
}

export function addSecondEmployerDeposit(firstDeposit: ReturnType<typeof publishedEmployer>, nextAt = civilDate("2026-02-20")) {
  const { source, selection } = firstDeposit;
  const firstFunding = source.originals.find(row => row.role === "funding")!;
  const first = firstFunding.payload.authorizations[0]!;
  const later = publishedEmployer(selection.family).source;
  const next = { ...first, operationId: "second-operation", claimId: "second-claim", sourceReferenceId: "second-funding-item",
    authorizationId: "second-authorization", effectiveAt: nextAt, amount: money("2.03"),
    employerCashSettlement: { settledAt: nextAt, deposited: money("2.03"), destinationCashBefore: money("151.28") },
  };
  later.edit("funding", original => ({ ...original, originalId: "second-funding-original", publishedAt: nextAt, knownAt: nextAt,
    payload: { authorizations: [next] },
  }));
  const emptyHistory = later.originals.find(row => row.role === "history")!.payload;
  const prior: HistoricalOperation = { operationId: first.operationId, claimId: first.claimId, sourceReferenceId: first.sourceReferenceId,
    fundingPublisherId: firstFunding.publisherId, personId: ids.person, sponsorId: first.sponsorId, family: selection.family,
    effectiveAt: first.effectiveAt, amount: money("1.01"), capacityKeys: emptyHistory.capacities.map(scope => capacityKey(ids.person, 2026, scope)),
  };
  const publishHistory = (row: HistoricalOperation | undefined) => later.edit("history", original => ({ ...original,
    originalId: "second-history-original", publishedAt: nextAt, knownAt: nextAt,
    payload: row === undefined ? emptyHistory : { ...emptyHistory, operations: [row],
      capacities: emptyHistory.capacities.map((scope): HistoricalCapacity => ({ ...scope, evidence: "itemized_consumption",
        used: row.amount, operationIds: [row.operationId],
      })),
    },
  }));
  publishHistory(prior);
  // Both funding and history originals remain retrievable from the same issuer.
  for (const role of ["funding", "history"] as const) source.sourceChanges.set(role, book => book.query.operationId === next.operationId ? { ...book,
    originals: later.originals.filter(row => row.role === role),
  } : book);
  const selectNext = (): WorkplaceCashSelection => ({ ...selection, operationId: next.operationId, effectiveAt: nextAt,
    publicationScope: "operation", pins: later.request().pins });
  return { firstFunding, nextAt, prior, publishHistory, selectNext };
}

/** The request only contains selections. The test host independently creates the books. */
export function workplaceModel(months: number, includeSecondDeposit = false) {
  const published = publishedEmployer("federal_tsp", true, months, includeSecondDeposit), { f, selection } = published;
  const draft = createSyntheticPersonalDraft();
  const row = (collection: string) => (draft.objects[collection] as readonly Readonly<Record<string, JsonValue>>[])[0]!;
  const model: PortableModelEnvelope = { ...draft, objects: { ...draft.objects,
    Household: [{ ...row("Household"), household_id: ids.household, members: [ids.person] }],
    Person: [{ ...row("Person"), person_id: ids.person, household_id: ids.household }],
    Account: [
      { ...row("Account"), account_id: ids.bank, owner_id: ids.person, opening_date: "2026-02-01", opening_balance: "19.82" },
      { ...row("Account"), account_id: accountId, owner_id: ids.person, opening_date: "2026-02-01", opening_balance: "150.27",
        account_type: workplaceAccountTypes[selection.family], tax_treatment: "tax_deferred" },
    ],
    Scenario: [{ ...row("Scenario"), scenario_id: f.context.scenarioId, assumption_ids: [], event_ids: [] }],
    Income: [], Expense: [], Asset: [], Investment: [], Liability: [], Insurance: [], Assumption: [], PrimitiveInstance: [],
  } };
  const second = includeSecondDeposit ? addSecondEmployerDeposit(published) : undefined;
  const request = createHouseholdForecastRequest({ baseCurrency: "USD", asOf: "2026-02-28", dataCutoff: "2026-02-28",
    simulationStart: "2026-02-01", simulationEnd: f.context.simulationEnd.slice(0, 10), selectedRootScenarioId: f.context.scenarioId,
    sameInstantCashFlowOrder: "income_before_expense", cashFlowExecutionAccountId: ids.bank,
    investmentExecutionOwnerId: ids.person, investmentTransferInstructions: [], investmentPurchaseInstructions: [],
    liabilityExecutionOwnerId: ids.person, liabilityExecutionProfiles: [], retirementBindings: [],
    workplaceCashSource: second === undefined ? selection : [selection, second.selectNext()],
  }, f.context.runId);
  return { ...published, model, request };
}
