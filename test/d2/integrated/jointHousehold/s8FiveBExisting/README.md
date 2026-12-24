# S8-5B evidence on merged capabilities

This directory is scoped to #470. The baseline for the source audit is
`647c320527433ab764d42e9139a05533beb29ed6`.

## C2 session readiness

| Boundary | Reproducible source location at the audit baseline | Result |
| --- | --- | --- |
| Ordinary setup | `ui/PersonalFinanceApp.tsx:1104–1124`, the `setHouseholdExecution` callback for forecast setup | The session stores dated settings, cash and investment owners, profiles, retirement bindings and optional contention policy. It supplies no `benefitSources.mixedMedicare`. |
| Request producer | `ui/forecast/useInteractiveForecast.ts:60–76`, `effectiveConfiguration` and the baseline submission | The hook combines that configuration with session settings, calls `createHouseholdForecastRequest`, and forwards the resulting request. Neither the descriptor inventory nor a route-scope reference is constructed here. |
| Compiler and selection | `src/application/householdProjection.ts:146–148, 315–335`, `createHouseholdForecastRequest` and `forecastExecutable` | Explicit `benefitSources` passes through to the compiler. `createMixedMedicareRouteParticipant` is reached only for an explicit `mixedMedicare` selection. |
| Opt-in cold worker | `test/d2/integrated/medicareRoutes/mixedPortableWorker.ts:22–74, 103–120` | A separate test process authors originals, installs the publishers and publishes the run's month inventory before restoring the transported evidence. This is an opt-in composition test. |

Ordinary C2 selection, worker execution and final release remain **UNPROVEN /
MISSING PRODUCTION INTEGRATION**. Final #149 must supply the normal descriptor
and source composition, bind the real worker's final release and retain the
mixed-route cases in final S8-5B. #120 owns uncoached normal-session UAT.
The other merged source APIs can be tested with an explicit caller selection
at the production application/worker boundary. Such a test establishes only
the entry point and release it actually invokes.
