/**
 * The alias flypi patches into the installed subagents extension (src/agent/subagent-patch.ts): the
 * `subagent_type` → `agentType` mapping a workflow script needs, the four statuses, and the two promises
 * the patch makes to the rest of flypi — it never touches a file whose anchor moved, and a second run
 * recognises its own work. The alias semantics are tested against the inserted block itself, sliced out
 * of the patched file, not a copy of it.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { patchSubagentWorkflowOptions } from "../../src/agent/subagent-patch.ts";

const roots: string[] = [];

function agentDirWith(source: string | null): string {
	const root = mkdtempSync(join(tmpdir(), "flypi-subagent-patch-"));
	roots.push(root);
	if (source !== null) {
		const dir = join(root, "npm", "node_modules", "@tintinweb", "pi-subagents", "dist", "workflow");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "worker-source.js"), source);
	}
	return root;
}

/** The exact upstream block, as shipped in @tintinweb/pi-subagents 0.26.x. */
const ANCHOR = [
	'  const options = opts === undefined || opts === null ? {} : opts;',
	'  if (typeof options !== "object" || Array.isArray(options)) {',
	'    throw new Error("agent(prompt, opts) expects opts to be an object.");',
	"  }",
].join("\n");

const FILE = `async function agentIn(scope, prompt, opts) {
${ANCHOR}

  for (const key of Object.keys(options)) {
    if (AGENT_OPTIONS.indexOf(key) !== -1) continue;
  }
}
`;

afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** The inserted block, sliced out of the patched file and run against a fake options object. */
function runAlias(source: string, options: Record<string, unknown>): unknown {
	const start = source.indexOf("  // flypi:");
	const deleteAt = source.indexOf("  delete options.subagent_type;");
	// The block ends at the `if`'s closing brace, two lines after the delete.
	const end = source.indexOf("\n  }", deleteAt) + "\n  }".length;
	const block = source.slice(start, end);
	// eslint-disable-next-line no-new-func
	const fn = new Function("options", `${block}\n  return options;`);
	return fn(options);
}

describe("patchSubagentWorkflowOptions", () => {
	it("inserts the alias after the anchor, before the allow-list check", () => {
		const dir = agentDirWith(FILE);
		const result = patchSubagentWorkflowOptions(dir);
		expect(result.status).toBe("patched");
		const patched = readFileSync(result.file, "utf8");
		expect(patched).toContain("// flypi: subagent_type");
		// The alias must run before the loop that refuses unknown options, or it patches nothing.
		expect(patched.indexOf("// flypi:")).toBeLessThan(patched.indexOf("Object.keys(options)"));
	});

	it("is idempotent: a second run recognises its own work and changes nothing", () => {
		const dir = agentDirWith(FILE);
		const first = patchSubagentWorkflowOptions(dir);
		const after = readFileSync(first.file, "utf8");
		const second = patchSubagentWorkflowOptions(dir);
		expect(second.status).toBe("already-patched");
		expect(readFileSync(second.file, "utf8")).toBe(after);
	});

	it("leaves a file alone when the anchor moved, and says so", () => {
		const moved = FILE.replace(ANCHOR, "  const options = opts ?? {};\n  // upstream reworded this block");
		const dir = agentDirWith(moved);
		const result = patchSubagentWorkflowOptions(dir);
		expect(result.status).toBe("anchor-moved");
		expect(readFileSync(result.file, "utf8")).toBe(moved);
	});

	it("says not-installed when the extension is absent, and writes nothing", () => {
		const dir = agentDirWith(null);
		const result = patchSubagentWorkflowOptions(dir);
		expect(result.status).toBe("not-installed");
		expect(result.file.endsWith(join("@tintinweb", "pi-subagents", "dist", "workflow", "worker-source.js"))).toBe(true);
	});

	describe("the inserted block", () => {
		it("maps subagent_type onto agentType and removes the alias key", () => {
			const dir = agentDirWith(FILE);
			const patched = readFileSync(patchSubagentWorkflowOptions(dir).file, "utf8");
			const options = runAlias(patched, { subagent_type: "Explore" });
			expect(options).toEqual({ agentType: "Explore" });
		});

		it("keeps agentType when both names agree, and refuses when they disagree", () => {
			const dir = agentDirWith(FILE);
			const patched = readFileSync(patchSubagentWorkflowOptions(dir).file, "utf8");
			expect(runAlias(patched, { agentType: "Explore", subagent_type: "Explore" })).toEqual({ agentType: "Explore" });
			expect(() => runAlias(patched, { agentType: "Explore", subagent_type: "scout" })).toThrow(/different agent types/);
		});

		it("passes options without subagent_type through untouched", () => {
			const dir = agentDirWith(FILE);
			const patched = readFileSync(patchSubagentWorkflowOptions(dir).file, "utf8");
			const options = { agentType: "Explore", label: "scan" };
			expect(runAlias(patched, options)).toEqual(options);
		});
	});
});