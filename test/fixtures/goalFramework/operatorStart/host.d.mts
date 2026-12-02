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
export interface LaunchProfile {
  model: string;
  model_reasoning_effort: string;
  approvals_reviewer: string;
  sandbox: string;
  approval_policy: string;
  no_daemon: boolean;
  config_blob: string;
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
  profile: LaunchProfile;
  git: string;
  bash: string;
  python: string;
  gh: string;
}
type OperatorRequestChanges = Omit<Partial<OperatorRequest>, 'profile'> & {
  profile?: Partial<LaunchProfile> | undefined;
};
type EmptyHookResponse = Record<string, never>;
type HookOutput<T> = { hookSpecificOutput: T };
type HookBlock = { decision: 'block'; reason: string };
type HookHalt = { continue: false; stopReason: string; systemMessage: string };
type HookResponses = {
  SessionStart: EmptyHookResponse | HookHalt | ({ continue: true } & HookOutput<{
    hookEventName: 'SessionStart'; additionalContext: string;
  }>);
  UserPromptSubmit: EmptyHookResponse | HookBlock | HookHalt | HookOutput<{
    hookEventName: 'UserPromptSubmit'; additionalContext: string;
  }>;
  PreToolUse: EmptyHookResponse | HookOutput<{
    hookEventName: 'PreToolUse'; permissionDecision: 'deny'; permissionDecisionReason: string;
  }>;
  PermissionRequest: EmptyHookResponse | HookOutput<{
    hookEventName: 'PermissionRequest'; decision: { behavior: 'allow' } | { behavior: 'deny'; message: string };
  }>;
  PostToolUse: EmptyHookResponse | HookHalt;
  Stop: EmptyHookResponse | HookBlock | HookHalt | { continue: true };
};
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
  deliveries: string;
  run(cwd: string, ...args: string[]): string;
  invoke(changes?: OperatorRequestChanges, launch?: boolean, confirmed?: boolean,
    injectedEnv?: Record<string, string>, terminalKind?: 'controlling' | 'pipe' | 'noncontrolling' | 'background' | 'stderr-pipe'): SpawnSyncReturns<string>;
  published(): { mode: 'resume'; head: string; prior_owner: PriorOwner };
  issue(changes: Record<string, unknown>): void;
  changeIssueOnRead(number: number): void;
  moveRemoteOnRead(number: number, head: string): void;
  changeHistoryOnFetch(path: string): void;
  cliScript(tail?: string, hooks?: boolean, stage?: 'prepared' | 'active' | 'closed' | 'no-write'): void;
  hook<Event extends keyof HookResponses>(event: Event, fields?: Record<string, unknown>): HookResponses[Event];
}
export function operatorHost(parent: string): OperatorFixture;
export function digest(bytes: string | Uint8Array): string;
