import type { SpawnSyncReturns } from 'node:child_process';

export interface RuntimePins {
  root: string;
  target: string;
  manifest_sha256: string;
  members: Record<string, string>;
}
export interface PriorOwner {
  stopped: boolean;
  published_head: string;
  local_head: string;
  receipt_sha256: string;
  owner: string | null;
  authorization_id: string | null;
  contract_identity: string | null;
}
export interface OperatorRequest {
  issue: number;
  body_sha256: string;
  branch: string;
  main: string;
  source: string;
  source_roots: string[];
  target: string | null;
  mode: 'new' | 'resume';
  head: string | null;
  prior_base: string | null;
  prior_owner: PriorOwner | null;
  cli: string;
  cli_version: string;
  cli_sha256: string;
  runtime: RuntimePins;
  git: string;
  bash: string;
  python: string;
  gh: string;
}
export interface OperatorFixture {
  request: OperatorRequest & { target: string };
  checkout: string;
  remote: string;
  git: string;
  realGit: string;
  bash: string;
  python: string;
  node: string;
  main: string;
  body: string;
  bodyPath: string;
  blockers: string;
  capture: string;
  run(cwd: string, ...args: string[]): string;
  invoke(changes?: Partial<OperatorRequest>, launch?: boolean, confirmed?: boolean,
    injectedEnv?: Record<string, string>, terminalKind?: 'controlling' | 'pipe' | 'noncontrolling' | 'background' | 'stderr-pipe'): SpawnSyncReturns<string>;
  published(): { mode: 'resume'; head: string; prior_owner: PriorOwner };
  issue(changes: Record<string, unknown>): void;
  changeIssueOnRead(number: number): void;
  moveRemoteOnRead(number: number, head: string): void;
  changeHistoryOnFetch(path: string): void;
  cliScript(tail?: string, hooks?: boolean, stage?: 'prepared' | 'active' | 'closed'): void;
  hook(event: string, fields?: Record<string, unknown>): {
    hookSpecificOutput: { additionalContext: string };
    decision?: string;
    continue?: boolean;
  };
}
export function operatorHost(parent: string): OperatorFixture;
export function digest(bytes: string | Uint8Array): string;
