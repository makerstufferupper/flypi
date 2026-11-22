/**
 * T46.4.1 — the fleet reducer, driven only by recorded events (.scratch/plans/t46-4-plan.md T46.4.1).
 *
 * Every payload here is one the extension actually emitted: `tests/fixtures/subagents/events.json`
 * is copied out of `.scratch/live/t46-spike-run.log`, and the two children in it are the two agents
 * that reached that run's bus in `:usage` and nowhere else — under 0.26.0 an owned child announced on
 * no lifecycle channel at all (installed 0.26.2 does; `reduceFleet` has the refs). Either way the row
 * has to read the tree right from whichever channel names the child first, and the tree is the panel.
 *
 * `now` is passed explicitly in these tests: the reducer stamps a timestamp only when the payload
 * carries none (see `reduceFleet`), and the recorded payloads are from 0.26.0, which carried none on
 * `:started`/`:completed`. Passing it keeps the assertions about time from depending on the clock.
 *
 * The last section is T46.4.2: the stateful half (`FleetStore`, `openFleet`, `closeFleet`,
 * `installFleetBus`) driven through the real process router, not a fake one.
 *
 * Two honest gaps, both written in the fixture's own `note`: its `:completed` carries a `usage` block the
 * harness log clipped away, completed from the shipped payload shape rather than from logged bytes; and
 * the run was 0.26.0, where a nested child reached this bus in `:usage` alone, so the 0.26.2 lifecycle
 * payloads for those children are the recorded bytes on the channel 0.26.2 emits them on.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { flypiEventBus } from "../../src/agent/bus.ts";
import { closeFleet, type FleetStore, installFleetBus, openFleet, reduceFleet, type FleetRow } from "../../src/agent/fleet.ts";

interface Recorded {
	channel: string;
	log?: string;
	source?: string;
	data: Record<string, unknown>;
}

interface Fixture {
	note: string;
	backgroundAgent: Recorded[];
	usageOnlyChildren: Recorded[];
	emptyPayloads: Recorded[];
}

const fixture = JSON.parse(readFileSync(join(import.meta.dirname, "..", "fixtures", "subagents", "events.json"), "utf8")) as Fixture;

const NOW = 1_764_000_000_000;
/** The one background spawn recorded end to end (log:112,113,125,127). */
const SPAWNED = "1cccd36f-2429-475";
/** The depth-2 child that only ever appeared in a `:usage` payload (log:179). */
const NESTED = "1238c94a-94cb-400";
/** The workflow member that only ever appeared in a `:usage` payload (log:201). */
const MEMBER = "fd627aed-3b53-447";

const [started, created, usageTop, completed] = fixture.backgroundAgent as [Recorded, Recorded, Recorded, Recorded];
const [usageNested, usageWorkflow] = fixture.usageOnlyChildren as [Recorded, Recorded];

/** Run events through the reducer in order, from an empty fleet unless one is given. */
function feed(events: readonly Recorded[], rows: Record<string, FleetRow> = {}): Record<string, FleetRow> {
	let out: Record<string, FleetRow> = rows;
	for (const event of events) out = reduceFleet(out, event.channel, event.data, NOW);
	return out;
}

/** The `totalTokens` of a row's `usage`, which the reducer keeps verbatim and untyped. */
function totalTokens(usage: unknown): number | undefined {
	return typeof usage === "object" && usage !== null ? (usage as { totalTokens?: number }).totalTokens : undefined;
}

describe("reduceFleet — the recorded top-level spawn", () => {
	it("keys a row off :started and merges :created's isBackground into it", () => {
		const rows = feed([started!, created!]);
		expect(Object.keys(rows)).toEqual([SPAWNED]);
		const row = rows[SPAWNED]!;
		expect(row.id).toBe(SPAWNED);
		expect(row.type).toBe("general-purpose");
		expect(row.description).toBe("read SPIKE.md");
		expect(row.status).toBe("running");
		// The recorded payload carries no `startedAt` (0.26.0), so the reducer's own clock is the row's start.
		expect(row.startedAt).toBe(NOW);
		expect(row.isBackground).toBe(true);
		expect(row.depth).toBe(1);
		expect(row.parentAgentId).toBeUndefined();
		expect(row.workflowId).toBeUndefined();
		expect(row.completedAt).toBeUndefined();
		expect(row.result).toBeUndefined();
	});

	it("does not care whether :started or :created arrives first", () => {
		// `:created` never creates a row (decision 15), so arriving first it is a no-op — and the row
		// `:started` then mints is the same row the recorded order minted.
		expect(reduceFleet({}, created!.channel, created!.data, NOW)).toEqual({});
		const rows = feed([created!, started!]);
		expect(Object.keys(rows)).toEqual([SPAWNED]);
		const row = rows[SPAWNED]!;
		expect({ type: row.type, description: row.description, status: row.status, startedAt: row.startedAt }).toEqual({
			type: "general-purpose",
			description: "read SPIKE.md",
			status: "running",
			startedAt: NOW,
		});
		// The one field the order can cost: `isBackground` rides on `:created` alone
		// ($SA/src/index.ts:1187,1459,2286) and a `:created` that arrives first has no row to merge into.
		// Every site that emits that order is followed by `:usage`, so the row is otherwise the same row
		// either way — the shortcut is written down on the `:created` arm.
		expect(row.isBackground).toBeUndefined();
	});

	it("takes depth, model, thinking and usage from :usage, and the report from :completed", () => {
		const row = feed(fixture.backgroundAgent)[SPAWNED]!;
		expect(row.depth).toBe(1);
		expect(row.model).toBe("macstrata/qwen3.8-flash-next-unsloth-ud-q4_k_xl");
		expect(row.thinking).toBe("medium");
		expect(row.requestedThinking).toBeUndefined();
		// The running row's `usage` is the `:usage` payload's own; the finished row's is the completion
		// payload's lifetime total, which is the next test.
		expect(feed([started!, usageTop!])[SPAWNED]!.usage).toEqual(usageTop!.data.usage);
		expect(row.usage).toEqual(completed!.data.usage);
		expect(row.status).toBe("completed");
		expect(row.toolUses).toBe(1);
		expect(row.durationMs).toBe(8517);
		expect(row.result).toBe("There are **2** markdown headings in SPIKE.md: `# SPIKE` and `## Detail`.");
		expect(row.error).toBeUndefined();
		// The recorded `:completed` carries no `completedAt` either; the row is stamped on the way in.
		expect(row.completedAt).toBe(NOW);
	});

	it("a finished row reports the lifetime total, not the last :usage message", () => {
		// `:usage` fires per assistant message and `:completed` carries the lifetime figure — the recorded
		// agent's two messages totalled 4575 (log:125) then 4663 (log:126), and its `:completed` reports 9238
		// (log:127), which is their sum. `$SA/src/index.ts:586-590`: the lifecycle events "carry spend once,
		// at the end" and `:usage` is the live stream for "anyone keeping their own ledger", i.e. a sum. The
		// row used to end at 4663: one message's spend, labelled the agent's.
		const running = feed([started!, usageTop!]);
		expect(totalTokens(running[SPAWNED]!.usage)).toBe(4575);
		// log:126's payload, quoted into the test because the fixture carries only the first :usage.
		const second = reduceFleet(running, usageTop!.channel, { ...usageTop!.data, usage: { ...(usageTop!.data.usage as object), input: 44, output: 45, cacheRead: 4574, totalTokens: 4663 } }, NOW);
		expect(totalTokens(second[SPAWNED]!.usage)).toBe(4663);
		const done = reduceFleet(second, completed!.channel, completed!.data, NOW);
		expect(totalTokens(done[SPAWNED]!.usage)).toBe(9238);
		// A completion that names no usage keeps the running row's, rather than erasing it.
		expect(totalTokens(reduceFleet(second, completed!.channel, { id: SPAWNED, status: "completed" }, NOW)[SPAWNED]!.usage)).toBe(4663);
	});

	it("an RPC spawn is keyed with no :created at all", () => {
		// $SA/docs/rpc.md:378: an RPC-spawned agent emits no top-level `subagents:created`. The same
		// recorded events minus that one are that agent.
		const rpc = fixture.backgroundAgent.filter((event) => event.channel !== "subagents:created");
		expect(rpc).toHaveLength(3);
		const rows = feed(rpc);
		expect(Object.keys(rows)).toEqual([SPAWNED]);
		const row = rows[SPAWNED]!;
		expect(row.status).toBe("completed");
		expect(row.result).toContain("2** markdown headings");
		expect(row.isBackground).toBeUndefined();
		// And the half of the name the filter above cannot prove: `:created` alone, for an id no row has,
		// mints nothing (decision 15). Dropping it into the minting set has to cost this test its green.
		expect(reduceFleet({}, created!.channel, { ...created!.data, id: "a-fresh-id" }, NOW)).toEqual({});
	});

	it("takes its status from the payload on :failed", () => {
		// `:failed` never fired in the spike run (.scratch/live/t46-spike.md:494-495), so this is the
		// recorded `:completed` payload on the other side of the split at $SA/src/index.ts:514-515.
		const rows = feed([started!, { ...completed!, channel: "subagents:failed", data: { ...completed!.data, status: "error", error: "upstream 400" } }]);
		const row = rows[SPAWNED]!;
		expect(row.status).toBe("error");
		expect(row.error).toBe("upstream 400");
		expect(row.result).toContain("2** markdown headings");
	});

	it("stamps steeredAt on a row that exists, whichever steer shape arrives", () => {
		const rows = feed([started!]);
		// The thin shape, $SA/src/index.ts:3114,3120 — and `:steered` was never observed live
		// (.scratch/live/t46-spike.md:494-495), so both shapes come from the source.
		const thin = reduceFleet(rows, "subagents:steered", { id: SPAWNED, message: "use the other file" }, NOW);
		expect(thin[SPAWNED]!.steeredAt).toBe(NOW);
		expect(thin[SPAWNED]!.status).toBe("running");
		// The full shape, $SA/src/index.ts:619, is a whole SubagentInfo plus `message`: it carries a
		// status and a completedAt of its own, and a steer must not act on either.
		const full = { ...completed!.data, message: "use the other file" };
		const thick = reduceFleet(rows, "subagents:steered", full, NOW);
		expect(thick[SPAWNED]!.steeredAt).toBe(NOW);
		expect(thick[SPAWNED]!.status).toBe("running");
		expect(thick[SPAWNED]!.completedAt).toBeUndefined();
		// A steer for an id nobody has says nothing about this fleet.
		expect(reduceFleet(rows, "subagents:steered", { id: "nobody-home", message: "x" }, NOW)).toBe(rows);
	});
});

describe("reduceFleet — the children that arrive in :usage alone", () => {
	it("a workflow child appears from :usage alone", () => {
		const rows = reduceFleet({}, usageWorkflow!.channel, usageWorkflow!.data, NOW);
		expect(Object.keys(rows)).toEqual([MEMBER]);
		const row = rows[MEMBER]!;
		expect(row.workflowId).toBe("wf_b69b778d3ecf");
		// A workflow member is not a nested child in this event (t46-spike.md:241-245).
		expect(row.parentAgentId).toBeUndefined();
		expect(row.depth).toBe(1);
		expect(row.status).toBe("running");
		expect(row.type).toBe("general-purpose");
		expect(row.description).toBe("Say the word alpha.");
		expect(row.model).toBe("macstrata/qwen3.8-flash-next-unsloth-ud-q4_k_xl");
		expect(row.thinking).toBe("medium");
		expect(row.usage).toEqual(usageWorkflow!.data.usage);
		expect(row.startedAt).toBe(NOW);
	});

	it("a nested child appears from :usage alone, with parentAgentId and no workflowId", () => {
		const row = feed([usageNested!])[NESTED]!;
		expect(row.parentAgentId).toBe("331f4a93-a695-40f");
		expect(row.workflowId).toBeUndefined();
		expect(row.depth).toBe(2);
		expect(row.description).toBe("Read SPIKE.md and answer");
		expect(row.status).toBe("running");
	});

	it("a child that announces on :started already knows where it sits in the tree", () => {
		// 0.26.2: the parent's manager emits `:created`+`:started` for a nested or workflow agent
		// ($SA/src/index.ts:551-559, `CHANGELOG.md:12`, $SA/docs/rpc.md:171), and `toSubagentInfo` puts
		// `depth`, `parentAgentId` and `workflowId` on every lifecycle payload
		// ($SA/src/subagent-info.ts:81-83). Reading only `type`/`description` there, with `depth` hardcoded
		// to 1, mints this row as top level and leaves the tree flat until its first `:usage` — forever, if
		// it never produces an assistant message. The payloads are the recorded children's bytes on the
		// channel 0.26.2 carries them on; the fixture's `note` says which bytes are recorded.
		const row = feed([{ channel: "subagents:started", data: { ...usageNested!.data } }])[NESTED]!;
		expect(row.depth).toBe(2);
		expect(row.parentAgentId).toBe("331f4a93-a695-40f");
		expect(row.workflowId).toBeUndefined();
		expect(row.status).toBe("running");
		expect(row.startedAt).toBe(NOW);
		// A workflow member is a `workflowId` and a depth, and no parent (`t46-spike.md:241-245`).
		const member = feed([{ channel: "subagents:started", data: { ...usageWorkflow!.data } }])[MEMBER]!;
		expect(member.workflowId).toBe("wf_b69b778d3ecf");
		expect(member.depth).toBe(1);
		expect(member.parentAgentId).toBeUndefined();
	});

	it("fills a row from :usage without overwriting what a lifecycle event already said", () => {
		const rows = feed([started!, usageTop!]);
		expect(rows[SPAWNED]!.description).toBe("read SPIKE.md");
		expect(rows[SPAWNED]!.status).toBe("running");
		// A `:usage` that arrives after the agent finished must not restart it.
		const after = feed([started!, completed!, usageTop!]);
		expect(after[SPAWNED]!.status).toBe("completed");
		expect(after[SPAWNED]!.completedAt).toBe(NOW);
		expect(after[SPAWNED]!.usage).toEqual(usageTop!.data.usage);
		// The non-clobber is only observable when the two payloads *disagree*, and every recorded pair for
		// this spawn agrees — which is how the guard survived being deleted. Here they disagree, and the row
		// keeps the name the lifecycle event gave it.
		const renamed = reduceFleet(rows, usageTop!.channel, { ...usageTop!.data, type: "researcher", description: "renamed by a later payload" }, NOW);
		expect(renamed[SPAWNED]!.description).toBe("read SPIKE.md");
		expect(renamed[SPAWNED]!.type).toBe("general-purpose");
	});
});

describe("reduceFleet — what it refuses to do", () => {
	it("a payload with no id is dropped and does not throw", () => {
		const rows: Record<string, FleetRow> = {};
		const malformed: unknown[] = [{}, { type: "general-purpose" }, { id: "" }, { id: 7 }, { id: null }, null, undefined, "nope", 42, []];
		for (const channel of ["subagents:started", "subagents:created", "subagents:usage", "subagents:completed", "subagents:failed", "subagents:steered"]) {
			for (const data of malformed) {
				expect(reduceFleet(rows, channel, data, NOW)).toBe(rows);
			}
		}
		expect(rows).toEqual({});
	});

	it("returns the identical object for a channel it does not know", () => {
		const rows = feed(fixture.backgroundAgent);
		// A payload the reducer *would* act on, on a channel it does not: the channel decides.
		// `subagents:workflow` and `subagents:scheduled` are in the extension's own channel list and
		// never fired in the spike run (t46-spike.md:490-495); nothing renders them, so nothing keys a row off them.
		// `:compacted` is known and deliberately dropped: it has no fixture and nothing renders it.
		for (const channel of ["subagents:compacted", "subagents:workflow", "subagents:scheduled", "subagents:settings_loaded", "session_start", ""]) {
			expect(reduceFleet(rows, channel, started!.data, NOW)).toBe(rows);
		}
	});

	it("subagents:disposed {} invents no row", () => {
		// R1: `:disposed`'s payload is `{}` ($SA/src/index.ts:1152). A reducer that treated every
		// `subagents:*` payload as an agent record would key a row named `undefined`.
		const rows = feed(fixture.backgroundAgent);
		for (const event of [...fixture.emptyPayloads, { channel: "subagents:disposed", data: {} } as Recorded]) {
			const next = reduceFleet(rows, event.channel, event.data, NOW);
			expect(next).toBe(rows);
			expect(Object.keys(next)).toEqual([SPAWNED]);
			expect(next["undefined" as keyof FleetRow]).toBeUndefined();
			expect(reduceFleet({}, event.channel, event.data, NOW)).toEqual({});
		}
	});

	it("never creates a row from :created, :completed, :failed or :steered alone", () => {
		for (const event of [created!, completed!, { ...completed!, channel: "subagents:failed" } as Recorded, { channel: "subagents:steered", data: { id: SPAWNED, message: "x" } } as Recorded]) {
			expect(reduceFleet({}, event.channel, event.data, NOW)).toEqual({});
		}
	});

	it("a name the fleet object merely inherits never mints a row", () => {
		// The gate asked `rows[id]`, and `rows["__proto__"]`, `rows["constructor"]` and `rows["toString"]` are
		// all truthy off a plain object, so those ids walked straight past the gate and patched a row into
		// existence on a channel that must never create one. No UUID reads like that today; T46.4.3 keys
		// rows off ids read out of persisted session entries, which is transcript content.
		const rows: Record<string, FleetRow> = {};
		for (const id of ["__proto__", "constructor", "toString"]) {
			expect(reduceFleet(rows, "subagents:steered", { id, message: "x" }, NOW)).toBe(rows);
			expect(reduceFleet(rows, "subagents:completed", { id, status: "completed" }, NOW)).toBe(rows);
			expect(reduceFleet(rows, "subagents:created", { id, type: "general-purpose" }, NOW)).toBe(rows);
		}
		expect(Object.keys(rows)).toHaveLength(0);
	});

	it("keeps the caller's object when an event changes nothing", () => {
		// The identity the coalescer in T46.4.5 reads: an event applied a second time returns the very
		// object it was handed, not an equal one.
		let rows: Record<string, FleetRow> = {};
		for (const event of fixture.backgroundAgent) {
			rows = reduceFleet(rows, event.channel, event.data, NOW);
			expect(reduceFleet(rows, event.channel, event.data, NOW)).toBe(rows);
		}
		expect(Object.keys(rows)).toEqual([SPAWNED]);
	});

	it("re-opens a finished row when :started announces the id again", () => {
		// A detached resume re-announces an existing id ($SA/src/index.ts:554-556, :1459), so a second
		// `:started` is not a no-op: the row runs again, and its start survives — the payload carries one
		// in 0.26.2, and here the row does.
		const done = feed(fixture.backgroundAgent);
		const resumed = reduceFleet(done, "subagents:started", started!.data, NOW);
		expect(resumed).not.toBe(done);
		expect(resumed[SPAWNED]!.status).toBe("running");
		expect(resumed[SPAWNED]!.startedAt).toBe(NOW);
		expect(resumed[SPAWNED]!.completedAt).toBe(NOW);
	});

	it("reads a malformed row out of a well-keyed payload without throwing", () => {
		// A payload can carry a key whose value is `undefined` — the recorded `:completed` logs
		// `keys=…,error,…` while `JSON.stringify` drops the key (.scratch/spike/t46-0-spike.ts:275) — so
		// every field is read by type, not by presence.
		const rows = feed([{ channel: "subagents:started", data: { id: SPAWNED, type: undefined, description: undefined, startedAt: "yesterday" } }]);
		expect(rows[SPAWNED]!.type).toBe("");
		expect(rows[SPAWNED]!.description).toBe("");
		expect(rows[SPAWNED]!.startedAt).toBe(NOW);
		const next = reduceFleet(rows, "subagents:usage", { id: SPAWNED, depth: "deep", model: 5, thinking: {}, usage: "nope", requestedThinking: undefined }, NOW);
		const row = next[SPAWNED]!;
		expect(row.depth).toBe(1);
		expect(row.model).toBeUndefined();
		expect(row.thinking).toBeUndefined();
		expect(row.usage).toBeUndefined();
		expect(row.requestedThinking).toBeUndefined();
		const done = reduceFleet(next, "subagents:completed", { id: SPAWNED, status: 7, durationMs: {}, toolUses: [], result: 3, error: null }, NOW);
		expect(done[SPAWNED]!.status).toBe("completed");
		expect(done[SPAWNED]!.durationMs).toBeUndefined();
		expect(done[SPAWNED]!.toolUses).toBeUndefined();
		expect(done[SPAWNED]!.result).toBeUndefined();
		expect(done[SPAWNED]!.error).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// T46.4.2 — the store: one process-wide subscription, routed by conversation
// ---------------------------------------------------------------------------

/**
 * The stateful half, driven through the **real** router (`src/agent/bus.ts`), the way
 * `tests/agent/event-bus.test.ts:82,123,211` drives the bus itself.
 *
 * Every emit here goes through a conversation's own `view()`, because `bus.ts:48-52` makes the host handle
 * deliberately asymmetric: `on(...)` hears what a conversation emits and *never* what the host emitted
 * **into** one conversation with `emitTo`. A row that drove the store through `emitTo` would therefore
 * prove only that nothing arrived — so one row below pins that asymmetry for the store, and the rest emit
 * the way an extension does.
 *
 * Delivery is synchronous: `core/event-bus.js` emits on a Node `EventEmitter`, whose `async` wrapper calls
 * the handler before it first awaits, so a row asserts on the same tick it emitted on. The bus and its
 * subscriptions are process-wide and never removed, so every row uses conversation ids nothing else uses
 * and drops its own stores in `afterEach`; `installFleetBus()` being idempotent is what makes calling it
 * from every row correct rather than cumulative (decision 12).
 */
describe("FleetStore — routed by conversation over the real router", () => {
	/** The ids this row opened, dropped afterwards so no store outlives the conversation it was routed for. */
	const opened: string[] = [];

	/** Open a store the way `session-registry.ts` will (T46.4.4), and remember to drop it. */
	function open(conversationId: string, push = (): void => {}): FleetStore {
		opened.push(conversationId);
		return openFleet(conversationId, { push, now: () => NOW });
	}

	/** Emit as an extension does: from inside the conversation, on its own view of the process bus. */
	function emit(conversationId: string, channel: string, data: unknown): void {
		flypiEventBus().view(conversationId).emit(channel, data);
	}

	afterEach(() => {
		for (const id of opened) closeFleet(id);
		opened.length = 0;
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("two conversations carry two independent fleets", () => {
		installFleetBus();
		let pushesA = 0;
		let pushesB = 0;
		const a = open("fleet-independent-a", () => {
			pushesA += 1;
		});
		const b = open("fleet-independent-b", () => {
			pushesB += 1;
		});
		emit("fleet-independent-a", started!.channel, started!.data);
		expect(Object.keys(a.snapshot().agents)).toEqual([SPAWNED]);
		expect(b.snapshot().agents).toEqual({});
		expect(pushesB).toBe(0);
		// And the other way round: B's depth-2 child does not appear in A's fleet.
		emit("fleet-independent-b", usageNested!.channel, usageNested!.data);
		expect(Object.keys(b.snapshot().agents)).toEqual([NESTED]);
		expect(Object.keys(a.snapshot().agents)).toEqual([SPAWNED]);
		expect(pushesA).toBe(1);
		expect(pushesB).toBe(1);
	});

	it("hears what the conversation emits and not what the host emits into it", () => {
		installFleetBus();
		let pushes = 0;
		const id = "fleet-host-direction";
		const store = open(id, () => {
			pushes += 1;
		});
		// The host speaking into one conversation (`bus.ts`'s `emitTo`, which skips the `h\0` key on
		// purpose) is not something that conversation's extensions said, so it is not a fleet event.
		flypiEventBus().emitTo(id, started!.channel, { ...started!.data, id: "host-emitted-agent" });
		expect(pushes).toBe(0);
		expect(Object.keys(store.snapshot().agents)).toEqual([]);
		emit(id, started!.channel, started!.data);
		expect(Object.keys(store.snapshot().agents)).toEqual([SPAWNED]);
	});

	it("opens unknown, and the snapshot is exactly an availability and the agents", () => {
		installFleetBus();
		const store = open("fleet-snapshot");
		expect(store.snapshot()).toEqual({ availability: "unknown", agents: {} });
	});

	it("subagents:ready resolves availability to available", () => {
		installFleetBus();
		const a = open("fleet-ready-a");
		const b = open("fleet-ready-b");
		// The payload is `{}` ($SA/src/index.ts:847): it resolves the question and answers nothing else,
		// so it must not mint a row either (R1).
		emit("fleet-ready-a", "subagents:ready", {});
		expect(a.snapshot().availability).toBe("available");
		expect(a.snapshot().agents).toEqual({});
		// The other conversation never heard it: `:ready` is this conversation's extension introducing
		// itself, not a process-wide fact (decision 7, per-conversation).
		expect(b.snapshot().availability).toBe("unknown");
	});

	it("availability resolves to unavailable when nothing answers", () => {
		vi.useFakeTimers();
		installFleetBus();
		let pushes = 0;
		const store = open("fleet-timeout", () => {
			pushes += 1;
		});
		expect(store.snapshot().availability).toBe("unknown");
		// 5 000 ms, and it is the expiry that answers: a session that excludes pi-subagents is
		// indistinguishable from pi-subagents not being installed at all ($SA/docs/rpc.md:374-376).
		vi.advanceTimersByTime(4_999);
		expect(store.snapshot().availability).toBe("unknown");
		expect(pushes).toBe(0);
		vi.advanceTimersByTime(2);
		expect(store.snapshot().availability).toBe("unavailable");
		expect(pushes).toBe(1);
	});

	// The choice, pinned: a `:ready` that arrives **after** the window expired resolves the store to
	// `available`. The timeout is a stand-in for an answer that has not come yet (decision 7), and the
	// answer arriving is strictly better evidence than its absence — `rpc.md:374-376` asks for "treat
	// expiry as 'not available here'" to keep a panel from waiting forever, not to keep it wrong once the
	// extension introduces itself. A slow extension is not an absent one; the alternative would strand a
	// live fleet behind a 5 s race that the extension never agreed to win. `:ready` also disarms the
	// window rather than restarting it, so a resolved state stays resolved.
	it("a late :ready after the timeout recovers availability to available", () => {
		vi.useFakeTimers();
		installFleetBus();
		const store = open("fleet-late-ready");
		vi.advanceTimersByTime(5_001);
		expect(store.snapshot().availability).toBe("unavailable");
		emit("fleet-late-ready", "subagents:ready", {});
		expect(store.snapshot().availability).toBe("available");
		vi.advanceTimersByTime(5_000);
		expect(store.snapshot().availability).toBe("available");
	});

	it("rearm() puts availability back to unknown and re-arms the timer", () => {
		vi.useFakeTimers();
		installFleetBus();
		const store = open("fleet-rearm");
		emit("fleet-rearm", "subagents:ready", {});
		expect(store.snapshot().availability).toBe("available");
		// The reload path re-binds the extension (`session-registry.ts:292-306`), so the question is open
		// again and a new `:ready` has a fresh window to arrive in (decision 7).
		store.rearm();
		expect(store.snapshot().availability).toBe("unknown");
		vi.advanceTimersByTime(4_999);
		expect(store.snapshot().availability).toBe("unknown");
		vi.advanceTimersByTime(2);
		expect(store.snapshot().availability).toBe("unavailable");
		// The rows survive a rearm: it reopens the availability question, not the fleet.
		expect(store.snapshot().agents).toEqual({});
	});

	it("an emit for a conversation with no store does not throw", () => {
		installFleetBus();
		// Decision 13: only registry conversations have a store, and `src/agent/runtime.ts:166` mints
		// `session:<uuid>` for anything else — a review fork's scope is the live case. `not.toThrow()`
		// alone would pass on an implementation that threw, because pi's bus wrapper catches and logs a
		// handler error (`core/event-bus.js`), so the silence is the assertion.
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(() => emit("session:nobody-home", started!.channel, started!.data)).not.toThrow();
		expect(() => emit("session:nobody-home", "subagents:ready", {})).not.toThrow();
		expect(errors).not.toHaveBeenCalled();
	});

	it("installFleetBus() twice subscribes once", () => {
		// Decision 12: nine subscriptions for the process, not nine per conversation — one listener per
		// conversation on a shared channel name is the `MaxListenersExceededWarning` `bus.ts:70-77`
		// documents and refuses to silence.
		installFleetBus();
		installFleetBus();
		let pushes = 0;
		const store = open("fleet-double-install", () => {
			pushes += 1;
		});
		emit("fleet-double-install", started!.channel, started!.data);
		expect(pushes).toBe(1);
		emit("fleet-double-install", usageTop!.channel, usageTop!.data);
		expect(pushes).toBe(2);
		expect(store.snapshot().agents[SPAWNED]!.model).toBe(usageTop!.data.model);
		// A second set of subscriptions hides behind both rows above, which is worth saying out loud: two
		// listeners for one emit both call `apply`, and `reduceFleet` hands back the object it was given the
		// second time, so a double install still pushes exactly once. What a duplicate cannot hide behind is
		// a clock that moves between the two calls — `:steered` stamps `steeredAt` with the store's own clock
		// because neither payload shape carries a time (`$SA/src/index.ts:619,3114`) — so one steer reaching
		// one store twice, twice apart, is one push for one subscription and two pushes for two.
		let tick = 0;
		let steers = 0;
		const id = "fleet-double-install-steer";
		opened.push(id);
		const ticking = openFleet(id, {
			push: () => {
				steers += 1;
			},
			now: () => ++tick,
		});
		emit(id, started!.channel, started!.data);
		expect(steers).toBe(1);
		emit(id, "subagents:steered", { id: SPAWNED, message: "once" });
		expect(steers).toBe(2);
		expect(ticking.snapshot().agents[SPAWNED]!.steeredAt).toBe(2);
	});

	it("the store pushes on a change and not on a no-op", () => {
		installFleetBus();
		let pushes = 0;
		const id = "fleet-push";
		const store = open(id, () => {
			pushes += 1;
		});
		const emitRow = (event: Recorded): void => {
			emit(id, event.channel, event.data);
		};
		emitRow(started!);
		expect(pushes).toBe(1);
		// The same event again: `reduceFleet` hands back the identical object, and that identity is what
		// lets the store skip a push instead of comparing snapshots (decision 1, T46.4.5's coalescer).
		emitRow(started!);
		expect(pushes).toBe(1);
		emitRow(created!);
		expect(pushes).toBe(2);
		emitRow(created!);
		expect(pushes).toBe(2);
		// `:disposed` and `:compacted` say nothing about this fleet (decision 4), so they push nothing.
		emit("fleet-push", "subagents:disposed", {});
		emit(id, "subagents:compacted", started!.data);
		expect(pushes).toBe(2);
		// Availability is part of the snapshot, so resolving it is a change a reader is owed — once.
		emit(id, "subagents:ready", {});
		expect(pushes).toBe(3);
		emit(id, "subagents:ready", {});
		expect(pushes).toBe(3);
		expect(store.snapshot().availability).toBe("available");
	});

	it("the store passes its own clock to the reducer, not the module default", () => {
		installFleetBus();
		const id = "fleet-clock";
		opened.push(id);
		const store = openFleet(id, { push: () => {}, now: () => 1_000 });
		// A row first seen in `:usage` has no timestamp but the store's (`$SA/src/index.ts:603-617` carries
		// none), and the reducer's `now = Date.now()` default would stamp this with wall-clock ms — two
		// events in one tick differing by milliseconds, which T46.4.5's coalescer reads as a change.
		emit(id, usageNested!.channel, usageNested!.data);
		expect(store.snapshot().agents[NESTED]!.startedAt).toBe(1_000);
	});

	it("closeFleet drops the store and its conversation stops routing", () => {
		installFleetBus();
		let pushes = 0;
		const id = "fleet-close";
		// No `now` here: the default clock is the path the registry takes, and nothing below reads a time.
		opened.push(id);
		const store = openFleet(id, { push: () => {
			pushes += 1;
		} });
		emit(id, started!.channel, started!.data);
		expect(pushes).toBe(1);
		closeFleet(id);
		emit(id, usageTop!.channel, usageTop!.data);
		expect(pushes).toBe(1);
		expect(store.snapshot().agents[SPAWNED]!.model).toBeUndefined();
	});

	// What `close()` owes the caller that still holds the handle. `closeFleet` removes the route, but the
	// store object lives on in whatever closed it — and the next sub-task reaches `closeFleet` from the
	// conversation's dispose latch, beside the `rearm()` that a reload calls. A store that is nobody's
	// route must not arm a window that fires five seconds later and pushes into a conversation whose
	// listener set is gone, and it must not fold new events into rows no reader will ever ask for.
	it("close() disarms the availability window, so nothing expires and nothing pushes", () => {
		vi.useFakeTimers();
		installFleetBus();
		let pushes = 0;
		const id = "fleet-close-timer";
		const store = open(id, () => {
			pushes += 1;
		});
		expect(vi.getTimerCount()).toBe(1);
		closeFleet(id);
		// The timer goes with the route. `getTimerCount()` is the direct claim: no window is left armed.
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(5_001);
		expect(store.snapshot().availability).toBe("unknown");
		expect(pushes).toBe(0);
	});

	it("rearm() after close() does not re-arm the discovery window", () => {
		vi.useFakeTimers();
		installFleetBus();
		let pushes = 0;
		const id = "fleet-close-rearm";
		const store = open(id, () => {
			pushes += 1;
		});
		emit(id, "subagents:ready", {});
		expect(store.snapshot().availability).toBe("available");
		closeFleet(id);
		store.rearm();
		// Availability stays where close left it, and no fresh window opens for it to be wrong in.
		expect(store.snapshot().availability).toBe("available");
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(5_001);
		expect(store.snapshot().availability).toBe("available");
		expect(pushes).toBe(1);
	});

	it("apply() after close() folds nothing in", () => {
		installFleetBus();
		let pushes = 0;
		const id = "fleet-close-apply";
		const store = open(id, () => {
			pushes += 1;
		});
		emit(id, started!.channel, started!.data);
		expect(Object.keys(store.snapshot().agents)).toEqual([SPAWNED]);
		expect(pushes).toBe(1);
		closeFleet(id);
		// Straight at the handle rather than through the bus: the router stopped routing that id at close,
		// so an emit would prove only that. This is the emit that reaches a store still held in a closure.
		store.apply(usageTop!.channel, usageTop!.data);
		expect(Object.keys(store.snapshot().agents)).toEqual([SPAWNED]);
		expect(store.snapshot().agents[SPAWNED]!.model).toBeUndefined();
		expect(pushes).toBe(1);
	});

	it("snapshot() after close() still answers, with the state close left behind", () => {
		installFleetBus();
		const id = "fleet-close-snapshot";
		const store = open(id);
		emit(id, started!.channel, started!.data);
		closeFleet(id);
		// Closing stops the routing and the timer, not the reading: a page that takes one last snapshot
		// during teardown gets the last known state instead of an exception.
		expect(() => store.snapshot()).not.toThrow();
		expect(store.snapshot().availability).toBe("unknown");
		expect(Object.keys(store.snapshot().agents)).toEqual([SPAWNED]);
	});
});
