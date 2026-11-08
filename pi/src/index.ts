// pi entry point: tattle reads its config from `<agent dir>/tattle.json`
// (~/.pi/agent/tattle.json unless PI_CODING_AGENT_DIR moves the agent dir).
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { tattle } from "./extension.ts";

export default function (pi: ExtensionAPI) {
	tattle(pi, { configPath: join(getAgentDir(), "tattle.json") });
}
