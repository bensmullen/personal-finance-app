"use client";
import { LocalFailure } from "./LocalFailure.js";

import * as React from "react";
import { useRef, useState } from "react";
import { forecastSchedules } from "../../src/application/compiler/forecastSchedules.js";
import { isSchedule, applicableAnswers, changeRequest, correctCoverage, coverageRequest, reopenCoverage, fixedLoanPlans, goals, planningRequests, recordCoverage, requestFamily,
  requestContext, requestProblems, requestQuestions, requestStatus, type Area, type Goal, type Question, type Request } from "../../src/application/planningRequests.js";
import type { JsonObject, PersonalDraft, PersonalObjectType, PersonalSessionSettings } from "../../src/application/personalMvp.js";
import { formatExactMoney, objectEntries, objectLabel, referenceLabel } from "../entityPresentation.js";
import { PlanEffects } from "../forecast/PlanEffects.js";
import { AnnualFactsReview, AnnualFilingRepair } from "./FinancialFactEditors.js";
import { FieldLogs, FieldShell, focusRepair } from "./FieldShell.js";
import type { FinancialField } from "./fieldContract.js";

type Props = {
  result: Omit<React.ComponentProps<typeof PlanEffects>, "draft" | "investing">;
  area: Area; active: boolean; draft: PersonalDraft; settings: PersonalSessionSettings;
  commit: (model: PersonalDraft) => void;
  edit: (type: PersonalObjectType, id: string, suggestions?: JsonObject) => void;
  visit: (target: "sources" | "cash" | "compare" | "setup", month?: string) => void;
};
const titles = { Planning: "Plan retirement income", Investing: "Save or move money", Cash: "Plan health costs", Debt: "Loans, cards & credit lines" };
const impact = {
  draw: "See the net deposit and both account balances in Cash.",
  premium: "See the bank payment and change in spending in Cash.",
  social: "Look for gross benefits, tax withheld, Medicare and the deposit.",
  pension: "Check the monthly pension, withholding and deposit.",
  withdrawal: "Compare the gross withdrawal with the deposit and tax credit.",
  workplace: "Review restricted deposits and the annual contribution allowance.",
  ira: "Review transfers separately from regular contributions and annual tax.",
  debt: "Compare principal, interest, balance and unpaid amounts.",
  loan: "Confirm the loan is current. Required payments come before extra principal. The model uses your recorded rate and balance.",
  treasury: "Check for coupon or redemption cash separately from taxable accrual.",
  education: "Review basis recovered and any taxable earnings.",
  coverage: "Check the deduction or bank debit once per premium.",
  medicare: "Check each premium against either the benefit or the bank payment.",
  fsa: "Compare payroll deductions with reimbursements. Check year-end plan rules.",
};

function RequestField({ question: q, request, error, update }: {
  question: Question; request: Request; error: string | undefined; update: (value: string) => void;
}) {
  const { goal, answers } = request;
  const key = goal + "." + q.key;
  const field: FinancialField = { key, label: q.label, disclosure: q.advanced ? "advanced" : "common",
    format: q.format, state: q.optional ? "optional" : "required", semanticFamily: requestFamily(goal),
    semanticBinding: q.key, semanticScope: request.id, description: q.help ?? goals[goal][1] + " · " + q.label + ".",
    why: goals[goal][2], source: q.owner ? "Saved " + q.owner : isSchedule(goal) ? "Your forecast estimate" : goal === "loan" ? "Your loan schedule" : "Your planning request",
    suggestion: "Only enter information you know.", dependencies: q.owner ? [q.owner] : [],
    unit: q.format === "money" ? "USD" : q.format === "date" ? "Calendar date" : q.owner ? "From this household" : "Your choice",
    example: q.format === "money" ? "125.50" : q.format === "date" ? "2026-03-01" : q.options?.[0]?.label ?? q.label };
  const month = goal === "medicare" && q.key === "date";
  const value = month ? answers.date?.slice(0, 7) ?? "" : answers[q.key] ?? "";
  return <FieldShell fieldKey={key} presentation={field} required={!q.optional} error={error ?? ""}
    hint={q.help ?? field.unit}>
    {q.options ? <select value={value} onChange={event => update(event.target.value)}>
      <option value="">{q.optional ? "Unknown" : "Choose…"}</option>
      {q.options.map(row => <option key={row.value} value={row.value}>{row.label}</option>)}
    </select> : <input value={value} type={month ? "month" : q.format === "date" ? "date" : "text"} maxLength={120}
      autoComplete="off" inputMode={q.format === "money" ? "decimal" : q.format === "integer" ? "numeric" : "text"}
      onChange={event => update(event.target.value)} />}
  </FieldShell>;
}

function EvidenceGap({ request }: { request: Request }) {
  if (isSchedule(request.goal)) return <p className="goal-gap"><strong>Forecast only</strong> · {goals[request.goal][2]}</p>;
  if (request.goal === "loan") return <p className="goal-gap">Debt report only · {goals.loan[2]}</p>;
  const unsupported = requestStatus(request.goal, request.answers) === "unsupported";
  const tuition = request.goal === "education" && request.answers.kind === "institution";
  return <p className="goal-gap" data-status={unsupported ? "unsupported" : "incomplete"}>
    <strong>{unsupported ? "Unsupported" : "Incomplete"}</strong> · {unsupported
      ? "Plan-to-plan transfers need both trustees and verified continuity rules. This forecast cannot move the lots."
      : tuition ? "The school and trustee must match the payment to an existing unpaid tuition bill. This request cannot create an expense or a deposit."
      : goals[request.goal][2]}</p>;
}

function AnswersSummary({ draft, request }: { draft: PersonalDraft; request: Request }) {
  const { goal, answers } = request;
  const context = requestContext(draft, request);
  const owner = objectEntries(draft, "Account").find(row => row.account_id === answers.account)?.owner_id;
  const person = objectEntries(draft, "Person").find(row => row.person_id === (answers.person ?? owner));
  const planHoldings = goal === "education" && answers.account ? objectEntries(draft, "Investment").filter(row => row.account_id === answers.account) : [];
  return <><dl>
    {context.loanCount && !answers.count && <div><dt>From the final payment date</dt><dd>{context.loanCount} monthly payments</dd></div>}
    {context.age !== undefined && <div><dt>From household dates</dt><dd>{!answers.person && context.person + " · "}Age {context.age} in {context.year}</dd></div>}
    {context.treatment && <div><dt>From account</dt><dd>{context.treatment}</dd></div>}
    {context.workplace && <div><dt>Contribution type to check</dt><dd>{context.workplace} · employer confirmation required</dd></div>}
    {planHoldings.map(row => <div key={String(row.investment_id)}><dt>From the 529 account</dt><dd>
      {objectLabel("Investment", row)} · {row.cost_basis == null ? "Basis unknown" : "Recorded cost basis " + formatExactMoney(row.cost_basis, "USD")}
      {" · "}Trustee confirmation required</dd></div>)}
    {context.afterDeductions !== undefined && <div><dt>After entered deductions only</dt><dd>{formatExactMoney(context.afterDeductions, "USD")} · estimate</dd></div>}
    {requestQuestions(draft, goal, answers).map(q => {
    const value = answers[q.key];
    if (!value && q.advanced) return null;
    return <div key={q.key}><dt>{q.label}</dt><dd>{!value ? "Unknown" : q.options
      ? q.options.find(option => option.value === value)?.label ?? "Selection needs review"
      : q.format === "money" ? formatExactMoney(value, "USD") : value}</dd></div>;
  })}</dl>
    {context.year && person && goal === "ira" && answers.kind === "contribution" &&
      <AnnualFactsReview draft={draft} character="traditional_ira" scope={{ personId: String(person.person_id), householdId: String(person.household_id), taxYear: Number(context.year) }} />}
    {context.year && person && (goal === "withdrawal" || goal === "ira" && answers.kind !== "contribution") &&
      <details className="policy-actions"><summary>Annual tax details</summary>
        <p>Review filing facts for the year. Only a complete year-end IRA inventory can establish remaining basis.</p>
        <AnnualFilingRepair draft={draft} personId={String(person.person_id)} year={context.year} />
      </details>}
  </>;
}

function ModeledChoices({ area, draft, edit }: Pick<Props, "area" | "draft" | "edit">) {
  const people = objectEntries(draft, "Person");
  const oneOwner: JsonObject = people.length === 1 ? { owner_id: people[0]!.person_id! } : {};
  if (area === "Planning") return <>
    {objectEntries(draft, "Income").filter(row => ["pension", "social_security"].includes(String(row.income_type))).map(row =>
      <button key={String(row.income_id)} onClick={() => edit("Income", String(row.income_id))}>Review {objectLabel("Income", row)} · {formatExactMoney(row.amount, "USD")} {String(row.frequency)}</button>)}
    <button onClick={() => edit("Income", "", { ...oneOwner, income_type: "pension", frequency: "monthly", gross_or_net: "gross" })}>Model monthly pension income</button>
    <small>Use a flat monthly income assumption only once. It does not establish pension tax, survivor rights or an award.</small>
  </>;
  if (area === "Debt") return <button onClick={() => edit("Liability", "", { payment_frequency: "monthly" })}>Record a loan, credit card or home equity line</button>;
  if (area !== "Investing") return null;
  const holdings = objectEntries(draft, "Investment");
  return <>
    <button onClick={() => focusRepair(document.querySelector<HTMLElement>("#payroll-contributions select"))}>Plan 401(k) or HSA contributions</button>
    <button onClick={() => focusRepair(document.querySelector<HTMLElement>("#personal-contributions select"))}>Plan an IRA purchase</button>
    <details><summary>Convert or roll over a holding</summary>
      <p>Choose the original holding. A split rollover has two destinations. An indirect rollover needs a distribution and a linked deposit.</p>
      <p>A backdoor Roth needs a separate eligible contribution and conversion. A mega-backdoor also needs an authorized after-tax plan source.</p>
      {holdings.map(row => {
        const account = objectEntries(draft, "Account").find(item => item.account_id === row.account_id);
        if (!account || !["traditional_ira", "traditional_401k", "roth_401k"].includes(String(account.account_type))) return null;
        return <button key={String(row.investment_id)} onClick={() => focusRepair(document.querySelector<HTMLElement>('[data-activity="' + CSS.escape(String(row.investment_id)) + '"] > summary'))}>
          Activity for {objectLabel("Investment", row)} · {objectLabel("Account", account)}</button>;
      })}
      <button onClick={() => edit("Account", "", oneOwner)}>Add retirement account</button>
    </details>
  </>;
}

/** Keep each unfinished draft mounted through owner repairs, clear on model replacement. */
export function PlanningGoals({ area, result, active, draft, settings, commit, edit, visit }: Props) {
  const [request, setRequest] = useState<Request>();
  const [editingPolicy, setEditingPolicy] = useState(false);
  const [reviewed, setReviewed] = useState<PersonalDraft>();
  const [attempted, setAttempted] = useState(false);
  const [failed, setFailed] = useState("");
  const [message, setMessage] = useState("");
  const [deleting, setDeleting] = useState("");
  const section = useRef<HTMLElement>(null);
  if (!active) return null;
  const saved = planningRequests(draft).filter(row => goals[row.goal][0] === area);
  const title = titles[area];
  const review = reviewed === draft;
  const loan = request?.goal === "loan";
  const scheduled = request && isSchedule(request.goal);
  const schedules = forecastSchedules(draft).filter(row => goals[row.goal][0] === area);
  const focus = () => requestAnimationFrame(() => focusRepair(section.current?.querySelector<HTMLElement>("h2")));
  const open = (next?: Request, policy = false) => {
    setEditingPolicy(policy);
    setRequest(next); setAttempted(false); setReviewed(undefined); setMessage(""); setFailed(""); setDeleting(""); focus();
  };
  const submit = (row: Request, action: "save" | "remove" | "policy" | "correct" | "deletePolicy") => {
    try {
      commit(action === "correct" || action === "deletePolicy" ? correctCoverage(draft, row, action === "deletePolicy")
        : action === "policy" ? recordCoverage(draft, row) : changeRequest(draft, row, action === "remove"));
      open();
      setMessage(isSchedule(row.goal) ? action === "remove" ? "Estimate removed from your forecast." : "Estimate saved. Check the payment month after recalculation." :
        row.goal === "loan" ? action === "remove" ? "Schedule removed. The loan is unchanged." : "Schedule saved for the separate debt report." :
        action === "deletePolicy" ? "Health policy removed from this model only." :
        action === "correct" ? "Policy updated. Check that the insurer records still match." :
        action === "policy" ? "Policy recorded. Forecast requires matching insurer evidence." :
        action === "remove" ? "Request removed from this model." : "Request added to your plan. It has no cash effect on its own.");
    } catch (error) { setMessage(""); setFailed(error instanceof Error ? error.message : "Review the request and try again."); }
  };
  const savedProblems = (row: Request) => Object.entries(requestProblems(draft,row)).map(([key, problem]) => {
    const question = requestQuestions(draft,row.goal,row.answers).find(q => q.key === key);
    return <LocalFailure site="scheduled-question" key={key} operation={goals[row.goal][1] + " · " + (question?.label ?? "Linked record")}
      problem={String(problem)} action="Review linked fact" repair={() => {
        open(row); setAttempted(true);
        requestAnimationFrame(() => focusRepair(section.current?.querySelector<HTMLElement>('[data-repair="' + CSS.escape(row.goal + "." + key) + '"]') ??
          section.current?.querySelector<HTMLElement>('h2')));
      }} />;
  });
  const questions = request ? requestQuestions(draft, request.goal, request.answers) : [];
  const errors = request ? requestProblems(draft, request, editingPolicy) : {};
  const paymentDate = request?.answers.start || request?.answers.date;
  const field = (q: Question) => {
    if (!request) return null;
    const { answers, goal } = request;
    const id = answers[q.key];
    const add = () => {
      const household = objectEntries(draft, "Household")[0]?.household_id;
      const owner = objectEntries(draft, "Account").find(row => row.account_id === answers.account)?.owner_id;
      const people = objectEntries(draft, "Person");
      const onlyPerson = people.length === 1 ? people[0]?.person_id : undefined;
      const bankOwner = goal === "withdrawal" || goal === "treasury" ? household : goal === "ira" || goal === "education" ? owner : undefined;
      const defaults: JsonObject = q.key === "bank" ? { account_type: "checking", ...(bankOwner ? { owner_id: bankOwner } : {}) }
        : q.key === "destination" ? { ...((goal === "education" ? answers.beneficiary : owner) ? { owner_id: (goal === "education" ? answers.beneficiary : owner)! } : {}), account_type: answers.kind === "rollover" ? "traditional_ira" : "roth_ira", tax_treatment: answers.kind === "rollover" ? "tax_deferred" : "tax_free" }
        : q.key === "salary" && (owner || answers.person) ? { income_type: "salary", owner_id: (owner || answers.person)! }
        : q.key === "position" && answers.account ? { account_id: answers.account }
        : q.key === "account" ? { ...(onlyPerson ? { owner_id: onlyPerson } : {}),
            ...(goal === "education" ? { account_type: "529" } : goal === "draw" ? { account_type: "traditional_ira", tax_treatment: "tax_deferred" } : goal === "withdrawal" || goal === "ira" ? { tax_treatment: "tax_deferred" } : {}) }
        : q.key === "holding" ? { investment_type: "bond", quantity: "1" }
        : goal === "loan" && q.key === "loan" ? { rate_type: "fixed", payment_frequency: "monthly" } : {};
      edit(q.owner!, "", defaults);
    };
    return <div key={q.key}>
      <RequestField request={request} question={q} error={attempted || id ? errors[q.key] : ""} update={value => {
        const changed = { ...answers, [q.key]: goal === "medicare" && q.key === "date" && value ? value.slice(0, 7) + "-01" : value };
        const next = applicableAnswers(draft, goal, changed, !!value && !!q.options);
        setRequest({ ...request, answers: next }); setReviewed(undefined); setMessage(""); setFailed("");
      }} />
      {q.owner && <div className="goal-tools">{id && q.options?.some(option => option.value === id) &&
        <button onClick={() => edit(q.owner!, id)}>Review {q.owner.toLowerCase()}</button>}
        {!q.options?.length && <small>No eligible {q.owner.toLowerCase()} recorded. Check its owner and dates.</small>}
        <button onClick={add}>Add {q.key === "bank" ? "bank account" : q.owner.toLowerCase()}</button></div>}
    </div>;
  };
  return <section id={"plan-goals-" + area} tabIndex={-1} className="panel planning-goals" ref={section} aria-label={title}>
    <h2 tabIndex={-1}>{editingPolicy ? "Edit health policy" : request ? goals[request.goal][1] : title}</h2>
    {failed && <LocalFailure site="save-request" operation={request ? goals[request.goal][1] : title} problem={failed} action="Review request" repair={() => {
      setReviewed(undefined); setAttempted(true);
      requestAnimationFrame(() => focusRepair(section.current?.querySelector<HTMLElement>('[aria-invalid="true"]') ??
        section.current?.querySelector<HTMLElement>('[data-repair],h2')));
    }} />}
    {message && <p role="status" data-notification="request-saved">{message} Use Save or Export to keep changes.</p>}
    {!request ? <>
      <details className="goal-actions">
        <summary>What would you like to plan?</summary>
        <p className="eyebrow">Change my forecast</p>
        <ModeledChoices area={area} draft={draft} edit={edit} />
        {(["draw", "premium"] as const).filter(goal => goals[goal][0] === area).map(goal =>
          <button key={goal} onClick={() => open({ id: crypto.randomUUID(), goal,
            answers: applicableAnswers(draft, goal, applicableAnswers(draft, goal, {}, true), true) })}>{goals[goal][1]}</button>)}
        {area === "Debt" && <button onClick={() => open({ id: crypto.randomUUID(), goal: "loan",
          answers: applicableAnswers(draft, "loan", {}, true) })}>{goals.loan[1]}</button>}
        <p className="eyebrow">Needs provider records</p>
        {(Object.keys(goals) as Goal[]).filter(goal => !isSchedule(goal) && goal !== "loan" && goals[goal][0] === area).map(goal =>
          <button key={goal} onClick={() => {
            const answers = applicableAnswers(draft, goal, {}, true);
            open({ id: crypto.randomUUID(), goal, answers: applicableAnswers(draft, goal, answers, true) });
          }}>{goals[goal][1]}</button>)}
        {area === "Planning" && <p>Recurring funded required minimum distributions (RMDs) are unsupported. Check your custodian’s records before relying on any withdrawal.</p>}
      </details>
      {(area === "Planning" || area === "Investing") && <PlanEffects {...result} draft={draft} investing={area === "Investing"} />}
      {schedules.map(row => <details className="policy-actions" key={row.id}>
        <summary>{row.goal === "draw" ? "Retirement withdrawal" : "Health premium budget"} · {formatExactMoney(row.answers.amount, "USD")} · {row.answers.repeat} from {row.answers.date}</summary>
        <AnswersSummary request={row} draft={draft} />
        <EvidenceGap request={row} />
        {savedProblems(row)}
        <div className="controls">
          {row.answers.date! >= settings.simulationEnd || (row.answers.end ? row.answers.end <= settings.simulationStart : row.answers.date! < settings.simulationStart)
            ? <button onClick={() => visit("setup")}>Outside forecast · review dates</button>
            : <button className="primary" onClick={() => visit("cash", (row.answers.date! < settings.simulationStart ? settings.simulationStart : row.answers.date!).slice(0, 7))}>See payment and balances</button>}
          <button data-edit-schedule={row.id} onClick={() => open(row)}>Edit estimate</button>
          {deleting === row.id ? <><button onClick={() => submit(row, "remove")}>Confirm removal of estimate</button>
            <button onClick={() => setDeleting("")}>Keep estimate</button></> : <button onClick={() => setDeleting(row.id)}>Remove estimate</button>}
        </div>
      </details>)}
      {area === "Debt" && fixedLoanPlans(draft).map(plan => <details key={plan.id} className="policy-actions">
        <summary>{referenceLabel(draft, "Liability", plan.answers.loan)} · modeled payment schedule</summary>
        <AnswersSummary draft={draft} request={plan} />
        <EvidenceGap request={plan} />
        {savedProblems(plan)}
        <div className="controls">
          <button onClick={() => open(plan)}>Edit schedule</button>
          <button onClick={() => focusRepair(document.getElementById("debt-report"))}>Go to debt report</button>
          {deleting === plan.id ? <><button onClick={() => submit(plan, "remove")}>Confirm removal of schedule only</button>
            <button onClick={() => setDeleting("")}>Keep schedule</button></> : <button onClick={() => setDeleting(plan.id)}>Remove schedule</button>}
        </div>
      </details>)}
      {area === "Cash" && objectEntries(draft, "Insurance").filter(row => row.insurance_type === "health").map(row => {
        const policy = coverageRequest(draft, String(row.insurance_id));
        return <details className="policy-actions" key={String(row.insurance_id)}><summary>Health policy · {referenceLabel(draft, "Person", row.insured_person_id)} · {String(row.start_date)}</summary>
          <p>{String(row.provider ?? "Provider pending")} · {formatExactMoney(row.premium, "USD")} {String(row.premium_frequency)} · {String(row.start_date)} to {String(row.end_date)} exclusive</p>
          <p>{row.premium_account_id ? referenceLabel(draft, "Account", row.premium_account_id) : "Review payroll evidence"} · confirm coverage with the insurer.</p>
          {policy?.answers.salary && <p>Paycheck · {referenceLabel(draft, "Income", policy.answers.salary)}</p>}
          {policy?.answers.employer && <p>Employer share · {formatExactMoney(policy.answers.employer, "USD")} monthly</p>}
          {policy && <button onClick={() => open(policy, true)}>Edit health policy</button>}
          <button onClick={() => visit("sources")}>Review policy sources</button>
          {policy ? <details><summary>Change or remove this policy</summary>
            <p>Removal takes this policy out of your forecast. It cannot cancel your insurance or reverse a payment.</p>
            {deleting === policy.id ? <div className="controls">
              <button onClick={() => submit(policy, "deletePolicy")}>Confirm removal from plan</button>
              <button onClick={() => setDeleting("")}>Keep policy</button>
            </div> : <button onClick={() => setDeleting(policy.id)}>Remove health policy</button>}
            <p>Move this entry back to a request to edit or remove it. This removes the policy from the forecast and requires a new source check. It cannot cancel coverage with your insurer.</p>
            <button onClick={() => {
              try {
                commit(reopenCoverage(draft, policy.id));
                open(policy);
              } catch (error) { setMessage(""); setFailed(error instanceof Error ? error.message : "Review the policy."); }
            }}>Move policy back to requests</button>
          </details> : <p>Review this policy with its original provider and import the corrected record. This editor preserves imported terms.</p>}
        </details>;
      })}
      {saved.map(row => <details key={row.id} className="saved-request">
        <summary id={"request-" + row.id}>{goals[row.goal][1]} · {row.answers.date} · {requestStatus(row.goal, row.answers)}</summary>
        <AnswersSummary draft={draft} request={row} />
        <EvidenceGap request={row} />
        {savedProblems(row)}
        <p>{impact[row.goal]} Only separate forecast evidence can show a payment.</p>
        <div className="controls">
          <button className="primary" onClick={() => open(row)}>Edit request</button>
          <button onClick={() => visit("sources")}>Review published sources</button>
          {row.answers.date && ((row.answers.start || row.answers.date) < settings.simulationStart || (row.answers.start || row.answers.date) >= settings.simulationEnd)
            ? <button onClick={() => visit("setup")}>Outside forecast · review dates</button>
            : <button onClick={() => visit("cash", (row.answers.start || row.answers.date)?.slice(0, 7))}>Check forecast month</button>}
          <button onClick={() => visit("compare")}>Explore What If</button>
          {deleting === row.id ? <><button onClick={() => submit(row, "remove")}>Confirm removal of request only</button>
            <button onClick={() => setDeleting("")}>Keep request</button></> : <button className="remove-request" onClick={() => setDeleting(row.id)}>Remove request</button>}
        </div>
      </details>)}
    </> : <>
      {scheduled ? <p>{review ? "Review estimate" : "Draft estimate"} · Only confirmed estimates affect the forecast.</p> : loan ? <p>{review ? "Review schedule" : "Draft schedule"} · This estimate cannot authorize a bank payment.</p>
        : editingPolicy ? <p>{review ? "Review policy changes" : "Draft changes"} · Your current policy stays in place until you confirm. A change requires matching insurer records for the forecast.</p>
        : <p>{review ? "Review your request" : "Draft"} · Your answers do not authorize a payment or change forecast amounts.</p>}
      <EvidenceGap request={request} />
      {review ? <>
        <AnswersSummary draft={draft} request={request} />
        <p>{impact[request.goal]} Forecast window {settings.simulationStart} to {settings.simulationEnd} exclusive. Data cutoff {settings.dataCutoff}.</p>
        {!loan && paymentDate && (paymentDate < settings.simulationStart || paymentDate >= settings.simulationEnd) &&
          <LocalFailure site="request-dates" operation={goals[request.goal][1]} problem="Outside this forecast." action="Review dates" repair={() => visit("setup")} />}
      </> : <>
        {request.goal === "draw" && request.answers.account && <p>Opening retirement cash · {formatExactMoney(objectEntries(draft, "Account").find(row => row.account_id === request.answers.account)?.opening_balance, "USD")}. Check available cash before scheduling repeat withdrawals.</p>}
        {request.goal === "workplace" && <p>Choose a 403(b), governmental 457(b), SEP or SIMPLE IRA. For a federal Thrift Savings Plan, choose Other and confirm the plan. Check tax treatment under Additional financial details.</p>}
        {request.goal === "treasury" && <p>Use a taxable brokerage account for Treasury Inflation-Protected Securities (TIPS) or Series EE. Keep the purchase date and cost on the holding.</p>}
        {request.goal === "education" && request.answers.account && <div className="goal-tools">
          {objectEntries(draft, "Investment").filter(row => row.account_id === request.answers.account).map(row =>
            <button key={String(row.investment_id)} onClick={() => edit("Investment", String(row.investment_id))}>Review {objectLabel("Investment", row)}</button>)}
          <button onClick={() => edit("Investment", "", { account_id: request.answers.account! })}>Add a holding to this 529</button>
        </div>}
        {attempted && Object.keys(errors).length > 0 && <div className="repair-summary" role="alert" data-notification="request-summary">
          <strong>Check these answers before continuing</strong>
          <ul>{questions.filter(q => errors[q.key]).map(q => <li key={q.key}>
            <button onClick={() => focusRepair(section.current?.querySelector<HTMLElement>('[data-repair="' + request.goal + "." + q.key + '"]'))}>{q.label} · {errors[q.key]}</button>
          </li>)}</ul>
        </div>}
        {attempted && Object.keys(errors).length > 0 && <FieldLogs errors={questions.filter(q => errors[q.key]).map(q => ({
          target: request.goal + "." + q.key, message: q.label + " · " + errors[q.key],
        }))} />}
        {questions.filter(q => !q.advanced).map(field)}
        {questions.some(q => q.advanced) && <details><summary>Review details</summary>{questions.filter(q => q.advanced).map(field)}</details>}
      </>}
      <div className="controls">
        {review ? <>
          <button className="primary" onClick={() => submit(request, editingPolicy ? "correct" : "save")}>{scheduled ? "Apply to forecast" : loan ? "Confirm current loan and schedule" : editingPolicy ? "Confirm policy changes" : "Confirm request"}</button>
          <button onClick={() => { setReviewed(undefined); focus(); }}>Back</button>
        </> : <button className="primary" onClick={() => {
          if (Object.keys(errors).length) {
            setAttempted(true);
            requestAnimationFrame(() => focusRepair(section.current?.querySelector('[aria-invalid="true"]')));
            return;
          }
          setReviewed(draft); focus();
        }}>{scheduled ? "Review estimate" : loan ? "Review schedule" : editingPolicy ? "Review policy changes" : "Review request"}</button>}
        <button onClick={() => open()}>Cancel</button>
      </div>
      {review && !editingPolicy && request.goal === "coverage" && <details className="policy-actions"><summary>Record an existing policy instead</summary>
        <p>This adds your monthly share to Insurance for the covered person. Employer and paycheck details must come from the insurer and payroll. Without a matching publication, the household forecast will be unavailable.</p>
        <button onClick={() => submit(request, "policy")}>Confirm health policy</button></details>}
    </>}
  </section>;
}
