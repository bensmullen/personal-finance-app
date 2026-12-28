import { useLayoutEffect, useRef, useState } from "react";
import type { PersonalDraft } from "../../src/application/personalMvp.js";
import { ErrorLogs, RecordLinks, comparisonLabel, reviewEvidence, type LogContext } from "./ErrorLogs.js";
import { AnnualRepair, AnnualFilingRepair } from "./FinancialFactEditors.js";
import { groups, type RecoveryAction, type RecoveryIssue } from "./forecastRecovery.js";
import type { LocalUndo } from "./localEdit.js";

type HelpProps = {
  draft: PersonalDraft;
  act: (action: RecoveryAction) => void;
};
function actionLabel(action: RecoveryAction) {
  switch (action.kind) {
    case "assumptions": return action.workplace ? "Review assumptions" : "Review salary overrides";
    case "history": return "Review prior eligibility";
    case "comparison": return "Review comparison";
    case "review": return "Review evidence";
    case "activity":
    case "schedule":
    case "allocation":
    case "entity": return "Fix this";
    case "paycheck": return "Review paycheck";
    case "people": return "Review household";
    case "accounts": return "Review accounts";
    case "setup": return ["simulationStart", "simulationEnd", "plan", "dataCutoff", "asOf"].includes(action.target) ? "Review forecast dates" : "Review setup";
    case "import": return "Review data import";
    case "retry": return "Retry forecast";
    case "mortgage": return "Review mortgage terms";
    case "sources": return "Check provider access";
    case "contributions": return "Review contributions";
    case "funding": return "Review shortfalls";
  }
}
export function RecoveryButton({ action, draft, act, evidence }: HelpProps & { action: RecoveryAction; evidence?: RecoveryIssue["evidence"] }) {
  if (action.kind === "annual") return <AnnualRepair field={action.field} scope={action.scope} />;
  return action.kind === "filing" ? <AnnualFilingRepair draft={draft} personId={action.personId} year={action.year} /> :
    <button type="button" className="calm-action" onClick={event => action.kind === "review" ? reviewEvidence(event.currentTarget,evidence) : act(action)}>{actionLabel(action)}</button>;
}
export function Correction({ issue, draft, act, priority = false }: HelpProps & { issue: RecoveryIssue; priority?: boolean }) {
  return <div className={priority ? "calm-blocker" : "recovery-row"} role={priority ? "alert" : undefined} data-notification="priority-correction" aria-label={priority ? "Priority correction" : undefined}>
    <p><strong>{comparisonLabel(issue.evidence)}{issue.problem}</strong> {issue.remedy}</p>
    {issue.action && <RecoveryButton key={issue.action.kind} draft={draft} act={act} action={issue.action} evidence={issue.evidence} />}
    <RecordLinks draft={draft} act={act} evidence={issue.evidence} />
  </div>;
}

// Keep each annual source, correction link and year in Error Logs. A
// repeating model choice has just one editor and one summary per scope.
export function workplaceSummaries(items: readonly RecoveryIssue[]) {
  const summaries: RecoveryIssue[] = [];
  const changes = new Map<string, { index: number; years: Set<string> }>();
  for (const issue of items) {
    const d = issue.evidence;
    if (d?.category !== "contribution_annual_facts" || !d.taxYear || !d.allocationId || !d.personId || !d.sponsorId ||
        !["ROTH_FEATURE_UNAVAILABLE","ROTH_FEATURE_REQUIRED","PLAN_COMPENSATION_REQUIRED"].includes(d.requirement ?? "")) {
      summaries.push(issue);
      continue;
    }
    const key = JSON.stringify([d.comparisonRunId,d.comparisonLeg,d.scenarioId,d.personId,d.sponsorId,d.incomeId,
      d.accountId,d.positionId,d.allocationId,d.requirement,issue.action.kind]);
    const prior = changes.get(key);
    if (!prior) {
      changes.set(key, { index: summaries.length, years: new Set([d.taxYear]) });
      summaries.push(issue);
    } else prior.years.add(d.taxYear);
  }
  for (const { index, years } of changes.values()) if (years.size > 1) {
    const first = summaries[index]!;
    summaries[index] = { ...first, remedy: first.remedy + " Affects " + years.size + " years. See Error Logs for each year." };
  }
  return summaries;
}

export function ForecastHelp({ draft, act, items, stale, blocked, pending, undo, feedback, technical, back, context }: HelpProps & {
  items: readonly RecoveryIssue[];
  context: LogContext;
  stale: boolean;
  blocked: boolean;
  pending: boolean;
  undo: LocalUndo | undefined;
  feedback: string;
  technical: string | undefined;
  back: (() => void) | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  const [limit, setLimit] = useState(10);
  // A committed correction invalidates the old list. Cancelling a drawer
  // preserves the draft, its disclosure and the original keyboard target.
  const close = () => { setExpanded(false); setLimit(10); };
  useLayoutEffect(close, [draft]);
  const visible = workplaceSummaries(items);
  const first = visible[0];
  const open = expanded && !!first;
  const list = useRef<HTMLElement>(null);
  // Focus when the disclosure is committed. A deferred callback can steal
  // focus from someone who has already moved to the first correction.
  useLayoutEffect(() => {
    if (open) list.current?.focus();
  }, [open]);
  const partial = !blocked && !pending && first;
  const title = blocked ? "Forecast needs attention" : pending ? "Updating forecast" : first ? "Partial forecast" : "";
  return <>
    <div className="forecast-tools">
    <div id="forecast-help" tabIndex={-1} className={'forecast-help' + (blocked ? ' attention' : '')} aria-label="Forecast recovery" role="region">
      <span role="status" data-notification="recovery-state" aria-atomic="true"><strong>{title}</strong>{stale && <span>Out of date — not current</span>}
        {partial && !open && <span className="partial-reason">{partial.problem} {partial.remedy}</span>}
      </span>
      {partial && !open && partial.action && <RecoveryButton draft={draft} act={act} action={partial.action} evidence={partial.evidence} />}
      {partial && !open && <RecordLinks draft={draft} act={act} evidence={partial.evidence} />}
      {first && <button type="button" aria-expanded={open} aria-controls="forecast-issues" onClick={() => {
        if (open) close();
        else setExpanded(true);
      }}>{open ? "Hide issues" : visible.length === 1 ? "Review 1 issue" : "See all " + visible.length + " issues"}</button>}
      {back && <button type="button" onClick={back}>Back to forecast</button>}
      {partial && !open && <ErrorLogs draft={draft} act={act} items={items} context={context} />}
    </div>
    {undo && <div className="forecast-undo"><button type="button" onClick={undo.restore} aria-describedby="undo-summary">Undo last local edit</button>
      <span id="undo-summary">Revert {undo.summary}.</span></div>}
    </div>
    <section ref={list} id="forecast-issues" tabIndex={-1} hidden={!open} aria-label="All forecast issues">
      {open && <>
        {groups.map(group => {
          const rows = visible.slice(0, limit).filter(item => item.group === group);
          return rows.length ? <section key={group}><h3>{group}</h3>
            {rows.map((issue, index) => <Correction key={issue.key ?? index} draft={draft} issue={issue} act={act} />)}
          </section> : null;
        })}
        {visible.length > limit && <button className="secondary" onClick={() => setLimit(count => count + 10)}>Show more issues</button>}
        <details><summary>Technical recovery details</summary>
          <p>{technical}</p>
          {items.slice(0, limit).map(({ evidence }, index) => evidence && <p key={index}>
            {[evidence.code, evidence.category, evidence.taxYear, evidence.jurisdiction, evidence.fieldPath].filter(Boolean).join(" · ")}
          </p>)}
          <p>Full calculation diagnostics are in Forecast details under Status &amp; Actions.</p>
        </details>
        <ErrorLogs draft={draft} act={act} items={items} context={context} />
      </>}
    </section>
    <div role="status" data-notification="undo-result" className="undo-feedback">{feedback}</div>
  </>;
}
