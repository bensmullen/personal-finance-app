# JG Sandbox — Jacquelyn's product research workspace

**Status:** non-normative, proposal-only workspace. **Owner:** Jacquelyn (financial-planning / user-research contributor). **Product decision authority:** the Personal Finance App PM. **Created:** 2026-11-30.

This is a deliberately isolated area of the **public** Personal Finance App repository for sanitized financial-planning research, UX observations, competitive research, and private-alpha preparation. It is **not** a second roadmap, canonical specification, implementation queue, Codex worktree, or permission boundary enforced by GitHub.

## Read versus write boundaries

- **Read:** Jacquelyn's ChatGPT project may inspect relevant repository files, issues, PRs, CI, and existing alpha/financial documents to learn the live product state. The canonical source hierarchy and root `AGENTS.md` always prevail.
- **Write:** The Jacquelyn project may propose or update *only* files whose complete repository path begins with `JG Sandbox/`, on an isolated `agent/jg-...` branch and through a reviewable pull request, following an explicit request. No direct changes to `main` and no merge without PM approval.
- **Not authorized:** Changes to application or test code, `docs/`, `AGENTS.md`, `.github/`, `.codex/`, CI, canonical financial semantics, milestones, roadmap, task issues or comments, labels, assignees, and other contributors' branches/PRs. Do not start Codex or create/edit `PFM_TASK_V3` tasks.
- **Escalation:** If research suggests changing an authoritative artifact, summarize the evidence and proposed decision within this sandbox; the PM's engineering project owns reconciliation, approval, issue contracts, and implementation.
- **Access limitation:** These are **operating instructions, not technical path permissions**. The same ChatGPT/GitHub account may still possess broader repository credentials. Do not represent this folder as an enforced security sandbox.

## Contents

- [PROJECT_INSTRUCTIONS.md](PROJECT_INSTRUCTIONS.md): text to paste into Jacquelyn's separate ChatGPT project instructions.
- [ROADMAP.md](ROADMAP.md): prioritized contribution plan and initial deliverables.
- [START_HERE.md](START_HERE.md): first-chat handoff prompt.
- [REVIEW_QUEUE.md](REVIEW_QUEUE.md): concise intake of research findings awaiting PM decisions.
- Later research may live under `JG Sandbox/research/`, separated by journey, UX, finance, competition, or alpha topic.

## Publication and privacy

Every file and PR in this repository is publicly visible. Use fictional/synthetic examples, generic participant descriptions, and anonymized summaries only. Never commit real personal financial data, identifying research records, raw interviews, screenshots showing private information, credentials, or confidential business information. Keep such material in approved private storage with appropriate access and consent. Do not put private information into PR discussions or issue comments either.

## Handoff to engineering

A finding becomes implementation input **only after PM review**. Jacquelyn records an evidence-backed proposal in [REVIEW_QUEUE.md](REVIEW_QUEUE.md); the PM may accept, defer, reject, or request investigation and then reconcile approved work with existing canonical specs and GitHub issues. Sandbox approval does not itself authorize implementation.
