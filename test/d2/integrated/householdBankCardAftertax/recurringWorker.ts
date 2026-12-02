import { readFileSync } from "node:fs";
import { replayHouseholdForecastWindow } from "../../../../src/simulation/householdExecution.js";
import { restorePortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { installRecurringSources, recurringFixture } from "./recurringSources.js";

const { artifact, selected, count } = JSON.parse(readFileSync(process.env.PFM_C1_PAYLOAD!, "utf8"));
installRecurringSources();
recurringFixture(count);
const restored = restorePortableHouseholdReplayArtifact(artifact);
const results = (selected as readonly Parameters<typeof replayHouseholdForecastWindow>[1][]).map(window => {
  const result = replayHouseholdForecastWindow(restored, window);
  return { state: canonicalSerialize(result.state), periods: canonicalSerialize(result.periods) };
});
process.stdout.write(JSON.stringify(results));
