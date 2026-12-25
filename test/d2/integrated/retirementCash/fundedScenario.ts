import { instant } from "../../../../src/time/index.js";
import { money } from "../../../../src/values/index.js";
import { registerRetirementRawSourcePort, type RetirementRawSource, type RetirementCashInput } from "../../../../src/simulation/d2/integration/retirementCash/index.js";
import type { AllocationInstruction, WithdrawalRmdInput } from "../../../../src/simulation/d2/retirement/withdrawalRmd/index.js";
import { fixture, ids, input, rmdInput, source, uuid } from "./scenario.js";
import { registerHouseholdBankOriginalProvider, type HouseholdBankOriginal } from "../../../../src/simulation/d2/integration/householdBank/index.js";
import { retirementRawSourceDigest } from "../../../../src/simulation/d2/integration/retirementCash/source.js";
import type { SelectedRetirementCashOriginal } from "../../../../src/simulation/d2/integration/retirementCash/index.js";
import { domainId } from "../../../../src/identity/index.js";
import { scenarioId } from "../../../../src/simulation/run.js";
import { createHouseholdForecastRequest } from "../../../../src/application/householdProjection.js";
import { createSyntheticPersonalDraft } from "../../../../src/application/personalMvp.js";

export const sources = new Map<string, RetirementRawSource>();
registerRetirementRawSourcePort({ read: reference => sources.get(reference.sourceId) });

const bankPublisherId = "synthetic-ordinary-withdrawal-bank";
const bankBooks = new Map<string, readonly HouseholdBankOriginal[]>();
registerHouseholdBankOriginalProvider({ publisherId: bankPublisherId, readOriginals: query => {
  const originals = bankBooks.get(query.sourceId);
  if (!originals) return undefined;
  return { version: "household-bank-original-inventory/v1", publisherId: bankPublisherId, query, originals,
    checkedAt: query.context.asOf, completeThrough: query.context.dataCutoff, completeness: "complete" };
} });

/** Books installed by the fixture host. Replay/request bytes never seed them. */
export function publishOrdinaryWithdrawal(f: ReturnType<typeof fixture>, label: string, options?: {
  readonly identities?: { readonly household: typeof ids.household; readonly person: typeof ids.person;
    readonly ira: typeof ids.ira; readonly bank: typeof ids.bank };
  readonly sourceCashBefore?: string;
  readonly bankCashBefore?: string;
  readonly bankEffectiveAt?: ReturnType<typeof instant>;
  readonly withholding?: string;
  readonly confirmedWithholding?: string;
}) {
  const { household, person, ira, bank } = options?.identities ?? ids;
  const proposed = input(f, label, person, ira, bank);
  const [request] = proposed.withdrawals.requests;
  const date = request!.effectiveAt;
  const gross = money("497.63"), withheld = money(options?.withholding ?? "19.81");
  const remittanceAmount = money(options?.confirmedWithholding ?? options?.withholding ?? "19.81");
  const remittance = { instructionId: `${label}:federal`, authorizationId: `remit:${label}:federal`,
    jurisdiction: "US:FEDERAL", destinationId: "tax:federal", amount: remittanceAmount };
  const own = <T extends { readonly householdId: string }>(record: T): T => ({ ...record, householdId: household });
  const cash: RetirementCashInput = {
    householdBank: { publisherId: bankPublisherId, sourceId: label },
    withdrawals: {
      ...own(proposed.withdrawals),
      cash: proposed.withdrawals.cash.map(account => ({ ...own(account), eligibilitySource: own(account.eligibilitySource),
        liquidity: { ...account.liquidity!, available: money(options?.sourceCashBefore ?? "1000"), source: own(account.liquidity!.source) } })),
      requests: [{ ...own(request!), grossAmount: gross,
        bank: { ...own(request!.bank), ownerId: household, source: own(request!.bank.source),
          householdDestination: { personId: person, source: own(source(person, person, date, `${label}:household-member`)) } },
        authorization: { ...request!.authorization!, grossAmount: gross, source: own(request!.authorization!.source) },
        withholding: { ...request!.withholding!, source: own(request!.withholding!.source),
          instructions: request!.withholding!.instructions.map((instruction, index) => {
            const jurisdiction = index === 0 ? "US:FEDERAL" : "US:NY";
            return { ...instruction, jurisdiction, amount: index === 0 ? withheld : money("0"),
              source: { ...own(instruction.source), jurisdiction },
              authorizationSource: { ...own(instruction.authorizationSource), jurisdiction } };
          }) } }],
      usage: { ...proposed.withdrawals.usage, source: { ...own(proposed.withdrawals.usage.source), resourceId: household } },
    },
    members: proposed.members.map(member => ({ ...member, source: own(member.source) })),
    confirmations: proposed.confirmations.map(q => ({ ...q, sourceCashBefore: money(options?.sourceCashBefore ?? "1000"),
      bankCashBefore: money(options?.bankCashBefore ?? "200"),
      source: own(q.source), bankSource: own(q.bankSource), ordering: { ...q.ordering, source: own(q.ordering.source) },
      ...(remittanceAmount.isZero() ? {} : { withholdingRemittances: [remittance] }) })),
  };
  const rmd = rmdInput(cash);
  const eventAt = instant(`${date}T00:00:00.000Z`);
  const bankEffectiveAt = options?.bankEffectiveAt ?? eventAt;
  const publication = { revisionId: "v1", publishedAt: bankEffectiveAt, knownAt: bankEffectiveAt, effectiveFrom: bankEffectiveAt,
    effectiveUntil: instant("2030-01-01T00:00:00.000Z"), status: "active" as const };
  bankBooks.set(label, [
    { ...publication, sourceId: `${label}:account`, kind: "account", bankAccountId: bank, owner: { kind: "household", id: household }, accountKind: "checking" },
    { ...publication, sourceId: `${label}:household`, kind: "household", householdId: household },
    { ...publication, sourceId: `${label}:member`, kind: "membership", householdId: household, personId: person },
    { ...publication, sourceId: `${label}:credit`, kind: "permission", householdId: household, personId: person, bankAccountId: bank, direction: "credit" },
  ]);
  const raw: RetirementRawSource = { sourceId: `synthetic:ordinary:${label}`, sourceVersion: "v1", cash,
    binding: { ...rmd, withdrawals: cash.withdrawals, allocations: [], rmd: { ...rmd.rmd, requests: [] } },
    availability: [{ operationId: request!.operationId, publishedAt: eventAt, knownAt: eventAt }], priorOperationIds: [] };
  sources.set(raw.sourceId, raw);
  const selection: SelectedRetirementCashOriginal = { sourceId: raw.sourceId, sourceVersion: raw.sourceVersion, contentDigest: retirementRawSourceDigest(raw),
    scenarioId: f.context.scenarioId, operationId: request!.operationId, eventAt, householdId: household, personId: person,
    sourceAccountId: ira, destinationAccountId: bank };
  return { selection, raw };
}

export function ordinaryHouseholdModel(months = 1, publish = true) {
  const label = `ordinary-model-${months}`;
  const f = fixture(months);
  const household = domainId("household", "90000000-0000-4000-8000-000000000002");
  const person = domainId("person", "90000000-0000-4000-8000-000000000003");
  const bank = domainId("account", "90000000-0000-4000-8000-000000000004");
  const ira = domainId("account", uuid(35));
  const root = scenarioId("90000000-0000-4000-8000-000000000011");
  const { selection, raw } = publishOrdinaryWithdrawal({ ...f, context: { ...f.context, scenarioId: root } }, label, {
    identities: { household, person, bank, ira },
  });
  if (!publish) {
    sources.delete(raw.sourceId);
    bankBooks.delete(label);
  }
  const base = createSyntheticPersonalDraft();
  const template = (base.objects.Account as readonly Record<string, unknown>[])[0]!;
  const model = { ...base, objects: { ...base.objects, Account: [
    { ...template, owner_id: household, opening_date: "2026-06-01", opening_balance: "200.00" },
    { ...template, account_id: ira, owner_id: person, opening_date: "2026-06-01", opening_balance: "1000.00",
      account_type: "traditional_ira", tax_treatment: "tax_deferred" },
  ] as never, Income: [], Expense: [], Investment: [], Liability: [], Asset: [], PrimitiveInstance: [] } };
  const request = createHouseholdForecastRequest({ baseCurrency: "USD", asOf: "2026-06-28", dataCutoff: "2026-06-28",
    simulationStart: "2026-06-01", simulationEnd: f.context.simulationEnd.slice(0, 10), selectedRootScenarioId: root,
    sameInstantCashFlowOrder: "income_before_expense", cashFlowExecutionAccountId: bank,
    investmentExecutionOwnerId: person, investmentTransferInstructions: [], investmentPurchaseInstructions: [],
    liabilityExecutionOwnerId: person, liabilityExecutionProfiles: [], retirementBindings: [], retirementCashSource: selection }, f.context.runId);
  return { model, request, raw };
}

export function funded(f = fixture(), label = "funded", amounts = ["500"]) {
  const parts = amounts.map((amount, n) => {
    const i = input(f, `${label}:${n}`), request = i.withdrawals.requests[0]!;
    const withdrawals = { ...i.withdrawals, requests: [{ ...request, grossAmount: money(amount),
      authorization: { ...request.authorization!, grossAmount: money(amount) } }] };
    const binding = rmdInput({ ...i, withdrawals });
    const a = binding.allocations[0]!;
    const { approval: _approval, ...terms } = { ...a, amount: money(amount), allocationId: `allocation:${label}:${n}` };
    const approvalId = `approval:${label}:${n}`;
    const allocation: AllocationInstruction = { ...terms, approval: { ...a.approval!, id: approvalId, terms,
      source: source(approvalId, request.personId, request.effectiveAt, `${label}:${n}:rmd-approval`) } };
    return { cash: { ...i, withdrawals: binding.withdrawals }, binding: { ...binding, allocations: [allocation] } };
  });
  const first = parts[0]!;
  let prior = money("0");
  const confirmations = parts.map((p, n) => {
    const q = p.cash.confirmations[0]!;
    const result = { ...q, sourceCashBefore: money("1000").minus(prior), bankCashBefore: money("200").plus(prior),
      ordering: { ...q.ordering, after: n ? [parts[n - 1]!.cash.withdrawals.requests[0]!.operationId] : [] } };
    prior = prior.plus(money(amounts[n]!));
    return result;
  });
  const cash: RetirementCashInput = { ...first.cash, confirmations,
    withdrawals: { ...first.cash.withdrawals, requests: parts.flatMap(p => p.cash.withdrawals.requests) } };
  const binding: WithdrawalRmdInput = { ...first.binding, withdrawals: cash.withdrawals, allocations: parts.flatMap(p => p.binding.allocations) };
  const raw: RetirementRawSource = { sourceId: `publisher:${label}`, sourceVersion: "v1", cash, binding, priorOperationIds: [],
    availability: cash.withdrawals.requests.map(r => ({ operationId: r.operationId,
      publishedAt: instant("2025-01-01T10:00:00.000Z"), knownAt: instant(`${r.effectiveAt}T00:00:00.000Z`) })) };
  const reference = { sourceId: raw.sourceId, sourceVersion: raw.sourceVersion,
    horizon: { start: f.context.simulationStart, end: f.context.simulationEnd } };
  sources.set(raw.sourceId, raw);
  return { cash: { ...cash, fundedRmd: reference }, raw, reference };
}
