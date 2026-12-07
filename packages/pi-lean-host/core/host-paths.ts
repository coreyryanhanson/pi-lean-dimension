/**
 * Host-owned data paths under the pi agent dir.
 *
 * @module host-paths
 */

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";

/**
 * Host-owned data directory `<agent dir>/pi-lean-host/<sub>` — the single
 * resolver for secrets/, oauth/, and api-guides/ so the roots cannot diverge.
 * The union type keeps an unknown sub from silently forking a second tree.
 *
 * Resolved per call: pi applies `--agent-dir` by setting `PI_CODING_AGENT_DIR`
 * after modules load, so `getAgentDir()` must never be cached at module load.
 */
export function hostDir(sub: "secrets" | "oauth" | "api-guides"): string {
	return join(getAgentDir(), "pi-lean-host", sub);
}
