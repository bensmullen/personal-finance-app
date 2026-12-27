import { expect, it } from "vitest";
import { compileInvestments } from "../../../../src/application/compiler/investments.js";
import { addPersonalObject } from "../../../../src/application/personalMvp.js";
import { draft, family, start } from "../jointHousehold/s8FiveBExisting/household.js";
import { uuid } from "../medicareBank/scenario.js";

const ira = uuid(9201), workerBank = uuid(9202);
const model = addPersonalObject(addPersonalObject(draft(), "Account", ira, {
  name: "Retiree cash IRA", account_type: "traditional_ira", owner_id: family.retiree,
  opening_date: start, opening_balance: "100.00", tax_treatment: "tax_deferred",
}), "Account", workerBank, {
  name: "Worker checking", account_type: "checking", owner_id: family.worker,
  opening_date: start, opening_balance: "20.00",
});
const request = { baseCurrency: "USD", asOf: start, simulationStart: start, simulationEnd: "2026-02-01",
  executionOwnerId: family.worker, scenarioId: family.scenario, purchaseInstructions: [], transferInstructions: [] };

it("keeps the named member cash opening separate from investment transfer authority", () => {
  const useAnotherMembersCash = { ...request, transferInstructions: [{
    id: uuid(9203), sourceAccountId: ira, destinationAccountId: workerBank, amount: "0.01",
    schedule: { kind: "explicit_dates" as const, dates: ["2026-01-15"] }, order: 1,
  }] };
  const result = compileInvestments(model, useAnotherMembersCash, { sourceAccountId: ira, personId: family.retiree });
  expect(result).toMatchObject({ status: "unsupported", diagnostics: [
    expect.objectContaining({ code: "INVESTMENT_ACCOUNT_OWNER_UNSUPPORTED", entityId: ira }),
  ] });
  expect(result).not.toHaveProperty("value");
});

it("rejects a retirement opening whose named member does not own the IRA", () => {
  const result = compileInvestments(model, request, { sourceAccountId: ira, personId: family.worker });
  expect(result).toMatchObject({ status: "invalid_model", diagnostics: [
    expect.objectContaining({ code: "RETIREMENT_CASH_OPENING_INVALID", entityId: ira }),
  ] });
  expect(result).not.toHaveProperty("value");
});
