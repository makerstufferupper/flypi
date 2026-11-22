/**
 * T46.4 — the fleet: what this conversation's subagents are, were, and are doing
 * (`.scratch/plans/t46-subagents-plan.md` §T46.4, `.scratch/plans/t46-4-plan.md`).
 *
 * This file is the reducer alone: rows in, rows out. No subscription, no timer, no availability and
 * nothing written to disk — decision 4, because `subagents:disposed` names no agent (its payload is
 * `{}`, `$SA/src/index.ts:1152`) and the source a reload reconstructs from is the extension's own
 * session entries, so a snapshot flushed there would be one nobody reads.
 *
 * `$SA` = `~/.pi/agent/npm/node_modules/@tintinweb/pi-subagents`, read here at 0.26.2.
 */

/**
 * What a row says an agent is doing. The four terminal names are the split at
 * `$SA/src/index.ts:514-515` (`error`/`stopped`/`aborted` are the failed ones). `interrupted` is not an
 * extension status: it is what a row reconstructed from a non-terminal persisted entry reads as, since
 * no live agent can back a row in a store that was just rebuilt (decision 6).
 */
export type FleetStatus = "running" | "completed" | "error" | "stopped" | "aborted" | "interrupted";

/**
 * One agent, as the events described it. Field list is decision 2, and `outputFile` is deliberately
 * absent: it is on no event payload (`$SA/src/subagent-info.ts:64-96`) and not in the persisted entry
 * (`$SA/src/agent-record-entry.ts:25-45`), so a declared field would be `undefined` after every reload
 * and the UI could never tell "no file" from "lost". `handle`/`alias` stay for the opposite reason:
 * they survive **only** in that entry, on no event.
 */
export interface FleetRow {
	id: string;
	/** `""` until an event names one, like `model` below is absent until one does. */
	type: string;
	/** `""` until an event names one. */
	description: string;
	status: FleetStatus;
	/** Nesting depth; a top-level agent is 1 (`$SA/src/subagent-info.ts:23`). */
	depth: number;
	/** Set for a nested child; a workflow member carries `workflowId` and not this (`t46-spike.md:241-245`). */
	parentAgentId?: string;
	workflowId?: string;
	model?: string;
	thinking?: string;
	/** Only when pi clamped the level the caller asked for (`$SA/src/index.ts:609-612`). */
	requestedThinking?: string;
	handle?: string;
	alias?: string;
	/** The payload's `usage`, verbatim (`$SA/src/index.ts:616`): a pi `Usage` with its `cost`. */
	usage?: unknown;
	startedAt?: number;
	completedAt?: number;
	durationMs?: number;
	toolUses?: number;
	result?: string;
	error?: string;
	steeredAt?: number;
	isBackground?: boolean;
	interrupted?: boolean;
}

const STARTED = "subagents:started";
const CREATED = "subagents:created";
const USAGE = "subagents:usage";
const COMPLETED = "subagents:completed";
const FAILED = "subagents:failed";
const STEERED = "subagents:steered";

/** The statuses a completion payload may name (`$SA/src/types.ts:204` minus the live ones). */
const FINAL_STATUSES: readonly FleetStatus[] = ["completed", "error", "stopped", "aborted"];

function finalStatus(value: unknown): FleetStatus | undefined {
	return FINAL_STATUSES.find((status) => status === value);
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}

function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** A payload can carry a key whose value is `undefined`, so every field is read by type, not presence. */
function asRecord(data: unknown): Record<string, unknown> {
	return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
}

function blankRow(id: string): FleetRow {
	// A row is only ever minted by `:started` or `:usage`, and both mean "this agent is running now".
	return { id, type: "", description: "", status: "running", depth: 1 };
}

/**
 * Fold one `subagents:*` emit into the fleet.
 *
 * Total: no payload shape can throw, and a payload that names no agent changes nothing. It returns
 * **the same object it was given** when nothing changed, which is what lets the store skip a push
 * instead of comparing snapshots (decision 1).
 *
 * The one read of anything outside its arguments is the clock, defaulted like the extension's own
 * builder does it (`toSubagentInfo(record, now = Date.now())`, `$SA/src/subagent-info.ts:64`): a steer
 * carries no time in either shape (`$SA/src/index.ts:619` full, `:3114,3120` `{id,message}`), and
 * `:usage` carries none at all (`:603-617`), so a child that appears only there has no timestamp but
 * the one this process supplies. Read those as "when we first heard of it", not as its spawn time.
 *
 * `:usage` is the tree backstop, and the reason is worth getting right. Not because the lifecycle
 * events are top-level-only — they are not: the `if (!isTopLevelAgent(record)) return;` at
 * `$SA/src/index.ts:521` sits *after* the `:completed`/`:failed` emit at `:515` and gates only the
 * transcript entry, the notification and the widget, and `$SA/docs/rpc.md:171` says the lifecycle
 * events fire for nested and workflow agents too. The reason is that this process never *receives* them
 * for a child: a subagent session re-activates this extension with a manager of its own
 * (`$SA/src/index.ts:625-631`, `session.bindExtensions` at `$SA/src/agent-runner.ts:1327`), and that
 * child session's loader was handed no event bus, so it minted one (`src/agent/bus.ts:24-31`) and every
 * emit the child's extension makes stays inside it. Observed: `.scratch/live/t46-spike.md:220-223`,
 * `started=1 created=1 usage=10 completed=1` for a run that fanned out two levels deep — the nested id
 * appears in `:usage` payloads and nowhere else. A store keyed off `:started` alone shows one agent.
 */
export function reduceFleet(rows: Readonly<Record<string, FleetRow>>, channel: string, data: unknown, now = Date.now()): Record<string, FleetRow> {
	const event = asRecord(data);
	// `:ready` and `:disposed` emit `{}` (`$SA/src/index.ts:847,1152`): no id, so no row. A reducer that
	// treated every `subagents:*` payload as an agent record would key a row named `undefined` (R1).
	const id = text(event.id);
	if (id === undefined) return rows;
	const known = rows[id];
	// Only these two mint a row (decision 15): `:started` precedes `:created` in 4/4 observed processes and
	// an RPC-spawned agent emits no `:created` at all (`$SA/docs/rpc.md:378`), so the key set has to be the
	// events every spawn emits — and `:usage` is the one every agent emits. The rest may only enrich.
	if (known === undefined && channel !== STARTED && channel !== USAGE) return rows;
	const row = rows[id] ?? blankRow(id);

	const patch: Partial<FleetRow> = {};
	/** An event's value wins; a field it does not carry stays as the row has it. */
	const set = <K extends keyof FleetRow>(key: K, value: FleetRow[K] | undefined) => {
		if (value !== undefined && value !== row[key]) patch[key] = value;
	};
	/** The same, for the two strings that are `""` rather than absent when nothing named them. */
	const untilNamed = (key: "type" | "description", value: unknown) => {
		const said = text(value);
		if (said !== undefined && row[key] === "") patch[key] = said;
	};

	switch (channel) {
		case STARTED: {
			set("type", text(event.type));
			set("description", text(event.description));
			set("status", "running");
			set("startedAt", count(event.startedAt) ?? row.startedAt ?? now);
			break;
		}
		case CREATED: {
			// Enrichment only. `isBackground` rides on no other event
			// (`$SA/src/index.ts:1187,1459,2286`), which is the whole reason this arm exists.
			// shortcut: a `:created` that arrives before any row exists is dropped with the row it could
			// not create, so it loses `isBackground`. Four sites emit `:created` at all — a background
			// spawn, a detached resume and a foreground→background handoff at `:1187,1459,2286`, and the
			// owned-agent announce at `:557-559` which carries no flag — and `:usage` follows every agent
			// through all of them, so the row is otherwise complete. Upgrade if the panel needs the flag
			// on a row that started this way.
			if (typeof event.isBackground === "boolean") set("isBackground", event.isBackground);
			untilNamed("type", event.type);
			untilNamed("description", event.description);
			break;
		}
		case USAGE: {
			// The payload omits a key rather than setting it `undefined` (`$SA/src/index.ts:599-601`), so
			// an absent `parentAgentId` here means "unknown", not "top level": leave the row's own value.
			set("depth", count(event.depth) ?? row.depth);
			set("parentAgentId", text(event.parentAgentId));
			set("workflowId", text(event.workflowId));
			set("model", text(event.model));
			set("thinking", text(event.thinking));
			set("requestedThinking", text(event.requestedThinking));
			set("usage", typeof event.usage === "object" && event.usage !== null ? event.usage : undefined);
			// A child that never appeared in `:started` still has to read as the agent it is.
			untilNamed("type", event.type);
			untilNamed("description", event.description);
			set("startedAt", count(event.startedAt) ?? row.startedAt ?? now);
			break;
		}
		case COMPLETED:
		case FAILED: {
			// The payload's own status, because one channel carries both outcomes
			// (`$SA/src/index.ts:514-515`); the channel decides only when the payload does not name one.
			set("status", finalStatus(event.status) ?? (channel === FAILED ? "error" : "completed"));
			set("completedAt", count(event.completedAt) ?? row.completedAt ?? now);
			set("durationMs", count(event.durationMs));
			set("toolUses", count(event.toolUses));
			set("result", text(event.result));
			set("error", text(event.error));
			break;
		}
		case STEERED: {
			// Either shape, and neither carries a time; the full one (`:619`) also carries a status and a
			// `completedAt` that belong to the agent, not to the steer, so this arm reads the id and nothing else.
			set("steeredAt", now);
			break;
		}
		default: {
			// `:ready` and `:disposed` say nothing about an agent, and `:compacted`, `:scheduled` and
			// `:workflow` have no fixtures and nothing that renders them — the plan drops them, and so does
			// this. Anything else is the same refusal.
			return rows;
		}
	}

	if (Object.keys(patch).length === 0) return rows;
	return { ...rows, [id]: { ...row, ...patch } };
}
