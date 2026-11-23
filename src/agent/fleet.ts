/**
 * T46.4 — the fleet: what this conversation's subagents are, were, and are doing
 * (`.scratch/plans/t46-subagents-plan.md` §T46.4, `.scratch/plans/t46-4-plan.md`).
 *
 * This file is the fleet: a pure reducer and the store that keeps one per conversation. `reduceFleet`
 * below is rows in, rows out; `FleetStore` (`openFleet`, `closeFleet`, `installFleetBus`) owns the
 * subscription, the availability timer and the push. Neither writes anything to disk — decision 4,
 * because `subagents:disposed` names no agent (its payload is `{}`, `$SA/src/index.ts:1152`) and the
 * source a reload reconstructs from is the extension's own session entries (`reconstruct` below), so a
 * snapshot flushed on teardown would be one nobody reads.
 *
 * `$SA` = `~/.pi/agent/npm/node_modules/@tintinweb/pi-subagents`, read here at 0.26.2.
 */
import { flypiEventBus } from "./bus.ts";
import { redactSecrets } from "../secrets/redact.ts";

/**
 * What a row says an agent is doing. The four terminal names are the split at
 * `$SA/src/index.ts:514-515` (`error`/`stopped`/`aborted` are the failed ones). `interrupted` is not an
 * extension status: it is what a row reconstructed from a persisted entry that carries **neither** a
 * terminal status **nor** a `completedAt` reads as, since no live agent can back a row in a store that was
 * just rebuilt (decision 6, as revised). 0.26.2's data never produces it — `reconstruct`'s note says why,
 * and why that is the row's absence rather than this label.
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
	/**
	 * The agent's own persisted pi session, absent when it ran in memory (`rememberAgents` off or
	 * `persist_session: false`). Like `handle`/`alias` this is on the persisted entry
	 * (`$SA/src/agent-record-entry.ts:37-41`) and on **no** event, so a reconstructed row is the only place
	 * it can come from — which is what leaves T46.6's drilldown with a target after a reload. `outputFile`
	 * stays off the row for the opposite reason (decision 2): no source carries it at all.
	 */
	sessionFile?: string;
	/**
	 * The payload's `usage`, verbatim (`$SA/src/index.ts:616`): a pi `Usage` with its `cost`. Per message
	 * while the agent runs; a completion payload overwrites it with the **lifetime** total, because `:usage`
	 * is the per-message ledger (`$SA/src/index.ts:586-590`: the lifecycle events "carry spend once, at the
	 * end"). In 0.26.2 `usage` **includes the agents below it** — which is why the extension added `ownUsage`
	 * (`$SA/CHANGELOG.md:26`) — so summing `FleetRow.usage` down a tree double counts, and nobody must.
	 */
	usage?: unknown;
	/** 0.26.2's payload carries it; `:usage` never does, so absent there it is this clock at first hearing. */
	startedAt?: number;
	/** As `startedAt`: the completion payload's own when it carries one, else this clock on arrival. */
	completedAt?: number;
	durationMs?: number;
	toolUses?: number;
	result?: string;
	error?: string;
	/** When flypi **noticed** the steer: no `:steered` payload in any version carries a time (`$SA/src/index.ts:619,3114`). */
	steeredAt?: number;
	isBackground?: boolean;
}

const STARTED = "subagents:started";
const CREATED = "subagents:created";
const USAGE = "subagents:usage";
const COMPLETED = "subagents:completed";
const FAILED = "subagents:failed";
const STEERED = "subagents:steered";
const COMPACTED = "subagents:compacted";
const DISPOSED = "subagents:disposed";
const READY = "subagents:ready";

/** What decision 6 calls terminal: the four statuses that mean no agent is working anymore. */
type TerminalStatus = "completed" | "error" | "stopped" | "aborted";

/** The statuses a completion payload may name (`$SA/src/types.ts:204` minus the live ones). */
const FINAL_STATUSES: readonly TerminalStatus[] = ["completed", "error", "stopped", "aborted"];

function finalStatus(value: unknown): FleetStatus | undefined {
	return FINAL_STATUSES.find((status) => status === value);
}

/**
 * Whether a status names an agent that is finished — the four terminal names, the same four
 * `FINAL_STATUSES` lists.
 *
 * `AgentRecord["status"]` admits seven (`$SA/src/types.ts:204`): these four plus `queued`, `running`
 * and `steered`, so a persisted entry **can** carry a status outside this set — and, read off this
 * machine's 233 `subagents:record` entries, routinely does: 59 of them say `steered`, each with a
 * `completedAt` and a `result`, because the entry snapshots `record.status` as of the append
 * (`$SA/src/index.ts:525`) and a steered agent's record said `steered` at that moment. That is why this
 * predicate is **not** the whole of `reconstruct`'s status rule: three of the seven names are not finish
 * indicators, so the completion time is what it asks first (`reconstruct`'s comment). What this predicate
 * still decides is whether the entry's own word for how it ended is kept — and any string no version
 * admits is the safe direction to be wrong about: it can cost a row the word "finished", never invent a
 * live agent.
 */
export function isTerminalStatus(value: unknown): value is TerminalStatus {
	return FINAL_STATUSES.some((status) => status === value);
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
 * the one this process supplies. Read those as "when we first heard of it", not as its spawn time. The
 * store must pass that clock rather than take the default: two events in one tick would otherwise differ
 * by milliseconds, and the coalescer reads any changed patch as a reason to push.
 *
 * `:usage` is the tree backstop, and the reason is version-bound, so it is written down as one. Under
 * **0.26.0** — the version these fixtures were recorded against — an owned child announced nothing:
 * `.scratch/live/t46-spike.md:220-223` counts `started=1 created=1 usage=10 completed=1` for a run that
 * fanned out two levels deep. Under **0.26.2, which is what is installed**, the *parent's* manager
 * announces nested and workflow agents on this conversation's bus: `$SA/src/index.ts:551-559` emits
 * `:created`+`:started` for a non-top-level record and `:515` the `:completed`/`:failed`, both ahead of
 * the `:521` guard; `CHANGELOG.md:12` calls it a behavior change and `docs/rpc.md:171` documents it.
 * What is true of both versions is that the child's *own* activation is deaf to us:
 * `$SA/src/agent-runner.ts:1008` builds the child's loader with no `eventBus`, so pi mints it one
 * (`extensions/loader.js:559`), and the spike captured `bus3/bus5(child)` with nothing on them
 * (`.scratch/live/t46-spike-run.log:223`). `:usage` is the backstop that must **stay** — for an agent that
 * emits usage and no lifecycle, or a host running the older extension — not the only route in.
 */
export function reduceFleet(rows: Readonly<Record<string, FleetRow>>, channel: string, data: unknown, now = Date.now()): Record<string, FleetRow> {
	const event = asRecord(data);
	// `:ready` and `:disposed` emit `{}` (`$SA/src/index.ts:847,1152`): no id, so no row. A reducer that
	// treated every `subagents:*` payload as an agent record would key a row named `undefined` (R1).
	const id = text(event.id);
	if (id === undefined) return rows;
	// `hasOwnProperty`, not `rows[id]`: `rows["__proto__"]`, `"constructor"` and `"toString"` are truthy off
	// any object, and this is the gate that keeps a non-minting channel from creating a row. Unreachable
	// from UUIDs today; T46.4.3 keys rows from ids read out of persisted session entries, which is
	// transcript content.
	const known = Object.prototype.hasOwnProperty.call(rows, id);
	// Only these two mint a row (decision 15): `:started` precedes `:created` in 4/4 observed processes and
	// an RPC-spawned agent emits no `:created` at all (`$SA/docs/rpc.md:378`), so the key set has to be the
	// events every spawn emits — and `:usage` is the one every agent emits. The rest may only enrich.
	if (!known && channel !== STARTED && channel !== USAGE) return rows;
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
			// The tree fields are on every lifecycle payload in 0.26.2 (`$SA/src/subagent-info.ts:81-83`) and
			// an owned child announces here (`$SA/src/index.ts:551-559`), so a nested child must not mint as
			// top-level and stay flat until a `:usage` that may never come.
			set("depth", count(event.depth) ?? row.depth);
			set("parentAgentId", text(event.parentAgentId));
			set("workflowId", text(event.workflowId));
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
			// The lifetime total, and it wins over the running row's last per-message `:usage` — see the
			// `usage` field. A payload that carries no usage object leaves the row's own value alone.
			set("usage", typeof event.usage === "object" && event.usage !== null ? event.usage : undefined);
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

/**
 * `customType` of the session entry a finished **top-level** agent leaves in the conversation — the
 * extension's own words for it, and load-bearing (`$SA/src/agent-record-entry.ts:1-15,23`).
 */
const AGENT_RECORD_ENTRY = "subagents:record";

/**
 * The slice of a pi session entry `reconstruct` reads — plain structural data on purpose, so no pi type
 * enters this file (as with `SubagentsSnapshot`: the schema belongs to `src/server/protocol.ts`) and a
 * test can hand it a fixture. T46.4.4 hands it `session.sessionManager.getBranch()` with no conversion:
 * pi's `SessionEntry[]` is structurally assignable to this, `CustomEntry` at
 * `session-manager.d.ts:81-85` being one member of that union.
 */
export interface FleetSessionEntry {
	type: string;
	customType?: string;
	data?: unknown;
}

/**
 * Rebuild the finished fleet from the conversation's own session entries: rows in, rows out. This is
 * what a store created for a conversation that already has a session is seeded with, so a reopen shows
 * the fleet that finished here — and nothing else.
 *
 * The scan is `src/agent/goals.ts:149-155`'s, for `flypi-goal` entries: match `type`, match
 * `customType`, read `data`, and **the last entry per id wins** — a resumed agent appends one entry per
 * finish, so the tail of the branch is the run that answers (`$SA/src/agent-record-entry.ts:84-93`). An
 * entry this build cannot read is skipped rather than thrown on, on the extension's own guard verbatim
 * (`:80-81`: `id`, `type` and `status` strings and a `startedAt` number): an older or newer extension,
 * or a hand-edited session, must not cost the conversation every agent it has.
 *
 * **Only top-level agents are ever in here, and no filter of ours puts them there.** The append sits
 * behind `if (!isTopLevelAgent(record)) return;` (`$SA/src/index.ts:521`, appending at `:525`), and the
 * one other append (`:2195`, a foreground resume) is reached only for a record that passed an
 * `isTopLevelAgent` check at `:2117`. A nested or workflow child therefore **never persists at all** —
 * under 0.26.2 its parent announces it on the live bus (`reduceFleet`'s note) and it is gone the moment
 * this process is. So a reopen is a list of top-level agents with `depth` 1 each, because
 * `AgentRecordEntryData` carries no `depth`, no `parentAgentId` and no `workflowId` (`:25-45`): there is
 * nothing to filter on and nothing to build a tree from. A reader who assumes otherwise will report the
 * extension's design as a bug, which is why T46.5's panel and T46.7's doc have to say this too.
 *
 * Precedence, and it is a choice: **a row the caller already has wins outright** and takes no field of
 * the entry. A store can be re-created for a conversation the extension still lists agents in, and then
 * the rows are what *this* process heard on the bus while an entry is the last thing a *previous*
 * process wrote — and for a resumed agent, the entry describes the run before the one now going. Merging
 * an entry into such a row would call a running agent finished with the earlier run's result. What
 * refusing to merge costs is small but real: a row an event minted first keeps no `sessionFile`, `handle`
 * or `alias`, because those ride on the entry and on no event, so nothing puts them in later — a live row
 * reopens without its names. `hasOwnProperty` enforces the precedence, not `rows[id]`: an entry's id is
 * transcript content, and `rows["toString"]` is truthy off any object.
 *
 * The resumed half of that collision has an outcome the precedence itself does not mention, and it is a
 * documented limit rather than something this function could fix: a store re-created for a conversation
 * whose agent is running **now** has heard no `:started` for it — that emit is once per run, at the run's
 * start (`$SA/src/agent-manager.ts:1445`, `startResume` calling `onStart`), so it is behind this store's
 * creation — while the resumed run appends its own entry only when it settles. The entry the new store
 * reads is therefore the **previous** run's, and the row it seeds says `completed`, with that run's
 * `result` and that run's `completedAt`, about an agent still going: **stale by one run**, and it stays
 * stale until this run settles. A fresh spawn in the same position has no entry yet, so it gets no row at
 * all. Neither is distinguishable from a genuinely finished agent off the record alone, so T46.5's panel
 * and T46.7's doc inherit this in words, not as a bug to find later.
 *
 * What a reconstructed row cannot have is the other half of decision 2's trade, and it is most of the
 * row: no `model`, no `usage` (so no cost), no `durationMs`, no `toolUses`, no `isBackground`, no
 * `steeredAt` — none is a field of the entry, and `:disposed` names no agent (decision 4), so nothing
 * else reconstructs them either. A reopened fleet has no cost column until an agent runs again. The
 * entry's own `worktreeLost` (`:44`) is deliberately not on the row: absent from all 233 entries read
 * off this machine, and nothing in T46.4 asks what worktree an agent's work died in.
 *
 * shortcut: this re-implements the extension's own reader because there is no public path to it —
 * `$SA/src/index.ts:22` imports `findAgentRecordEntry` and `:281` re-exports workflow names only, while
 * `$SA/package.json` has no `exports` and no `main`. Pinned at `$SA` **0.26.2**; upgrade this to a call
 * when the extension exports it (T46.7's upstream ask).
 */
export function reconstruct(rows: Readonly<Record<string, FleetRow>>, entries: readonly FleetSessionEntry[]): Record<string, FleetRow> {
	let next: Record<string, FleetRow> | undefined;
	// Forward, so a later entry for an id overwrites the earlier one: that overwrite *is* last-wins, and
	// reversing this loop is the mutation that costs "the last entry for an id wins" its green.
	for (const item of entries) {
		if (!item || item.type !== "custom" || item.customType !== AGENT_RECORD_ENTRY) continue;
		const entry = asRecord(item.data);
		if (typeof entry.id !== "string" || entry.id === "" || typeof entry.type !== "string" || typeof entry.status !== "string" || typeof entry.startedAt !== "number") continue;
		// `entry` is the record inside the envelope, `item` is the envelope.
		const id = entry.id;
		if (Object.prototype.hasOwnProperty.call(rows, id)) continue;
		const completedAt = count(entry.completedAt);
		const row: FleetRow = {
			id,
			type: entry.type,
			description: text(entry.description) ?? "",
			// Decision 6 **as revised**, and read in this order. A terminal status passes through first
			// (`completed`/`error`/`stopped`/`aborted`): it is the extension's own word for how the run ended,
			// and it outranks the completion time, because a stored `completedAt` this build cannot read
			// (`count` takes a finite number, and a stored entry is transcript content) must not turn a run the
			// record itself calls `error` into a restart that never happened. Then a `completedAt` that reads
			// → `completed`: the append *is* the settle path (`$SA/src/index.ts:525`, and the second append site
			// `:2195`, a foreground resume), so the agent finished whatever the label says — `queued`,
			// `running`, `steered`, a word no version admits all describe a settled agent here. No
			// `FleetStatus` was added and no raw status kept: the row reports what the panel can act on, and
			// `completed` versus `steered` is not a distinction with an action behind it. Only a record that
			// says neither — no terminal word, no completion time — is `interrupted`.
			//
			// The evidence is this machine's 233 `subagents:record` entries — 167 `completed`, 59 `steered`,
			// 4 `stopped`, 2 `error`, 1 `aborted`, 0 `running` — and **every one of the 59 `steered` carries a
			// `completedAt` and a `result`**, because `:525` snapshots `record.status` at the moment of the
			// append while a steered agent's record still said `steered`. `AgentRecord["status"]`
			// (`$SA/src/types.ts:204`) admits seven names, so a label is not a finish indicator. **Upstream
			// finding:** a settled record can persist `status:"steered"` alongside `completedAt` and a
			// `result`, so `status` alone cannot answer "did it finish". `.scratch/plans/t46-4-plan.md`
			// decision 6 carries it as a T46.7 upstream ask; `.scratch/TASKS.md` still owes it the ledger line.
			//
			// Which leaves **`interrupted` unreachable from 0.26.2 data** — a documented limit, not a bug to
			// fix here. `settleOutcome` (`$SA/src/agent-manager.ts:1399-1414`) writes
			// `record.completedAt ??= Date.now()` at `:1414` — *before* the `onComplete` callback that appends
			// the entry at `$SA/src/index.ts:525` — and `failResume` does the same at `:1423`, so **every entry
			// that exists carries a completion time**: 0 of the entries counted above lack one, and a re-read
			// on 2026-11-22 found 237 of them (four more, agents having finished since) with the same 0 short
			// of one. An agent killed mid-run never reaches `settleOutcome`, so it never reaches `:525`: it
			// persists **no entry at all** and so produces **no row** on reopen. The doc's "say *interrupted by
			// restart* rather than leave a spinner" is satisfied by that absence, not by a label — no spinner
			// because no row — so T46.5's panel must not build a state for it and T46.7's doc must say so in
			// words rather than promise a status the record cannot carry.
			//
			// The direction the old rule was wrong in stays safe: an unrecognisable status costs a row the
			// word "finished" only when the record holds no terminal word *and* no completion time, and nothing
			// here ever invents a live agent.
			status: isTerminalStatus(entry.status) ? entry.status : completedAt !== undefined ? "completed" : "interrupted",
			depth: 1,
			startedAt: entry.startedAt,
			completedAt,
			// Read by type, as the reducer reads a payload: a stored entry can carry `""` — the recorded
			// `error` entry does, for `result` — and the row keeps no empty string for it.
			result: text(entry.result),
			error: text(entry.error),
			sessionFile: text(entry.sessionFile),
			handle: text(entry.handle),
			alias: text(entry.alias),
		};
		next = { ...(next ?? rows), [id]: row };
	}
	// The identity discipline `reduceFleet` keeps (decision 1): nothing to add, the caller's object comes
	// back, and the store has one less reason to push.
	return next ?? rows;
}

/** Whether pi-subagents answers on this conversation at all (decision 7, `$SA/docs/rpc.md:374-376`). */
export type FleetAvailability = "unknown" | "available" | "unavailable";

/**
 * What one conversation's fleet reads as: the `subagents` snapshot the resource returns and the push
 * frame carries (decision 11). A plain TS type on purpose — the typebox schema belongs to
 * `src/server/protocol.ts`, a 100 % choke point (`vitest.config.ts:46`) that T46.4.4 opens.
 */
export interface SubagentsSnapshot {
	availability: FleetAvailability;
	agents: Record<string, FleetRow>;
}

export interface FleetStoreOptions {
	/**
	 * Called when there is something a snapshot would show that no reader has been shown yet — a row or the
	 * availability. It takes nothing: the reader re-reads `snapshot()`, which is the value the frame will
	 * carry, so a snapshot handed over here would be a second copy of something the caller can already take
	 * (and T46.4.6's redaction hangs off that one reader).
	 *
	 * *When* it fires is the coalescer's business, not the caller's: a changed row waits out one `COALESCE_MS`
	 * window, so a burst of `:usage` folds into the single frame that carries the last state, while an
	 * availability that just resolved pushes at once (`schedulePush`'s note says why the two are not one rule).
	 * A caller wiring this to a socket should assume "soon", never "now".
	 */
	push(): void;
	/**
	 * The clock rows are stamped with, passed to `reduceFleet` rather than left to its `now = Date.now()`
	 * default: that default is read per call, so two events landing in one tick would stamp milliseconds
	 * apart and the reducer would report a change that is only the clock moving — the exact false change
	 * T46.4.5's coalescer has to skip.
	 */
	now?: () => number;
}

/** One conversation's fleet, and the only thing that decides whether an emit is anybody's. */
export interface FleetStore {
	/**
	 * The current availability and rows. **Read-only for the caller**, in both directions it can go wrong:
	 * `reduceFleet` is copy-on-write, so a mutation here rewrites the store's state rather than a copy.
	 *
	 * Whether you get the store's own objects or redacted copies is the redaction's doing, not a promise to
	 * keep: `agents` is the object the store holds when no row carried a vault value — `reduceFleet` replaces
	 * it wholesale on a change, so a reader never sees half an event, and `redactedRows` allocates nothing it
	 * does not have to rewrite — and a fresh record holding fresh row copies for the rows that did. Same
	 * content either way, so a reader must not key on the identity; the store's no-op push decision reads the
	 * reducer's identity, not this method's.
	 *
	 * Cheap enough to call on every push and every read: four `redactSecrets` calls per row at most, against
	 * a value list this process caches for 5 s (`src/secrets/redact.ts:36`) — no decrypt and no vault read per
	 * call, which is what makes it affordable to put on the read path rather than memoise it.
	 */
	snapshot(): SubagentsSnapshot;
	/** Fold one `subagents:*` emit in. The process-wide router routes here; nothing else needs to. */
	apply(channel: string, data: unknown): void;
	/**
	 * Seed the rows from the conversation's own persisted `subagents:record` entries (`reconstruct`), for a
	 * store opened on a conversation that already has a history: no `:started` re-arrives for an agent that
	 * finished in an earlier process, so without this a reopen shows an empty fleet.
	 *
	 * It never displaces a row the bus already minted — that is `reconstruct`'s precedence, not this method's
	 * decision — and it pushes nothing: the caller is `src/server/session-registry.ts` building a conversation,
	 * where no page can be attached to a conversation that does not exist yet, and the rows are readable off
	 * `snapshot()` the moment this returns.
	 */
	seed(entries: readonly FleetSessionEntry[]): void;
	/** Reopen the availability question — `unknown` with a fresh window, the fleet itself untouched. */
	rearm(): void;
	/**
	 * Stop the availability timer and the push window. `closeFleet` calls it, and after that the store is
	 * nobody's route: a handle still held in a caller's closure pushes into a conversation that no longer
	 * exists, so `apply` and `rearm` do nothing once closed. `snapshot` keeps answering, with the state close
	 * left behind.
	 */
	close(): void;
}

/**
 * How long to wait for `subagents:ready` before calling this conversation one the extension does not
 * answer (`$SA/docs/rpc.md:374-376`: "a session that excludes pi-subagents is indistinguishable from
 * pi-subagents not being installed … give discovery a timeout and treat expiry as 'not available here'").
 * Decision 7; the arrival-or-timeout shape is `src/agent/mcp-status.ts`'s `withTimeout`.
 */
const AVAILABILITY_TIMEOUT_MS = 5_000;

/**
 * How long a changed row waits before the push goes out, and so the ceiling on how often one conversation
 * pushes at all (decision 8). `subagents:usage` is emitted once per assistant message per agent
 * (`$SA/src/index.ts:603-617`, whose own comment says it is "deliberately ungated by `reportUsage`"), so a
 * sixteen-agent fan-out is a whole fleet snapshot on the wire every 200 ms otherwise.
 *
 * Trailing, and **fixed** rather than restarted by each arriving event: a debounce never expires on a busy
 * fleet, and a panel that never updates is not a throttle. The frame carries a full snapshot, so the one
 * frame an open window collects says everything the folded ones would have.
 */
const COALESCE_MS = 250;

/**
 * The row as it leaves the server, and the last thing that happens to it: `description`, `result`, `error`
 * and `alias` with this process's vault values replaced by `[secret:NAME]`, every other field byte for byte
 * as the store holds it.
 *
 * **Four fields, chosen here.** Those four are text a model wrote — a task line the caller typed or an
 * agent generated, the report or failure text the agent produced, and the agent's own name — and a model
 * that was handed a credential repeats it, in the same breath as it answers. Everything else on the row is
 * an id, an enum, a path, a number or pi's `usage` object, and rewriting one of those breaks whatever keys
 * or matches on it: a row whose `type` came back as `"[secret:fleet_api_key]"` is a row the panel can
 * neither group nor drill into, and a row whose `id` came back that way is a key nothing holds. So `id`,
 * `type`, `status`, `model`, `thinking`, `requestedThinking`, `handle`, `sessionFile`, the timestamps,
 * `usage` and the booleans are untouched — and the cost of that choice is honest: a vault value that lands
 * in one of *those* fields goes out verbatim. `tests/agent/fleet.test.ts` pins the boundary from both sides.
 *
 * **`alias` is in, and `handle` only looks like it belongs there.** `alias` reads like an identifier, which
 * is the trap. It is the calling model's own `name` argument (`$SA/src/index.ts:1689-1694`, offered as
 * "worth setting when several agents of the same type run at once") put through `handleBase`
 * (`$SA/src/mention.ts:50-57`) into `record.alias` (`$SA/src/agent-manager.ts:651-652`) — and `handleBase`
 * keeps `[a-z0-9_-]` verbatim, lowercased and truncated at 64, which is exactly the alphabet of `sk-…` and
 * `ghp_…`. A model that names an agent after a credential it was handed therefore ships the value byte for
 * byte, next to a `description` reading `[secret:NAME]`. `handle` stays out on evidence rather than on
 * looks: it is `assignHandle(handleBase(type))` (`$SA/src/agent-manager.ts:602-608`) — derived from the
 * agent **type**, never from a payload — and on a live row it is `undefined` at all, since it rides on the
 * persisted entry and on no event (`reconstruct`'s note). `sessionFile` is not this function's field either, and
 * it no longer leaves the process at all: T46.6.1b keeps it in the store and off the frame (`wireFleet`,
 * `src/server/session-registry.ts`), where rewriting a stored path would open nothing.
 *
 * **The limit, and it is not a small one** (plan D12, risk R2): `redactSecrets` takes no vault — it pulls its
 * values from a process-wide source whose only wiring site in this tree is `setSecretSource` inside
 * `openSecretVault` (`src/secrets/vault.ts:394`), which `src/daemon/index.ts:156` calls before it builds the
 * `SessionRegistry` at `:196`. A process that runs these stores **without ever opening a vault has no
 * source, and this function is the identity there** (`src/secrets/redact.ts:112-123`): every row ships
 * verbatim, silently. Calling it in a conversation is therefore not a guarantee; being in a process that
 * opened a vault is. The limit test in `tests/agent/fleet.test.ts` asserts that in words.
 *
 * In `snapshot()` rather than in `reduceFleet`, for two reasons: the store keeps what the bus said, so the
 * rows stay debuggable against the daemon log and every reducer assertion in the test file keeps its plain
 * text; and `snapshot()` is the one reader both exits share — the `subagents` resource and the push frame
 * (`src/server/session-registry.ts`) — so one call here covers both. It costs no memoisation: a row nothing
 * matched comes back as **the object the store holds**, since JS strings compare by value and an unchanged
 * redaction *is* the same string. The allocation happens on the rows that carry a value, and nowhere else.
 * The copy is load-bearing rather than tidy: writing the placeholder onto the row instead would bake it
 * into the store, and a row whose value had left the vault once would read `"[secret:NAME]"` forever. The
 * disclosure test pins it — snapshot, `closeSecretSource()`, re-read, and the store still says plaintext.
 */
function redactedRow(row: FleetRow): FleetRow {
	// Read by value, not by presence: `result` and `error` are absent on a running row, and `reconstruct`
	// hands back a stored `""` as no text at all (`text()`), so "absent" is the common case for both — and
	// for `alias` too, which no event carries and only a persisted entry may.
	const result = row.result === undefined ? row.result : redactSecrets(row.result);
	const error = row.error === undefined ? row.error : redactSecrets(row.error);
	const alias = row.alias === undefined ? row.alias : redactSecrets(row.alias);
	const description = redactSecrets(row.description);
	if (description === row.description && result === row.result && error === row.error && alias === row.alias) return row;
	// A copy, and only on this path — so a redacted row never aliases the store's own row, and a caller that
	// wrote to the snapshot it was handed could not rewrite the fleet.
	return { ...row, description, result, error, alias };
}

/** Every row of the fleet through `redactedRow`, and the record itself only when at least one row changed. */
function redactedRows(rows: Record<string, FleetRow>): Record<string, FleetRow> {
	let next: Record<string, FleetRow> | undefined;
	for (const [id, row] of Object.entries(rows)) {
		const out = redactedRow(row);
		if (out !== row) next = { ...(next ?? rows), [id]: out };
	}
	return next ?? rows;
}

function createFleetStore(options: FleetStoreOptions): FleetStore {
	const clock = options.now ?? Date.now;
	let rows: Record<string, FleetRow> = {};
	let availability: FleetAvailability = "unknown";
	let timer: ReturnType<typeof setTimeout> | undefined;
	/**
	 * The coalescing window (decision 8): armed by the first event that changed a row, left to expire on its
	 * own from there, cleared by `close()`.
	 *
	 * Deliberately not the availability timer below. That one answers "is pi-subagents here at all", this one
	 * "how often does a page re-render", and folding them together would make a `:ready` wait behind a fleet
	 * that happens to be talking — the wrong answer, delayed for no reason.
	 */
	let pushTimer: ReturnType<typeof setTimeout> | undefined;
	/**
	 * Whether `close()` has run. The caller that closed the store can still hold this object — the
	 * conversation's dispose latch reaches `closeFleet` beside the reload path's `rearm()` — and a store
	 * that is nobody's route must not arm a window that fires into a dead conversation, nor fold events
	 * into rows no reader will ask for again.
	 */
	let closed = false;
	/**
	 * Set availability, and keep the discovery window armed exactly while it is `unknown`. Arming lives in
	 * the setter rather than beside each call because the two must not be able to disagree: a resolved
	 * availability that left a timer behind would answer `unavailable` over the top of a `:ready` that had
	 * already arrived, and an `unknown` with no timer is a panel waiting forever.
	 */
	const setAvailability = (next: FleetAvailability) => {
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
		const changed = next !== availability;
		availability = next;
		if (next === "unknown") {
			timer = setTimeout(() => {
				timer = undefined;
				setAvailability("unavailable");
			}, AVAILABILITY_TIMEOUT_MS);
			timer.unref();
		}
		// Pushed at once rather than through `schedulePush`: the fire hose that window exists for is `:usage`,
		// and availability is one question answered twice a conversation at most. The cost is one frame nobody
		// needed — a `:ready` inside an open window pushes those rows early too, and the window still fires —
		// which is cheaper than the state that would notice, and a page that re-renders early lost nothing.
		if (changed) options.push();
	};
	// Arms the first window. Nothing has changed, so nothing pushes: whoever opened this store has the
	// snapshot and no listener is attached to it yet.
	setAvailability("unknown");
	/**
	 * Arm the push window, unless one is already open — an open window is left to expire rather than pushed
	 * along, which is what keeps a busy fleet reporting every `COALESCE_MS` instead of never.
	 */
	const schedulePush = () => {
		if (pushTimer !== undefined) return;
		pushTimer = setTimeout(() => {
			pushTimer = undefined;
			options.push();
		}, COALESCE_MS);
		pushTimer.unref();
	};
	return {
		snapshot: () => ({ availability, agents: redactedRows(rows) }),
		apply(channel, data) {
			if (closed) return;
			if (channel === READY) {
				// The payload is `{}` (`$SA/src/index.ts:847`) and it answers one question, whenever it
				// answers it: a `:ready` that arrives after the window expired recovers the store to
				// `available`. The timeout stands in for an answer that has not come yet, and the answer
				// arriving is better evidence than its absence was — a slow extension is not an absent
				// one, and leaving it `unavailable` would strand a live fleet behind a 5 s race the
				// extension never agreed to run.
				setAvailability("available");
				return;
			}
			const next = reduceFleet(rows, channel, data, clock());
			// The identity decision 1 wrote into the reducer is the whole no-op test: it kept the object
			// it was given, so there is nothing here a reader has not already been shown. `:disposed`,
			// `:compacted` and every unknown channel land here too — the reducer says so by returning. It is
			// also what keeps a no-op from arming the push window at all: no window armed, no frame sent.
			if (next === rows) return;
			rows = next;
			schedulePush();
		},
		seed(entries) {
			if (closed) return;
			// The same identity discipline as `apply`, for the same reason: a session with no recorded agent —
			// every conversation created in this process — hands back the rows it was given, and a seeding that
			// changed nothing has no business waking a reader.
			const next = reconstruct(rows, entries);
			if (next === rows) return;
			rows = next;
		},
		// `session-registry.ts`'s reload re-binds the extensions, which re-emits `session_start` and so
		// re-arrives at `:ready` (decision 7). Until then the honest answer is `unknown` again, and a
		// reload of a conversation that already had rows keeps them.
		rearm() {
			if (closed) return;
			setAvailability("unknown");
		},
		close() {
			closed = true;
			if (timer !== undefined) clearTimeout(timer);
			timer = undefined;
			// The window a changed row armed goes with the route: after close there is no conversation left to
			// push a fleet at, and the rows it was carrying stay readable off `snapshot()`.
			if (pushTimer !== undefined) clearTimeout(pushTimer);
			pushTimer = undefined;
		},
	};
}

/**
 * The stores, keyed by conversation id. Only registry conversations get one (decision 13): that is where
 * a flypi conversation id comes from, and the ids are the routing table for the process-wide listener.
 */
const stores = new Map<string, FleetStore>();

/** The nine channels the fleet is built from — decision 12's list, subscribed once for the process. */
const FLEET_CHANNELS: readonly string[] = [CREATED, STARTED, USAGE, COMPLETED, FAILED, STEERED, COMPACTED, DISPOSED, READY];

let fleetBusInstalled = false;

/**
 * Route the process bus into the stores: nine host subscriptions, once for the process, however many
 * conversations ask for them. Idempotent because every conversation's setup calls it, and a second set of
 * subscriptions would mean every emit landing N times in the one store it belongs to.
 *
 * Not one subscription per conversation, which is the shape that looks like the per-conversation `view`
 * this sits on: every host listener is added to one shared `h\0<channel>` key (`src/agent/bus.ts:93,116`),
 * so a store-per-conversation would put one listener per conversation on each of the nine names and print
 * `MaxListenersExceededWarning` past ~10 conversations — the residual `bus.ts:76-81` documents and
 * deliberately refuses to silence with `setMaxListeners`. The listener is process-wide; the conversation is
 * the handler's second argument (`bus.ts:17`), which is the attribution the routing is built on.
 *
 * An id with no store is dropped silently, never thrown (decision 13): `src/agent/runtime.ts:166` mints
 * `session:<uuid>` for a session nobody gave a conversation id to — a review fork is the live case — and a
 * fork's agents are not somebody else's fleet. Throwing would be worse than useless: pi's bus wrapper
 * catches a handler error and logs it (`core/event-bus.js`), so the only thing a throw would produce is an
 * error line on an emit that was behaving normally.
 *
 * Nothing unsubscribes, and that is the design: these nine outlive every conversation and route to
 * whichever stores exist when an emit arrives.
 */
export function installFleetBus(): void {
	if (fleetBusInstalled) return;
	fleetBusInstalled = true;
	const bus = flypiEventBus();
	for (const channel of FLEET_CHANNELS) {
		bus.on(channel, (data, conversationId) => {
			stores.get(conversationId)?.apply(channel, data);
		});
	}
}

/**
 * The store for this conversation, created on first use — one per conversation, so opening it again
 * returns the one the router already routes to instead of a second row set whose timer nobody can reach.
 */
export function openFleet(conversationId: string, options: FleetStoreOptions): FleetStore {
	const existing = stores.get(conversationId);
	if (existing) return existing;
	const store = createFleetStore(options);
	stores.set(conversationId, store);
	return store;
}

/** Drop the store (the conversation's teardown reaches this, T46.4.4); an emit for the id routes nowhere. */
export function closeFleet(conversationId: string): void {
	stores.get(conversationId)?.close();
	stores.delete(conversationId);
}
