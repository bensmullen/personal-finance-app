"use client";

import { LocalFailure } from "../authoring/LocalFailure.js";
import * as React from "react";
import type { PersonalHouseholdForecastReadModel } from "../../src/application/householdProjection.js";
import type { PersonalDraft } from "../../src/application/personalMvp.js";
import { referenceLabel, formatExactMoney, formatPlanBalance } from "../entityPresentation.js";
import { useForecastEvidence } from "./useInteractiveForecast.js";
import { SourceActivity } from "./SourceActivity.js";

type Props = {
  draft: PersonalDraft;
  forecast: PersonalHouseholdForecastReadModel | undefined;
  current: boolean;
  pending: boolean;
  investing: boolean;
};

export function PlanEffects(props: Props) {
  const [open, setOpen] = React.useState(false);
  const [month, setMonth] = React.useState("");
  const { current, forecast, pending, draft, investing } = props;
  const result = current && !pending && forecast?.status !== "unavailable" ? forecast : undefined;
  const points = result?.points ?? [];
  const index = month ? points.findIndex(row => row.periodStart.startsWith(month)) : 0;
  const point = points[index];
  const prior = index === 0 ? result?.openingSnapshot : points[index - 1];
  const { detail, error, refresh } = useForecastEvidence(result, draft, open && !!point,
    { operation: "monthly_evidence", startIndex: index, liabilityId: "" });
  const money = (value: string) => formatExactMoney(value, point?.cash.currency);
  return <details className="policy-actions" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{investing ? "Review contributions and transfers by month" : "Review income and withdrawals by month"}</summary>
    {!points.length ? <p role="status" data-notification="activity-basis">{pending ? "Calculating your forecast…" : "No current month available. Check forecast setup and any funding or source warnings."}</p> :
      <>
        <label className="plan-month">Forecast month to review
          <select value={point?.periodStart.slice(0, 7) ?? ""} onChange={event => setMonth(event.target.value)}>
            {!point && <option value="">Choose a supported month</option>}
            {points.map(row => <option key={row.periodStart}>{row.periodStart.slice(0, 7)}</option>)}
          </select>
        </label>
        {error ? <LocalFailure site="activity-evidence" operation={"Monthly activity · " + point?.periodStart.slice(0,7)} problem={error} repair={refresh} action="Try again" />
          : point && prior && (detail ? <>
            <p>Simulation · {result?.status === "incomplete" ? "Partial forecast. Check missing tax or source details before relying on these figures." : "Based on your current plan."}</p>
            <dl>
              <div><dt>Income recognized</dt><dd>{money(point.statementIncome.amount)}</dd></div>
              <div><dt>Spending recognized</dt><dd>{money(point.statementExpenses.amount)}</dd></div>
              {(["investmentValue", "netWorth"] as const).map(key => <div key={key}>
                <dt>{key === "investmentValue" ? "Investments" : "Net worth"} · start to end</dt>
                <dd>{formatPlanBalance(prior[key].amount, prior[key].currency)} → {formatPlanBalance(point[key].amount, point[key].currency)}</dd>
              </div>)}
            </dl>
            {[prior.investmentValue, prior.netWorth, point.investmentValue, point.netWorth].some(value => /\.\d{3,}$/.test(value.amount)) &&
              <details><summary>Exact balances before rounding</summary>
                <p>Investments · {money(prior.investmentValue.amount)} → {money(point.investmentValue.amount)}</p>
                <p>Net worth · {money(prior.netWorth.amount)} → {money(point.netWorth.amount)}</p>
              </details>}
            <p>Balances include all changes this month. Income and bank deposits can differ.</p>
            {investing && detail.lines.map(row => <p key={row.id}>{row.date.slice(0, 10)} · {row.kind === "employee" ? "From pay" : "Purchase"} · {money(row.amount)} · {row.holdingIds.map(id => referenceLabel(draft, "Investment", id)).join(", ")}</p>)}
            <SourceActivity draft={draft} point={point} detail={detail} debt={false} />
            {!investing && !detail.modeledPensions?.length && !detail.modeledPayments?.some(row => row.to) &&
              !detail.benefits?.length && !detail.retirementDistributions?.length && <p>No retirement payment identified for this month.</p>}
          </> : <p role="status" data-notification="activity-progress">Checking monthly activity…</p>)}
      </>}
  </details>;
}
