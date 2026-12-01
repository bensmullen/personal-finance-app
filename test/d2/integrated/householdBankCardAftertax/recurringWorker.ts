import { readFileSync } from "node:fs";
import { replayHouseholdForecastWindow } from "../../../../src/simulation/householdExecution.js";
import { restorePortableHouseholdReplayArtifact } from "../../../../src/simulation/r3/replayArtifact.js";
import { canonicalSerialize } from "../../../../src/simulation/run.js";
import { installRecurringSources, recurringFixture } from "./recurringSources.js";

const { artifact, selected, count } = JSON.parse(readFileSync(process.env.PFM_C1_PAYLOAD!, "utf8"));
installRecurringSources();
recurringFixture(count);
const result = replayHouseholdForecastWindow(restorePortableHouseholdReplayArtifact(artifact), selected);
process.stdout.write(JSON.stringify({ state: canonicalSerialize(result.state) }));
