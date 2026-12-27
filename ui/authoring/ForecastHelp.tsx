import { useState } from "react";
import type { PersonalDraft } from "../../src/application/personalMvp.js";
import { AnnualFilingRepair } from "./FinancialFactEditors.js";
import { groups, type RecoveryAction, type RecoveryIssue } from "./forecastRecovery.js";
import type { LocalUndo } from "./localEdit.js";

type HelpProps = {
  draft: PersonalDraft;
  act: (action: RecoveryAction) => void;
};
function actionLabel(action: RecoveryAction) {
  switch (action.kind) {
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
export function Correction({ issue, draft, act, priority = false }: HelpProps & { issue: RecoveryIssue; priority?: boolean }) {
  const { action } = issue;
  return <div className={priority ? "calm-blocker" : "recovery-row"} role={priority ? "alert" : undefined} aria-label={priority ? "Priority correction" : undefined}>
    <p><strong>{issue.problem}</strong> {issue.remedy}</p>
    {action && (action.kind === "filing" ? <AnnualFilingRepair draft={draft} personId={action.personId} year={action.year} /> :
      <button type="button" className="calm-action" onClick={() => act(action)}>{actionLabel(action)}</button>)}
  </div>;
}

export function ForecastHelp({ draft, act, items, stale, blocked, pending, undo, feedback, technical, back }: HelpProps & {
  items: readonly RecoveryIssue[];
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
  const first = items[0];
  const open = expanded && !!first;
  const attention = blocked || first?.group === groups[0];
  const title = attention ? "Forecast needs attention" : pending ? "Updating forecast" : first ? "Partial forecast" : "";
  const close = () => { setExpanded(false); setLimit(10); };
  return <>
    <div id="forecast-help" tabIndex={-1} className={'forecast-help' + (attention ? ' attention' : '')} aria-label="Forecast recovery" role="region">
      <span role="status" aria-atomic="true"><strong>{title}</strong>{stale && <span>Out of date — not current</span>}</span>
      {first && <button type="button" aria-expanded={open} aria-controls="forecast-issues" onClick={() => {
        if (open) close();
        else {
          setExpanded(true);
          requestAnimationFrame(() => document.getElementById("forecast-issues")?.focus());
        }
      }}>{open ? "Hide issues" : "See all " + items.length + (items.length === 1 ? " issue" : " issues")}</button>}
      {back && <button type="button" onClick={back}>Back to forecast</button>}
    </div>
    <section id="forecast-issues" tabIndex={-1} hidden={!open} aria-label="All forecast issues">
      {open && <>
        {groups.map(group => {
          const rows = items.slice(0, limit).filter(item => item.group === group);
          return rows.length ? <section key={group}><h3>{group}</h3>
            {rows.map((issue, index) => <Correction key={index} draft={draft} issue={issue} act={action => { if (action.kind !== "entity") close(); act(action); }} />)}
          </section> : null;
        })}
        {items.length > limit && <button className="secondary" onClick={() => setLimit(count => count + 10)}>Show more issues</button>}
        <details><summary>Technical recovery details</summary>
          <p>{technical}</p>
          {items.slice(0, limit).map(({ evidence }, index) => evidence && <p key={index}>
            {[evidence.code, evidence.category, evidence.taxYear, evidence.jurisdiction, evidence.fieldPath].filter(Boolean).join(" · ")}
          </p>)}
          <p>Full calculation diagnostics are in Forecast details under Status &amp; Actions.</p>
        </details>
      </>}
    </section>
    {undo && <div className="forecast-undo"><button type="button" onClick={undo.restore}>Undo last local edit</button>
      <span>Revert {undo.summary}. Only this session changes.</span></div>}
    <div role="status" className="undo-feedback">{feedback}</div>
  </>;
}
