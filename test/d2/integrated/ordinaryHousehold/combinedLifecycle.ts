import { addPersonalObject, type PersonalDraft } from "../../../../src/application/personalMvp.js";
import { domainId } from "../../../../src/identity/index.js";
import type { RunContext } from "../../../../src/simulation/run.js";
import { uuid } from "../medicareBank/scenario.js";
import { family, start } from "../jointHousehold/s8FiveBExisting/household.js";
import { publishOrdinaryWithdrawal } from "../retirementCash/fundedScenario.js";
import { fixture } from "../retirementCash/scenario.js";
import { backdoorModel } from "../retirementLifecycle/conversionFixture.js";
import { cashBooks, educationCashAfterRothModel, rothBooks } from "../retirementLifecycle/educationFixture.js";
import { accountId as tsp, books, publishedEmployer } from "../retirementLifecycle/workplaceFixture.js";

export const distributionIra = domainId("account", uuid(9192));
export const distributionBank = domainId("account", uuid(9193));

export function publishCombinedLifecycle(model: PersonalDraft, context: RunContext) {
  const { runId, scenarioId, simulationStart, simulationEnd, asOf, dataCutoff } = context;
  const workplace = publishedEmployer("federal_tsp", true, 1, false, {
    householdId: family.household, personId: family.worker,
  });
  books.set(runId, workplace.source.providers);

  // Distinct owners and custody. The worker's regular contribution and
  // conversion share a traditional IRA. The retiree's 529 trustee transfer
  // uses a separate Roth IRA and does not use the worker's annual headroom.
  const ira = backdoorModel(2, undefined, {
    context: { runId, scenarioId, simulationStart, simulationEnd, asOf, dataCutoff },
    householdId: family.household, personId: family.worker, bankId: uuid(9194),
  });
  const education = educationCashAfterRothModel(2, {
    householdId: family.household, ownerId: family.worker, beneficiaryId: family.retiree,
  });
  cashBooks.set(runId, education.cash.document.ports);
  rothBooks.set(runId, education.transfer.document.ports);

  const february = fixture(1, undefined, "2026-02");
  const retirement = publishOrdinaryWithdrawal({ ...february, context }, "cedar-ordinary-distribution", {
    identities: { household: family.household, person: family.retiree, ira: distributionIra, bank: distributionBank },
  });

  let authored = addPersonalObject(model, "Account", tsp, {
    name: "Cedar TSP", owner_id: family.worker, account_type: "other", tax_treatment: "tax_deferred",
    opening_date: start, opening_balance: "150.27",
  });
  authored = addPersonalObject(authored, "Account", distributionIra, {
    name: "Lee traditional IRA", owner_id: family.retiree, account_type: "traditional_ira", tax_treatment: "tax_deferred",
    opening_date: start, opening_balance: "1000.00",
  });
  authored = addPersonalObject(authored, "Account", distributionBank, {
    name: "Retirement distribution checking", owner_id: family.household, account_type: "checking",
    opening_date: start, opening_balance: "200.00",
  });
  return {
    model: { ...authored, objects: { ...authored.objects,
      Account: [...authored.objects.Account!, ...ira.model.objects.Account!, ...education.model.objects.Account!],
      Investment: [...authored.objects.Investment!, ...education.model.objects.Investment!],
    } },
    sources: {
      workplaceCashSource: { ...workplace.selection, scenarioId }, retirementCashSource: retirement.selection,
      iraContributionSource: ira.contribution, iraConversionSource: ira.selection,
      educationCashSource: { ...education.cash.selection, scenarioId },
      educationRothSource: { ...education.transfer.selection, scenarioId },
    },
    ira,
  };
}
