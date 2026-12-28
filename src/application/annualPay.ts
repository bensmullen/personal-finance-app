import type { CompiledCashFlow } from "./compiler/cashFlow.js";
import type { PortableModelEnvelope as Model } from "../model/modelVersion.js";
import { evaluatePrimitive, primitiveEvaluationContext } from "../primitives/index.js";
import { domainId } from "../identity/index.js";
import { instant, utcCalendarMonthDifference, type Instant } from "../time/index.js";
import { Money, RateBasis, RoundingPolicy, money, USD } from "../values/index.js";
import { objects, utcDate } from "./compiler/shared.js";

type Input = CompiledCashFlow["input"];
type Stream = Input["incomes"][number];
export type PayStream = Pick<Stream, "id" | "ownerId" | "start" | "end" | "baseMonthlyAmount" | "growthRate" |
  "growthBaseAt" | "recurrence" | "primitiveIds" | "sourceTraceRefs" | "modeledMonthlyPay"> & { stop?: Instant; activate?: Instant };

export function compiledPayStreams(input: Input): PayStream[] {
  return input.incomes.filter(stream => !stream.householdWageSource).map(stream => {
    const stop = input.events.find(event => event.id === stream.terminationEventId)?.effectiveAt;
    const activate = input.events.find(event => event.id === stream.activationEventId)?.effectiveAt;
    return { ...stream, ...(stop ? { stop } : {}), ...(activate ? { activate } : {}) };
  });
}

/** Same P03 skip calendar, P08 clock and half-up posting cents as VS2.
 * Keep zero occurrences in the read model for an explicit leave/zero year. */
export function annualOccurrences(stream: PayStream, scenarioId: string, year: number, from?: Instant, until?: Instant) {
  const jan = instant(`${year}-01-01T00:00:00.000Z`), next = instant(`${year + 1}-01-01T00:00:00.000Z`);
  const start = from && from > jan ? from : jan, end = until && until < next ? until : next;
  const currency = stream.baseMonthlyAmount.currency;
  let total = Money.zero(currency), original = total;
  const occurrences: { incomeId: string; date: string; amount: string; sourceIds: readonly string[] }[] = [];
  if (start >= end) return { total, original, occurrences };
  const context = (at: Instant, primitiveInstanceId: Stream["primitiveIds"]["growth"]) => primitiveEvaluationContext({
    period: { start, end }, evaluationInstant: at, scenarioId: domainId("scenario", scenarioId),
    primitiveInstanceId, economicTargetId: stream.id, semanticEffectType: "annual-pay-read-model", traceRefs: stream.sourceTraceRefs ?? [],
  });
  const scheduled = evaluatePrimitive({ primitiveId: "P03", input: { amount: stream.baseMonthlyAmount },
    parameters: { schedule: stream.recurrence }, priorState: null, context: context(start, stream.primitiveIds.recurrence) });
  for (const { scheduledAt: date } of scheduled.output.occurrences) {
    if (date < stream.start || stream.end && date >= stream.end || stream.stop && date >= stream.stop || stream.activate && date < stream.activate) continue;
    const months = utcCalendarMonthDifference(stream.growthBaseAt, date);
    const growth = evaluatePrimitive({ primitiveId: "P08", input: { initial: stream.baseMonthlyAmount, rate: stream.growthRate }, priorState: null,
      parameters: { category: "recurring_occurrence_amount", timeBasis: stream.growthRate.convention.basis === RateBasis.Periodic ? { kind: "per_period", periods: months }
        : { kind: "effective_annual", yearFraction: { numerator: months, denominator: 12 }, calculationRounding: new RoundingPolicy(18, "half_even") } },
      context: context(date, stream.primitiveIds.growth) });
    const calculated = growth.output.value.round(RoundingPolicy.currency(currency.minorUnitScale, "half_up"));
    const override = stream.modeledMonthlyPay?.[year];
    const amount = override === undefined ? calculated : money(override, currency);
    original = original.plus(calculated);
    total = total.plus(amount);
    occurrences.push({ incomeId: stream.id, date, amount: amount.amount.toString(), sourceIds: [stream.id, stream.primitiveIds.growth, stream.primitiveIds.recurrence] });
  }
  return { total, original, occurrences };
}

export function projectAnnualPay(model: Model, input: Input, personId: string, year: number, sponsorId?: string) {
  const plan = objects(model, "Scenario").find(item => item.enabled === true && item.base_scenario_id == null);
  const salaries = compiledPayStreams(input).filter(stream => stream.ownerId === personId && objects(model, "Income").some(source =>
    source.income_id === stream.id && source.income_type === "salary" && source.gross_or_net === "gross") &&
    (sponsorId === undefined || input.incomes.find(i => i.id === stream.id)?.payrollContributions?.some(allocation =>
      allocation.policy.limits.some(binding => binding.kind === "401k_additions" && binding.bucketKey === `401k_additions:${sponsorId}`))));
  const rows = salaries.map(stream => annualOccurrences(stream, String(plan?.scenario_id), year, utcDate(plan?.start_date), utcDate(plan?.end_date)));
  const total = rows.reduce((sum, row) => sum.plus(row.total), Money.zero(input.baseCurrency));
  return Object.freeze({ personId, year, ...(sponsorId === undefined ? {} : { sponsorId }), status: salaries.length ? "derived" as const : "missing" as const,
    ...(salaries.length ? { amount: total.amount.toString() } : {}), currency: input.baseCurrency.code,
    basis: "modeled_gross_salary_occurrences" as const, ruleVersion: "D1:P03:P08:monthly/v2", occurrences: Object.freeze(rows.flatMap(row => row.occurrences)) });
}
