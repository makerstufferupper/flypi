/**
 * T46.4 — the fleet: what this conversation's subagents are, were, and are doing
 * (`.scratch/plans/t46-subagents-plan.md` §T46.4, `.scratch/plans/t46-4-plan.md`).
 *
 * This file is the fleet: a pure reducer and the store that keeps one per conversation. `reduceFleet`
 * below is rows in, rows out; `FleetStore` (`openFleet`, `closeFleet`, `installFleetBus`) owns the
 * subscription, the availability timer and the push. Neither writes anything to disk — decision 4,
 * because `subagents:disposed` names no agent (its payload is `{}`, `$SA/src/index.ts:1152`) and the
 * source a reload reconstructs from is the extension's own session entries, so a snapshot flushed on
 * teardown would be one nobody reads.
 *
 * `$SA` = `~/.pi/agent/npm/node_modules/@tintinweb/pi-subagents`, read here at 0.26.2.
 */
import { flypiEventBus } from "./bus.ts";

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
	 * Called after anything a snapshot would show changed — a row or the availability. It takes nothing:
	 * the reader re-reads `snapshot()`, which is the value the frame will carry, so a snapshot handed over
	 * here would be a second copy of something the caller can already take (and T46.4.5's coalescer and
	 * T46.4.6's redaction both hang off that one reader).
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
	 * The current availability and rows. `agents` is the object the store holds, not a copy:
	 * `reduceFleet` replaces it wholesale on a change, so a reader never sees half an event and this
	 * stays cheap enough to call per push. **Read-only for the caller**: it is the store's own record, and
	 * `reduceFleet` is copy-on-write, so a mutation here rewrites the store's state rather than a copy.
	 */
	snapshot(): SubagentsSnapshot;
	/** Fold one `subagents:*` emit in. The process-wide router routes here; nothing else needs to. */
	apply(channel: string, data: unknown): void;
	/** Reopen the availability question — `unknown` with a fresh window, the fleet itself untouched. */
	rearm(): void;
	/**
	 * Stop the availability timer. `closeFleet` calls it, and after that the store is nobody's route: a
	 * handle still held in a caller's closure pushes into a conversation that no longer exists, so `apply`
	 * and `rearm` do nothing once closed. `snapshot` keeps answering, with the state close left behind.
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

function createFleetStore(options: FleetStoreOptions): FleetStore {
	const clock = options.now ?? Date.now;
	let rows: Record<string, FleetRow> = {};
	let availability: FleetAvailability = "unknown";
	let timer: ReturnType<typeof setTimeout> | undefined;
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
		if (changed) options.push();
	};
	// Arms the first window. Nothing has changed, so nothing pushes: whoever opened this store has the
	// snapshot and no listener is attached to it yet.
	setAvailability("unknown");
	return {
		snapshot: () => ({ availability, agents: rows }),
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
			// `:compacted` and every unknown channel land here too — the reducer says so by returning.
			if (next === rows) return;
			rows = next;
			options.push();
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
