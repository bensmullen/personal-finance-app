import { canonicalJson, digest, reservationDisposition } from '../contracts.mjs';
import { requireResource, resourceAttest, resourceRef, resourceTime } from '../resources.mjs';
import { exactFields } from './bootstrap-host.mjs';
import { reviewHookPreparedForAdmission } from './supervised-handoff.mjs';

const same = (left, right) => digest(left) === digest(right);
const identityFields = ['repository', 'goal_issue', 'goal_revision', 'goal_control_digest',
  'task_issue', 'task_revision', 'lineage_id'];

function requireInitial(request) {
  requireResource(request.mode === 'new' && request.expected_head === null, 'STAGED_ADMISSION_INITIAL_ONLY');
}

function reviewReservation(authority, reference, runtime, expires, resources) {
  const { request, intent, gate, verify, now, live } = authority;
  resourceRef(reference);
  const run = resources.lookup(reference.id);
  const { reservation } = run;
  requireResource(reservation.id === reference.id && digest(reservation) === reference.digest
    && identityFields.every((key) => reservation[key] === request[key])
    && reservation.risk === live.census.risk
    && same(reservation.runtime_profile_ref, runtime.resource_profile), 'STAGED_ADMISSION_RESERVATION_BINDING');
  requireResource(run.status === 'reserved' && run.native_run_id === null
    && reservationDisposition(reservation, { now, verify }) === 'eligible_for_admission'
    && reservation.estimated_ceiling > 0 && reservation.max_admitted_model_calls > 0
    && reservation.limits.cleanup_reserve > 0 && resourceTime(now) < expires
    && expires <= Math.min(resourceTime(request.expires_at), resourceTime(reservation.expires_at),
      resourceTime(reservation.limits.execution_deadline)), 'STAGED_ADMISSION_RESERVATION');
  // The independent verifier must resolve the actual GF-05 record and current
  // capacity under this gate. Its lookup projection does not prove operation,
  // attempt, fence, or the authorization connecting it to this exact request.
  resourceAttest(verify, 'staged_reserved_initial_implementation',
    { request, request_digest: intent.request_digest, run, runtime, gate, now });
}

function reviewBarrier(authority, reference, binding, phase, host, session = null, stage = null) {
  const { request, gate, now, verify } = authority;
  resourceRef(reference);
  const read = host.readBarrier(JSON.parse(canonicalJson(reference)));
  const witness = exactFields(JSON.parse(canonicalJson(read)), ['schema', 'id', 'phase', 'status', 'scope',
    'no_model_egress', 'no_repository_write', 'policy', 'binding_digest', 'issued_at', 'expires_at',
    'session', 'turn', 'process_tree', 'stage'], 'STAGED_BARRIER_FIELDS');
  resourceRef(witness.policy);
  const issued = resourceTime(witness.issued_at);
  const expires = resourceTime(witness.expires_at);
  requireResource(witness.schema === 'PFM_EXTERNAL_ADMISSION_BARRIER_V1' && witness.id === reference.id
    && digest(witness) === reference.digest && witness.phase === phase && witness.status === 'enforced'
    && witness.scope === 'native-processes-and-descendants'
    && witness.no_model_egress === true && witness.no_repository_write === true
    && witness.binding_digest === digest(binding)
    && issued <= resourceTime(now) && resourceTime(now) < expires && expires - issued <= 120_000,
  'STAGED_BARRIER_BINDING');
  if (phase === 'live') {
    resourceRef(witness.process_tree);
    requireResource(witness.session === session.session && witness.turn === session.turn
      && same(witness.stage, stage), 'STAGED_BARRIER_SESSION');
  } else {
    requireResource(witness.session === null && witness.turn === null && witness.process_tree === null
      && witness.stage === null, 'STAGED_BARRIER_PROSPECTIVE');
  }
  resourceAttest(verify, phase === 'live' ? 'staged_live_external_barrier' : 'staged_prospective_external_barrier',
    { request, reference, binding, witness, gate, now });
  return witness;
}

// Installed, read-only ports. This adapter has no transport or effect port.
export function createStagedLocalAdmission({ supervisor, runner, resources, host }) {
  function current(authority, input, expectedRuntime) {
    const { request, intent } = authority;
    requireInitial(request);
    const runtime = runner.inspectStagedRuntime();
    requireResource(expectedRuntime === undefined || runtime.runtime_digest === expectedRuntime,
      'STAGED_ADMISSION_RUNTIME_CHANGED');
    reviewReservation(authority, input.reservation, runtime, resourceTime(input.expires_at), resources);
    const binding = { request_digest: intent.request_digest, git_ready: intent.evidence,
      reservation: input.reservation, runtime, expires_at: input.expires_at };
    const prospective = reviewBarrier(authority, input.barrier, binding, 'prospective', host);
    requireResource(resourceTime(input.expires_at) <= resourceTime(prospective.expires_at), 'STAGED_BARRIER_WINDOW');
    return { runtime, binding, prospective };
  }

  return Object.freeze({
    arm(raw, input) {
      const fields = exactFields(input, ['surface', 'attempt', 'reservation', 'barrier', 'expires_at'],
        'STAGED_ADMISSION_FIELDS');
      requireResource(fields.surface === 'local' && fields.attempt === 'initial', 'STAGED_ADMISSION_INITIAL_ONLY');
      return supervisor.withFreshHandoff(raw, 'handoff', (authority) => {
        requireInitial(authority.request);
        requireResource(authority.observed.workspace.receipt.status === 'absent', 'STAGED_ADMISSION_INITIAL_RECEIPT');
        const { runtime } = current(authority, fields);
        const stage = authority.armStage({ reservation: fields.reservation, runtime_digest: runtime.runtime_digest,
          barrier: fields.barrier, expires_at: fields.expires_at });
        return { status: 'STAGED_INTENT_RECORDED', reference: stage.reference };
      });
    },
    review(raw, handoff, target, prepared, input) {
      const { reference, grant } = exactFields(input, ['reference', 'grant'], 'STAGED_REVIEW_FIELDS');
      resourceRef(reference);
      resourceRef(grant);
      return reviewHookPreparedForAdmission(raw, supervisor, handoff, target, prepared, host, (hook, authority, session) => {
        const { request, intent, observed, verify, gate, now } = authority;
        const stage = authority.observeStage();
        requireResource(stage?.status === 'unresolved' && same(stage.reference, reference)
          && stage.binding.request_digest === intent.request_digest && same(stage.binding.git_ready, intent.evidence),
        'STAGED_ADMISSION_INTENT');
        const { runtime, binding, prospective } = current(authority, stage.binding, stage.binding.runtime_digest);
        const live = reviewBarrier(authority, session.barrier, binding, 'live', host, session, reference);
        requireResource(same(live.policy, prospective.policy)
          && resourceTime(live.issued_at) >= resourceTime(prospective.issued_at), 'STAGED_BARRIER_POLICY_CHANGED');
        const review = runner.reviewStagedInitial({ task_issue: request.task_issue, grant },
          { hook, runtime_digest: runtime.runtime_digest, reservation: stage.binding.reservation, resource: request.resource,
            task_revision: request.task_revision, lineage_id: request.lineage_id });
        const result = { schema: 'PFM_STAGED_ADMISSION_REVIEW_V1', status: 'NON_RELEASING',
          stage: reference, barrier: session.barrier, receipt_digest: hook.receipt_digest, ...review };
        resourceAttest(verify, 'staged_composition_current',
          { request, result, stage, session, process_tree: live.process_tree, observed, gate, now });
        const expiry = Math.min(resourceTime(stage.binding.expires_at), resourceTime(live.expires_at),
          resourceTime(review.deadline));
        authority.requireCurrentUntil(new Date(expiry).toISOString());
        return result;
      });
    },
  });
}
