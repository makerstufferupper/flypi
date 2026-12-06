/**
 * The subagents extension refuses, by name, every `agent()` option outside its own allow-list — and the
 * commonest way to trip it is `subagent_type`, the **Agent tool's** parameter name, showing up inside a
 * workflow script where the same thing is spelled `agentType`. The run dies at the first `agent()` call
 * before one agent spawns, and the model has to re-derive the fix from the error's list of options.
 *
 * The extension is third-party code that lands under `<agentDir>/npm/node_modules`, a tree flypi owns and
 * whose install/update lifecycle flypi already runs (src/agent/packages.ts), so flypi owns this alias:
 * after every install, update and daemon start, three lines go into the installed
 * `dist/workflow/worker-source.js` that map `subagent_type` onto `agentType` before the allow-list check.
 * A conflict between the two names is refused rather than resolved — one of them is wrong, and guessing
 * which is how a script ends up driving the wrong agent type.
 *
 * The patch is anchor-guarded and idempotent: it applies only while the exact upstream block is present,
 * and a file that has moved — a new upstream release, or one that fixed this itself — is skipped, not
 * rewritten. The degradation is the upstream behaviour: the strict error listing every supported option,
 * from which a retry recovers. When upstream ships the alias the anchor stops matching and this module
 * becomes a no-op to delete.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The extension flypi declares by default (DEFAULT_PACKAGES in src/agent/config-files.ts) and patches. */
const PACKAGE = "@tintinweb/pi-subagents";

/** Where the `agent()` option check lives in the installed package. */
const WORKER_SOURCE = "dist/workflow/worker-source.js";

/** The marker inside the inserted block, so a second run recognises its own work. */
const MARKER = "// flypi: subagent_type";

/** The exact upstream block the patch is inserted after. Unique in the file; if it moves, the patch skips. */
const ANCHOR = [
	'  const options = opts === undefined || opts === null ? {} : opts;',
	'  if (typeof options !== "object" || Array.isArray(options)) {',
	'    throw new Error("agent(prompt, opts) expects opts to be an object.");',
	"  }",
].join("\n");

const ALIAS = [
	"  // flypi: subagent_type is the Agent tool's parameter name; accept it as an alias for agentType.",
	"  if (options.subagent_type !== undefined) {",
	"    if (options.agentType !== undefined && options.agentType !== options.subagent_type) {",
	'      throw new Error("agent() opts.subagent_type and opts.agentType name different agent types.");',
	"    }",
	"    options.agentType = options.subagent_type;",
	"    delete options.subagent_type;",
	"  }",
].join("\n");

export type SubagentPatchStatus = "patched" | "already-patched" | "not-installed" | "anchor-moved";

export interface SubagentPatchResult {
	status: SubagentPatchStatus;
	/** The file the patch would live in, whether or not it was touched. */
	file: string;
}

/**
 * Apply the alias to the installed extension, or say why it did not: the package is not under this agent
 * dir, the alias is already in, or the anchor moved and the file is left exactly as upstream shipped it.
 * Idempotent — safe to call at every install, update and start.
 */
export function patchSubagentWorkflowOptions(agentDir: string): SubagentPatchResult {
	const file = join(agentDir, "npm", "node_modules", PACKAGE, WORKER_SOURCE);
	if (!existsSync(file)) return { status: "not-installed", file };
	const source = readFileSync(file, "utf8");
	if (source.includes(MARKER)) return { status: "already-patched", file };
	const at = source.indexOf(ANCHOR);
	if (at === -1) return { status: "anchor-moved", file };
	writeFileSync(file, source.replace(ANCHOR, `${ANCHOR}\n${ALIAS}`));
	return { status: "patched", file };
}