import { createContext, useId, useLayoutEffect, useRef, useState } from "react";
import { resolveAnnualFinancialFact, annualFieldOwners } from "../../src/application/financialFacts.js";
import { financialField } from "./fieldContract.js";
import type { PersonalDraft } from "../../src/application/personalMvp.js";
import type { DisplayDiagnostic } from "../entityPresentation.js";
import { diagnosticTargets, type DiagnosticTarget } from "./diagnosticTargets.js";
import { diagnosticIdentity, type RecoveryAction, type RecoveryIssue } from "./forecastRecovery.js";
import { AnnualRepair, AnnualFilingRepair } from "./FinancialFactEditors.js";

type Navigation = { draft: PersonalDraft; act: (action: RecoveryAction) => void };
export const RecoveryNavigation = createContext<Navigation["act"] | undefined>(undefined);
export function RecordLink({ target, act }: Pick<Navigation,"act"> & { target: DiagnosticTarget }) {
  if (target.type === "Unresolved reference") return <span>{target.label}. <button type="button" onClick={() => act({ kind: "import" })}>Reconcile records</button></span>;
  if (target.objectType) return <button type="button" onClick={() => act({ kind: "entity", target })}>{target.label}</button>;
  return <details><summary>{target.label}</summary><span>{target.description}. Read-only here.</span>
    <details><summary>Record identifier</summary><code>{target.id}</code></details></details>;
}
export function RecordLinks({ draft, act, evidence, expanded = false }: Navigation & { evidence?: DisplayDiagnostic | undefined; expanded?: boolean }) {
  if (!evidence) return null;
  const targets = diagnosticTargets(draft, evidence);
  if (!targets.length) return null;
  const links = <div className="record-links" role="group" aria-label="Affected records">{targets.map(target =>
    target.id === evidence.allocationId && targets.some(t => t.id === evidence.positionId && t.type === "Investment")
      && target.type === "PrimitiveInstance" && target.policy && evidence.positionId ?
      <button key={target.id} type="button" onClick={() => act(target.policy === "historical"
        ? { kind:"history", id:target.id }
        : { kind: "allocation", investmentId: evidence.positionId!, field: target.policy === "payroll" ? "payrollDestination" : "purchaseAmount" })}>
        {target.label}{evidence.sponsorId && " · " + evidence.sponsorId}</button>
      : <RecordLink key={target.id} target={target} act={act} />)}</div>;
  return expanded ? links :
    <details className="record-group"><summary>{targets.length} affected {targets.length === 1 ? "record" : "records"}</summary>{links}</details>;
}

export type LogContext = {
  request?: number | undefined; run?: string | undefined; status?: string | undefined;
  start?: string; end?: string; cutoff?: string; stale?: boolean; operation?: string;
};
const token = (text?: string) => text && /^[A-Za-z0-9_.:/-]{1,100}$/.test(text) ? text : undefined;
export function comparisonLabel(d?:DisplayDiagnostic) {
  return d?.comparisonLeg === undefined ? "" : d.comparisonLeg === 0 ? "Current plan · " : "Alternative " + d.comparisonLeg + " · ";
}
export function TechnicalFields({ evidence: d }: { evidence: DisplayDiagnostic }) {
  return <span className="technical-fields"><code>{[d.code, d.comparisonRunId, d.scenarioId, d.category, d.entityType, d.fieldPath, d.ruleKind, d.requirement, d.entityId, d.ruleId, d.method, d.operationId, d.fundingId, d.allocationId, d.personId, d.incomeId, d.accountId, d.positionId, d.householdId,
    ...(d.relatedIds ?? []), ...(d.affectedOutputs ?? [])].map(token).filter(Boolean).join(" · ")}</code></span>;
}
function AnnualEvidence({ draft, act, action }: Navigation & { action: Extract<RecoveryAction, {kind:"annual"}> }) {
  const { field, scope } = action;
  const resolved = resolveAnnualFinancialFact(draft,field,scope);
  return <>
    <p>{financialField(annualFieldOwners[field].fieldKey).label} · {resolved.status.replaceAll("_"," ")} · {scope.taxYear}</p>
    {resolved.sources.length === 0 && <p>No confirmed source for this annual fact.</p>}
    {resolved.sources.map((source,index) => <div key={index}>
      <p>{source.label} · {source.provenance.replaceAll("_"," ")}</p>
      <RecordLinks draft={draft} act={act} evidence={{entityId: source.id}} expanded />
    </div>)}
    <AnnualRepair field={field} scope={scope} />
  </>;
}
// The invoking control can be in a status summary while its logs are in
// a closed disclosure. Never cross from one run's container to another.
export function reviewEvidence(control: HTMLButtonElement, evidence?: DisplayDiagnostic) {
  const owner = control.closest('.capability, .priority-pane, .forecast-help, #forecast-issues, .forecast-status, [data-notification="forecast-cutoff"]');
  const trigger = owner?.querySelector<HTMLButtonElement>(".error-log > button");
  if (!trigger) return;
  for (let node: HTMLElement | null = trigger; node; node = node.parentElement)
    if (node instanceof HTMLDetailsElement) node.open = true;
  trigger.dispatchEvent(new CustomEvent("review-evidence", { detail: { evidence, control } }));
}
export function ErrorLogs({ items, draft, act, context = {} }: Navigation & { items: readonly RecoveryIssue[]; context?: LogContext }) {
  const [open, setOpen] = useState(false);
  const [limit, setLimit] = useState(10);
  const id = useId(), button = useRef<HTMLButtonElement>(null), panel = useRef<HTMLElement>(null);
  const origin = useRef<HTMLButtonElement | null>(null);
  const [selected,setSelected] = useState<number>();
  useLayoutEffect(() => {
    const trigger = button.current;
    if (!trigger) return;
    const review = (event: Event) => {
      const { evidence, control } = (event as CustomEvent).detail;
      const index = items.findIndex(row => row.evidence === evidence || evidence && row.evidence && diagnosticIdentity(row.evidence) === diagnosticIdentity(evidence));
      if (index < 0 && evidence) return;
      origin.current = control;
      setLimit(size => Math.max(size,index+1));
      setSelected(index);
      setOpen(true);
    };
    trigger.addEventListener("review-evidence",review);
    return () => trigger.removeEventListener("review-evidence",review);
  }, [items]);
  useLayoutEffect(() => {
    if (open) (panel.current?.querySelector<HTMLElement>('[data-selected="true"]') ?? panel.current)?.focus();
  }, [open,selected]);
  useLayoutEffect(() => { setOpen(false); setSelected(undefined); origin.current = null; setLimit(10); }, [draft, context.request]);
  const close = () => {
    setOpen(false);
    setSelected(undefined);
    (origin.current?.isConnected ? origin.current : button.current)?.focus();
    origin.current = null;
  };
  if (!items.length) return null;
  return <div className="error-log">
    <button type="button" ref={button} aria-expanded={open} aria-controls={id} onClick={() => open ? close() : setOpen(true)}>Error Logs</button>
    {open && <section id={id} ref={panel} tabIndex={-1} aria-label="Error investigation" onKeyDown={event => {
      if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); close(); }
    }}>
      <button type="button" onClick={close}>Close logs</button>
      <h3>{context.operation ?? "Household forecast"} · {context.status ?? "Current inputs"}</h3>
      {context.start && <p>{context.start} to {context.end} (exclusive) · Data cutoff {context.cutoff || "not identified"}</p>}
      {context.stale && <p>Retained results are out of date. These issues apply to the current request.</p>}
      <details><summary>Request identifiers</summary>Request {context.request ?? "not submitted"} · Submitted run <code>{token(context.run) ?? "not identified"}</code></details>
      {items.slice(0,limit).map(({ evidence: d, action, problem, remedy, group, key }, index) =>
        <article key={key ?? index} tabIndex={-1} data-selected={index === selected}>
          <h4>{comparisonLabel(d)}{problem}</h4>
          <p>{group} · {d?.operation ?? d?.entityType ?? context.operation ?? "Forecast setup"} {d?.at?.slice(0,10)}</p>
          {d?.operation === "Saved model validation" && <p>{d.entityType} {d.recordIndex === undefined ? "" : "record " + (d.recordIndex+1)} · {d.requirement}</p>}
          <p>{remedy}</p>
          <p>Rule or fact · {d?.ruleKind?.replaceAll("_"," ") ?? d?.category?.replaceAll("_"," ") ?? d?.fieldPath?.replaceAll("_"," ") ?? (action?.kind === "setup" ? action.target : "not identified")}
            {d?.taxYear && " · " + d.taxYear}{d?.jurisdiction && " · " + d.jurisdiction}</p>
          {d?.effectiveFrom && <p>Effective {d.effectiveFrom} to {d.effectiveUntil} (exclusive)</p>}
          <p>Source · {d?.sponsorId ?? (d?.ruleId ? "Calculation rule" : d?.entityId ? "Referenced record" : "not identified")}
            {d?.factsYear && " · Facts for " + d.factsYear}{d?.category === "contribution_annual_facts" && " · Annual eligibility unverified, contribution skipped"}</p>
          {action?.kind === "annual" && <AnnualEvidence action={action} act={act} draft={draft} />}
          {action?.kind === "filing" && <AnnualFilingRepair draft={draft} personId={action.personId} year={action.year} />}
          <RecordLinks draft={draft} act={act} evidence={d} expanded />
          {d && <details><summary>Technical evidence</summary><TechnicalFields evidence={d} /></details>}
        </article>)}
      {items.length > limit && <button type="button" onClick={() => setLimit(limit + 10)}>Show more log entries</button>}
    </section>}
  </div>;
}
