/**
 * One pure view of a conversation's subagent fleet (T46.5.2).
 *
 * The wire hands the page a **flat** record of rows (`SubagentsSnapshot.agents`,
 * `src/server/protocol.ts:585-588`) with no order field, so everything the list looks like is decided here:
 * the order, the nesting and the workflow groups. It is a module rather than markup for two reasons. Two of
 * its rules hold only because of what T46.4 measured live — a fan-out arrives atomically in one frame, so
 * the order must come from `startedAt` and never from key or arrival order, and a nested child can land
 * 5.9 s after its parent, so a row naming an absent parent must survive at top level — and both are
 * pure-data questions a test has to reach without rendering. The other is the `ui/**` branch floor: the row
 * text and the group's line are composed here, where they are covered, because Svelte's interpolated
 * multi-branch text is what has been spending it (`ui/ActivityPanel.svelte`'s comment on `peekLabel`).
 *
 * Types only from the server, so nothing of `src/server/*` enters the browser bundle.
 */
import type { FleetRow, SubagentsSnapshot } from "../../src/server/protocol.ts";

/** The plain-English reason a row carries no steer or stop control (plan decision 10; T46.6 owns controls). */
const NO_CONTROL = "a nested or workflow agent cannot be steered or stopped by the host";

export type FleetNode =
	| { kind: "agent"; row: FleetRow; children: FleetNode[] }
	| { kind: "workflow"; workflowId: string; rows: FleetRow[] };

/**
 * The snapshot as the list should walk it: top-level nodes in `startedAt` order, each nested child under
 * its parent, and every member of one workflow inside a single node at the place of its earliest member.
 *
 * `depth` is display, not truth — the parent link is the only thing that nests a row, and a parent that is
 * not in this snapshot is not a reason to drop the row.
 */
export function fleetGroups(snapshot: SubagentsSnapshot | undefined): FleetNode[] {
	if (!snapshot) return [];
	// Key order is the record's, and arrival order is the frame's; neither is the order things started.
	// A row that never reported a start time sorts first: it is the oldest thing the page knows about.
	const rows = Object.values(snapshot.agents).sort((a, b) => startedAt(a) - startedAt(b));

	const agents = new Map<string, Extract<FleetNode, { kind: "agent" }>>();
	const workflows = new Map<string, Extract<FleetNode, { kind: "workflow" }>>();
	// Every node, in the order its own start (or its earliest member's) put it. Children come off this list.
	const created: { node: FleetNode; parentKey: string | undefined }[] = [];
	for (const row of rows) {
		const workflowId = row.workflowId;
		if (workflowId !== undefined) {
			let group = workflows.get(workflowId);
			if (!group) {
				group = { kind: "workflow", workflowId, rows: [] };
				workflows.set(workflowId, group);
				// A group nests under nobody. A nested group has not been observed on 0.26.2 — 0 of 4
				// workflow rows carried `parentAgentId`, and the one `depth 2` row carried no `workflowId`
				// (`.scratch/live/t46-4-live.md:409-412`). But protocol.ts:539-540 declares the two as
				// independent `Optional`s, so a nested group is not schema-forbidden — if a row ever
				// carries both, it renders flat at top level: a wrong indent, no dropped row, no crash.
				created.push({ node: group, parentKey: undefined });
			}
			group.rows.push(row);
			continue;
		}
		const node: Extract<FleetNode, { kind: "agent" }> = { kind: "agent", row, children: [] };
		agents.set(row.id, node);
		created.push({ node, parentKey: row.parentAgentId });
	}

	const topLevel: FleetNode[] = [];
	for (const { node, parentKey } of created) {
		const parent = parentKey === undefined ? undefined : agents.get(parentKey);
		// A row naming itself as its parent would nest inside itself, so it would render nowhere.
		// shortcut: direct self-parent only; a longer cycle still drops its members — upgrade to a
		// visited-set walk up the chain if a nested fan-out is ever observed doing it.
		if (parent && parent !== node) parent.children.push(node);
		else topLevel.push(node);
	}
	return topLevel;
}

/**
 * The identity the page keys one node by, so that a frame adding a row cannot shift it to another index and
 * make Svelte rebuild it. That is not cosmetic here: a group's open state lives on its own `<details>`
 * element, and T46.4 measured a nested child landing **5.9 s** after its parent, so a frame that sorts a new
 * row in front of an opened group is the normal case rather than an edge one. Agent ids and workflow ids are
 * separate namespaces, so the group's key is prefixed rather than trusted to differ.
 */
export function fleetNodeKey(node: FleetNode): string {
	return node.kind === "agent" ? node.row.id : `wf:${node.workflowId}`;
}

/**
 * The three strings one row shows: its name, the facts worth one line, and — when the host cannot reach
 * this agent at all — why. Every segment is there only when the row actually carries it, so a row from a
 * route that reports nothing says `running` and nothing else.
 */
export function fleetRowText(row: FleetRow): { title: string; meta: string; noControlReason: string } {
	const kind = row.type || "subagent";
	const title = row.description ? `${kind} · ${row.description}` : kind;
	const meta = [
		row.status,
		elapsed(row),
		row.model ?? "",
		thinking(row),
		row.toolUses === undefined ? "" : `${row.toolUses} tool uses`,
		cost(row),
	]
		.filter(Boolean)
		.join(" · ");
	// Read off `handle`, never off `depth`: a nested or workflow child carries no handle and no
	// sessionFile ($SA/src/agent-manager.ts:598-604), and a row must not claim a control the host cannot
	// honour for it.
	return { title, meta, noControlReason: row.handle === undefined ? NO_CONTROL : "" };
}

/**
 * The workflow group's own line: which fan-out it is, and how many members it collected. Composed here for
 * the reason `fleetRowText` is — the panel iterates and this module computes, and an interpolated
 * multi-branch expression in markup is what spends the `ui/**` branch floor.
 */
export function workflowLine(group: Extract<FleetNode, { kind: "workflow" }>): string {
	const n = group.rows.length;
	return `workflow ${group.workflowId} · ${n} ${n === 1 ? "member" : "members"}`;
}

/** A row's own start time, or the beginning of the epoch for one that never reported it. */
function startedAt(row: FleetRow): number {
	return row.startedAt ?? 0;
}

/** The run time, from the row's own measurement, else from its two stamps; `""` when it has neither. */
function elapsed(row: FleetRow): string {
	if (row.durationMs !== undefined) return seconds(row.durationMs);
	if (row.completedAt === undefined || row.startedAt === undefined) return "";
	return seconds(row.completedAt - row.startedAt);
}

/** `12.3s` — the same rounding `ui/ActivityPanel.svelte`'s `duration()` uses for a tool card. */
function seconds(ms: number): string {
	return `${(ms / 1000).toFixed(1)}s`;
}

/** The level that ran, with the level that was asked for when pi clamped it: `low → off`. */
function thinking(row: FleetRow): string {
	if (row.thinking === undefined || row.requestedThinking === undefined) return "";
	return row.requestedThinking === row.thinking ? row.thinking : `${row.requestedThinking} → ${row.thinking}`;
}

/**
 * The price, only when the provider priced it. T46.4 measured `cost: null` on a real completed child and
 * every route in use prices nothing, so an unpriced row gets **no** cost segment — not `$0.00` forever, not
 * a `—` on every line. The precision is `formatUsage`'s (`src/shared/transcript.ts:384`), so a row and the
 * sidebar cannot round the same number apart.
 */
function cost(row: FleetRow): string {
	// `usage` is pi's own `Usage` kept verbatim, so it arrives as `unknown` (protocol.ts:556).
	const value = (row.usage as { cost?: unknown } | undefined)?.cost;
	return priced(value) ? `$${value.toFixed(4)}` : "";
}

/** A number the provider actually reported: `null`, `NaN` and a stringified price are all "unpriced". */
function priced(value: unknown): value is number {
	return Number.isFinite(value);
}
