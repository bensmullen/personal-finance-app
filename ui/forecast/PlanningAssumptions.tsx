"use client";
import { currentPlan, reserveTarget, starterValues } from "../../src/application/forecastSetup.js";
import { useMemo, useState, useRef } from "react";
import type { PersonalDraft } from "../../src/application/personalMvp.js";
import { reviewPlanning, type planningReview } from "../../src/application/planningReview.js";
import { changeOverride, editWorkplace, workplaceChoice, rothChoices, newPlanning, planPayChoices, savePlanning, type PlanPay } from "../../src/application/scenarioPlanning.js";
import { ambiguousSalary, type Workplace } from "../../src/application/planCompensation.js";
import { AnnualRepair } from "../authoring/FinancialFactEditors.js";
import { FieldShell } from "../authoring/FieldShell.js";
import { formatExactMoney, formatRate, linkedGrowthAssumption, referenceLabel } from "../entityPresentation.js";
import { PlanningStartingPoints } from "./ForecastSetupSuggestions.js";

type Review = ReturnType<typeof planningReview>;
type Editor = { model: PersonalDraft; apply: (next: PersonalDraft) => void };
const makeId = () => crypto.randomUUID();
const usd = (amount: string) => formatExactMoney(amount, "USD");
const label = (model: PersonalDraft, group: Workplace) => referenceLabel(model, "Person", group.personId) + " · " + group.sponsorId;

export function IncomeProjectionSummary({ model, change }: { model: PersonalDraft; change: () => void }) {
  const review = useMemo(() => reviewPlanning(model), [model]);
  if (!review?.salaries.length || !Number.isInteger(review.first)) return null;
  return <section className="panel planning-assumptions" aria-label="Projected annual salary">
    {review.salaries.map(source => {
      const year = Math.max(review.first, Number(String(source.start_date).slice(0,4)));
      const row = review.annual(String(source.income_id), year);
      return <p key={String(source.income_id)}><strong>{String(source.source || "Salary")} · {referenceLabel(model, "Person", source.owner_id)}</strong><br />
        {row ? <>Projected annual salary · {year} · {usd(row.amount)} · {formatRate(row.rate)} {row.periodic ? "monthly" : "annual"} growth · {row.override ? "Manually overridden" : "Calculated"}</>
          : "Gross projection unavailable. Check pay contract and dates."}</p>;
    })}
    <button type="button" onClick={change}>Change pay assumptions</button>
  </section>;
}

function Override({ model, apply, incomeId, year, review, law }: Editor & { law: boolean; incomeId: string; year: number; review: Review }) {
  const prior = review.config?.overrides.find(o => o.incomeId === incomeId && o.year === year);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");
  const [monthly, setMonthly] = useState(prior?.monthly ?? "");
  const [reason, setReason] = useState(prior?.reason ?? "");
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => { setEditing(false); setError(""); requestAnimationFrame(() => trigger.current?.focus()); };
  function commit(edit?: { monthly: string; reason: string }) {
    try { apply(changeOverride(model, incomeId, year, edit, makeId, law)); close(); }
    catch { setError("Enter monthly gross in dollars and cents and a short reason. Check that the salary is still active."); }
  }
  return <>
    <button type="button" ref={trigger} aria-expanded={editing} onClick={() => { setMonthly(prior?.monthly ?? ""); setReason(prior?.reason ?? ""); setEditing(true); }}>{prior ? "Edit override" : "Override"} {year}</button>
    {prior && <button type="button" onClick={() => commit()}>Return to calculated</button>}
    {editing && <form onKeyDown={e => { if (e.key === "Escape") close(); }} onSubmit={e => {
      e.preventDefault();
      const values = new FormData(e.currentTarget);
      commit({ monthly: String(values.get("monthly")).trim(), reason: String(values.get("reason")).trim() });
    }}>
      <p>Replace each scheduled paycheck in {year} only. Later years resume calculated pay.</p>
      <FieldShell fieldKey="salaryOverride" required><input autoFocus name="monthly" value={monthly} onChange={event => setMonthly(event.target.value)} inputMode="decimal" required /></FieldShell>
      <FieldShell fieldKey="overrideReason" required><input name="reason" value={reason} onChange={event => setReason(event.target.value)} maxLength={160} required /></FieldShell>
      <button>Save override</button><button type="button" onClick={close}>Cancel</button>
    </form>}
    {error && <p role="alert" data-notification="salary-override">{error}</p>}
  </>;
}

function GroupPolicy({ model, apply, group, review, year, law }: Editor & { group: Workplace; review: Review; year: number; law: boolean }) {
  const config = review.config ?? { ...newPlanning(), projectedLaw: law };
  const choice = workplaceChoice(config, group, year);
  const prior = choice.pay;
  const saved = choice.policy;
  const [policy, setPolicy] = useState<PlanPay["policy"]>(saved);
  const [roth, setRoth] = useState(choice.roth);
  const [links, setLinks] = useState<readonly string[]>(prior?.componentIds ?? []);
  const [error, setError] = useState("");
  const [single, setSingle] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [payChanged, setPayChanged] = useState(false);
  const [rothChanged, setRothChanged] = useState(false);
  const ref = useRef<HTMLFieldSetElement>(null);
  const focus = () => requestAnimationFrame(() => ref.current?.querySelector("select")?.focus());
  const feature = review.roth(group, year);
  const scope = { personId: group.personId, householdId: String((model.objects.Person as readonly Record<string, unknown>[]).find(p => p.person_id === group.personId)?.household_id), taxYear: year, sponsorId: group.sponsorId };
  const components = policy === "custom" ? [...review.salaries.filter(s => group.salaryIds.includes(String(s.income_id))), ...review.components] : review.components;
  const linked = components.filter(c => c.owner_id === group.personId && c.gross_or_net === "gross" && c.frequency === "monthly" &&
    (policy !== "bonus" || c.income_type === "bonus"));
  const extras = policy !== "base" && policy !== "verified";
  const pay = review.eligible(group, year);
  const payDuration = prior && ("lastYear" in prior ? prior.firstYear + "–" + prior.lastYear :
    prior.single ? "only " + prior.firstYear : "from " + prior.firstYear);
  const rothDuration = choice.feature && (choice.feature.roth?.single ? "only " : "from ") + choice.feature.firstYear;
  function cancel() {
    setPolicy(saved); setRoth(choice.roth); setLinks(prior?.componentIds ?? []);
    setPayChanged(false); setRothChanged(false); setDirty(false); setSingle(false);
    setError(""); focus();
  }
  function save(remove = false) {
    const selected = extras ? links.filter(id => linked.some(c => c.income_id === id)) : [];
    if (!remove && payChanged && extras && (!selected.length || selected.length !== links.length)) { setError("Select a recorded monthly gross component from this employer first."); return; }
    if (!remove && (policy !== "verified" || roth !== "verified") && ambiguousSalary(review.groups, group)) {
      setError("This paycheck belongs to multiple employer groups. Correct the payroll salary in Investing, or use verified annual compensation.");
      return;
    }
    try {
      const next = editWorkplace(config, group, year, remove ? undefined : {
        single, ...(payChanged ? { pay: { policy, componentIds: selected } } : {}),
        ...(rothChanged ? { roth } : {}),
      });
      apply(savePlanning(model, next, makeId));
      setDirty(false); setError("");
      const target = ref.current?.id;
      requestAnimationFrame(() => target && document.getElementById(target)?.querySelector("select")?.focus());
    } catch { setError("Check dates and make sure each pay component belongs to just one employer."); }
  }
  return <fieldset ref={ref} id={"workplace-" + group.personId + "-" + encodeURIComponent(group.sponsorId)}
    onKeyDown={e => { if (dirty && e.key === "Escape") cancel(); }}>
    <legend>{label(model, group)} · {year}</legend>
    <p>Changes apply {dirty && single ? "only in " + year : "from " + year + " until changed"} while this job and plan apply. Use gross pay before withholding.</p>
    {(payDuration || rothDuration) && <p>Saved choices · {[payDuration && "Plan pay " + payDuration, rothDuration && "Roth " + rothDuration].filter(Boolean).join(" · ")}</p>}
    {config.changes?.some(p => p.personId === group.personId && p.sponsorId === group.sponsorId) &&
      <p>Changed years · {config.changes.filter(p => p.personId === group.personId && p.sponsorId === group.sponsorId)
        .map(p => p.firstYear).sort((a,b) => a-b).join(", ")}. Select a changed year to edit or remove it.</p>}
    <p>{dirty && <>Saved result · {planPayChoices[saved]} · </>}{pay ? <><strong>{usd(pay.amount)}</strong> · {pay.policy ? "Modeled assumption" : pay.status === "known" ? "Recorded annual fact" : "Confirmed annual assumption"}
      {pay.capacity && <> · Combined limit before usage {usd(pay.capacity)}{year > 2026 && " · Projected current law"}</>}</> :
      "Plan pay not established. Review salary links and annual sources."}</p>
    <FieldShell fieldKey="payPolicy"><select value={policy} onChange={e => {
      setPayChanged(true); setPolicy(e.target.value as PlanPay["policy"]); setLinks(e.target.value === "custom" ? group.salaryIds : []); setDirty(true); setError("");
    }}>{Object.entries(planPayChoices).map(([value, name]) => <option key={value} value={value}>{name}</option>)}</select></FieldShell>
    {extras && <><p>{policy === "custom" ? "Count only the checked wages from this employer." : "Include base pay plus the selected gross sources from this employer only."}</p>
      {!linked.length && <p>No supported monthly component recorded. Add gross pay in Cash → Income.</p>}
      {linked.map(c => <label key={String(c.income_id)}><input type="checkbox" data-financial-field="payComponent"
        checked={links.includes(String(c.income_id))} onChange={e => { setPayChanged(true); setDirty(true); setLinks(e.target.checked ?
          [...links, String(c.income_id)] : links.filter(id => id !== c.income_id)); }} />
        {String(c.source || "Recorded pay")} · {String(c.income_type)} · {String(c.start_date)}</label>)}</>}
    <p>{rothChanged && "Saved result · "}{feature?.status === "modeled" ? <>Roth available — {feature.value ? "Yes" : "No"} · Planning assumption</> :
      feature?.status === "true_conflict" ? "Roth records disagree. Review the annual sources." :
      feature ? <>Roth available — {feature.value ? "Yes" : "No"} · {feature.status === "known" ? "Recorded plan terms" : "Annual assumption"}
        {choice.roth !== "verified" && (choice.roth === "yes") !== feature.value && ". This takes priority over the scenario choice."}</> :
      "Roth availability needs an active salary and applicable plan terms."}
      {feature?.value === false && " Roth contributions cannot run for this year."}</p>
    <FieldShell fieldKey="rothPolicy"><select value={roth} onChange={e => {
      setRoth(e.target.value as keyof typeof rothChoices); setDirty(true); setRothChanged(true); setError("");
    }}>{Object.entries(rothChoices).map(([value, name]) => <option key={value} value={value}>{name}</option>)}</select></FieldShell>
    {dirty && <>
      <label><input type="checkbox" data-financial-field="payYearOnly" checked={single} onChange={e => setSingle(e.target.checked)} /> Only {year}</label>
      <button type="button" onClick={() => save()}>{single ? "Save for " : "Save from "}{year}</button>
      <button type="button" onClick={cancel}>Cancel</button>
    </>}
    {!dirty && choice.current && <button type="button" onClick={() => save(true)}>Return to prior assumption</button>}
    {error && <p role="alert" data-notification="plan-pay">{error}</p>}
    <details><summary>Annual plan records · {year}</summary>
      <AnnualRepair field="eligiblePlanCompensation" scope={scope} />
      <AnnualRepair field="planHasRoth" scope={scope} />
      <AnnualRepair field="priorYearSponsorWages" scope={scope} />
    </details>
  </fieldset>;
}

export function PlanningAssumptions({ model, apply, edit, route, law, starters, dismiss, initialYear, back }: Editor & {
  initialYear?: number | undefined; back?: (() => void) | undefined;
  edit: (type: "Income" | "Assumption", id: string) => void;
  route: (section: "Current Plan" | "Life Events" | "Investments & retirement" | "Spending") => void;
  law: boolean; starters: boolean; dismiss: () => void;
}) {
  const review = useMemo(() => reviewPlanning(model), [model]);
  const [selected, setSelected] = useState<number | undefined>(initialYear);
  const [showRates, setShowRates] = useState(starters);
  const [offset, setOffset] = useState(0);
  if (!review || !Number.isInteger(review.first) || !Number.isInteger(review.last) || review.last < review.first)
    return <p role="alert" data-notification="assumption-source">Review Current Plan dates and imported assumptions before projecting pay.</p>;
  const { salaries, groups, first, last } = review;
  const config = review.config ?? { ...newPlanning(), projectedLaw: law };
  const months = starterValues(model).reserveMonths;
  const target = months && reserveTarget(model, months);
  const year = selected && selected >= first && selected <= last ? selected : first;
  const begin = Math.min(first + offset, last);
  const years = Array.from({ length: Math.min(10, last - begin + 1) }, (_, i) => begin + i);
  return <section className="panel planning-assumptions" aria-label="Planning assumptions">
    <h2 id="planning-assumptions" tabIndex={-1}>Planning assumptions</h2>
    {back && <button type="button" onClick={back}>Return to contribution</button>}
    <p>Recorded facts take priority. Scenario estimates do not confirm plan terms or move money.</p>
    {salaries.length > 0 && <><h3>Pay &amp; workplace plan</h3>
      {(config.defaultPay === "verified" && !groups.length) && <><p>Plan pay requires verified annual compensation.</p>
        <button type="button" onClick={() => apply(savePlanning(model, { ...(config ?? newPlanning()), defaultPay: "base", projectedLaw: law }, makeId))}>Model 401(k) pay from base salary</button></>}
      {config?.defaultPay === "base" && !groups.length && <p>401(k) plan pay · {planPayChoices[config.defaultPay]} · Modeled assumption. Roth available — Yes · Planning assumption. No contribution elected here.</p>}
      {config?.defaultPay === "base" && !groups.length && <button type="button"
        onClick={() => apply(savePlanning(model, { ...config, defaultPay: "verified" }, makeId))}>Require verified plan pay</button>}
      {review.payrollProblem && <p role="alert" data-notification="payroll-election">Review the saved payroll election in Investing.</p>}
      {groups.length > 0 && config && <>
        <FieldShell fieldKey="payYear"><select value={year} onChange={e => setSelected(Number(e.target.value))}>
          {Array.from({ length: last - first + 1 }, (_, i) => <option key={i}>{first + i}</option>)}</select></FieldShell>
        {groups.map(group => <GroupPolicy key={JSON.stringify([group.personId, group.sponsorId, year, config.plans, config.changes])} law={law} group={group} review={review} year={year} model={model} apply={apply} />)}
      </>}
      {salaries.map(source => {
        const id = String(source.income_id), growth = linkedGrowthAssumption(model, source);
        const name = referenceLabel(model, "Person", source.owner_id) + " · " + String(source.source || "Salary");
        const data = years.map(y => review.annual(id, y));
        const firstPay = data[0];
        return <section key={id}><h4>{name}</h4>
          <button type="button" onClick={() => edit("Income", id)}>Edit salary</button>
          {growth && <button type="button" onClick={() => edit("Assumption", String(growth.assumption_id))}>Edit growth</button>}
          {firstPay ? <><p>Calculated from {usd(String(source.amount))} monthly · {formatRate(firstPay.rate)} {firstPay.periodic ? "monthly" : "annual"} growth · from {String(source.start_date)}</p>
            <table role="table"><caption>Projected annual salary · {name}</caption><thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">Year</th><th scope="col" role="columnheader">Gross pay</th><th scope="col" role="columnheader">Scenario</th></tr></thead>
              <tbody role="rowgroup">{years.map((y, i) => {
                const row = data[i]!;
                return <tr role="row" key={y}><th role="rowheader" scope="row">{y}</th><td role="cell"><strong>{usd(row.amount)}</strong> · {row.count} {row.count === 1 ? "payment" : "payments"}</td>
                  <td role="cell">{row.override ? <>Manually overridden · {row.override.reason} · Calculated {usd(row.original)}</> : "Calculated"}
                    {(row.count > 0 || row.override) && <Override law={law} incomeId={id} model={model} apply={apply} year={y} review={review} />}</td></tr>;
              })}</tbody></table></> : <><p>Gross projection unavailable. Check monthly gross pay, linked growth, dates and overrides.</p>
            {config?.overrides.filter(o => o.incomeId === id).map(o => <Override law={law} key={o.year} incomeId={id} model={model} apply={apply} year={o.year} review={review} />)}</>}
        </section>;
      })}
      {begin > first && <button onClick={() => setOffset(Math.max(0, offset - 10))}>Previous years</button>}
      {begin + 10 <= last && <button onClick={() => setOffset(offset + 10)}>Next years</button>}
    </>}
    {config?.overrides.filter(o => !salaries.some(s => s.income_id === o.incomeId)).map(o => <p key={o.incomeId + o.year}>Salary no longer available · {o.year}
      <button onClick={() => apply(changeOverride(model, o.incomeId, o.year, undefined, makeId))}>Remove override</button></p>)}
    {!!config?.starterIds.length && (showRates ? <PlanningStartingPoints key={JSON.stringify(starterValues(model))} model={model} apply={apply} dismiss={() => { setShowRates(false); dismiss(); }} /> :
      <button onClick={() => setShowRates(true)}>Review rates &amp; reserve goal</button>)}
    {!!model.objects.Expense?.length && <><h3>Spending</h3>
      {months && <p>Reserve goal · {months} months of essential spending{target
        ? <> · {usd(target.goal)} at {usd(target.monthly)} per month</>
        : " · Mark essential monthly expenses to calculate the amount."} No transfer scheduled.</p>}
      <button onClick={() => route("Spending")}>Review spending growth &amp; funding</button></>}
    {!!model.objects.Investment?.length && <><h3>Investing</h3><button onClick={() => route("Investments & retirement")}>Review holdings &amp; elections</button></>}
    <h3>Retirement &amp; horizon</h3><p>Current Plan ends {String(currentPlan(model)?.end_date)} (exclusive).</p>
    <button onClick={() => route("Life Events")}>Review retirement dates</button>
    <h3>Tax &amp; coverage</h3><p>{law ? "Current law projected nominally. Future law is assumed." : "Projected law is off."} Coverage requires dated evidence.</p>
    <h3>Advanced funding</h3><button onClick={() => route("Current Plan")}>Review forecast dates, law &amp; funding</button>
  </section>;
}
