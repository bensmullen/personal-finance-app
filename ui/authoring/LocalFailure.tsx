import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

/** Keep local failures beside the unsaved editor. No snapshots of draft data,
 * file contents, exception objects or financial evidence enter this view. */
export function LocalFailure({ site, operation, problem, action, repair, reference, descriptionId, children }: {
  site: string; operation: string; problem: string; action: string; repair: (button: HTMLButtonElement) => void;
  reference?: string | undefined; descriptionId?: string; children?: ReactNode;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLElement>(null), opener = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { if (open) panel.current?.focus(); }, [open]);
  const close = () => { setOpen(false); opener.current?.focus(); };
  return <div className="local-failure" data-error-site={site}>
    <div role="alert" data-notification="inline-repair" className="recovery-row">
      <p><strong>{operation}</strong> · <span id={descriptionId}>{problem}</span></p>
      <button type="button" className="calm-action" onClick={event => repair(event.currentTarget)}>{action}</button>
      {children}
    </div>
    <div className="error-log">
      <button type="button" ref={opener} aria-expanded={open} aria-controls={id} onClick={() => open ? close() : setOpen(true)}>Error Logs</button>
      {open && <section tabIndex={-1} ref={panel} id={id} aria-label={operation + " investigation"} onKeyDown={event => {
        if (event.key === "Escape") { event.stopPropagation(); event.preventDefault(); close(); }
      }}>
        <button type="button" onClick={close}>Close logs</button>
        <h4>{operation}</h4><p>{problem}</p><p>Next step · {action}</p>{children}
        <details><summary>Technical evidence</summary><code>{site}{reference && " · " + reference}</code></details>
      </section>}
    </div>
  </div>;
}

/** Scope queries to the editor which raised the failure. The same field may
 * also appear in another plan, policy, or a background page under a drawer. */
export function EditorFailure({ site, operation, problem, action, selector, reference, children }: {
  site: string; operation: string; problem: string; action: string; selector?: string; reference?: string | undefined; children?: ReactNode;
}) {
  return <LocalFailure site={site} operation={operation} problem={problem} action={action} reference={reference}
    repair={button => {
      const editor = button.closest('form, section, [role="dialog"], fieldset') ?? button.parentElement;
      const target = editor?.querySelector<HTMLElement>(selector ?? '[aria-invalid="true"]')
        ?? editor?.querySelector<HTMLElement>("input:enabled:not([readonly]),select:enabled");
      if (!target) return;
      for (let parent = target.parentElement; parent; parent = parent.parentElement)
        if (parent instanceof HTMLDetailsElement) parent.open = true;
      target.focus();
      target.scrollIntoView({ block: "center" });
    }}>{children}</LocalFailure>;
}
