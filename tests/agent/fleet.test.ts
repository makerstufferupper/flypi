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
 * The last three sections are T46.4.2: the stateful half (`FleetStore`, `openFleet`, `closeFleet`,
 * `installFleetBus`) driven through the real process router, not a fake one; T46.4.3: `reconstruct`, which
 * reads the finished fleet back off the session's own entries; and T46.4.6: the vault redaction that runs
 * when the rows are handed out, with the limit that comes with it.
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
import { closeFleet, type FleetStore, installFleetBus, isTerminalStatus, openFleet, reconstruct, reduceFleet, type FleetRow, type SubagentsSnapshot } from "../../src/agent/fleet.ts";
import { closeSecretSource, containsSecret, redactSecrets } from "../../src/secrets/redact.ts";
import type { SecretStore } from "../../src/secrets/vault.ts";
import { tempConnectedVault } from "../helpers/secret-vault.ts";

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

/** One pi session entry, as `sessionManager.getBranch()` hands it. Only `type`/`customType`/`data` are read. */
interface Entry {
	type: string;
	customType?: string;
	data?: Record<string, unknown>;
}

interface EntryFixture {
	note: string;
	completedAgent: Entry;
	resumeChain: Entry[];
	steered: Entry;
	error: Entry;
	aborted: Entry;
	running: Entry;
}

const entries = JSON.parse(readFileSync(join(import.meta.dirname, "..", "fixtures", "subagents", "record-entries.json"), "utf8")) as EntryFixture;

const NOW = 1_764_000_000_000;
/**
 * The store's push window — `COALESCE_MS` in `src/agent/fleet.ts`, spelled out rather than imported: a
 * window that moves is a decision, and it should show up as a red test that names 250 ms.
 */
const PUSH_WINDOW = 250;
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
		vi.useFakeTimers();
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
		// Both windows pass. The rows above are already folded — the push is what waits (T46.4.4) — and one
		// frame is each conversation's one change's due.
		vi.advanceTimersByTime(PUSH_WINDOW);
		expect(pushesA).toBe(1);
		expect(pushesB).toBe(1);
	});

	it("hears what the conversation emits and not what the host emits into it", () => {
		vi.useFakeTimers();
		installFleetBus();
		let pushes = 0;
		const id = "fleet-host-direction";
		const store = open(id, () => {
			pushes += 1;
		});
		// The host speaking into one conversation (`bus.ts`'s `emitTo`, which skips the `h\0` key on
		// purpose) is not something that conversation's extensions said, so it is not a fleet event.
		flypiEventBus().emitTo(id, started!.channel, { ...started!.data, id: "host-emitted-agent" });
		// The window passes, so the zero below is "nothing was ever scheduled" and not "nothing was counted
		// yet": an implementation that pushed on a host emit — now or in a window — would have pushed by now.
		vi.advanceTimersByTime(PUSH_WINDOW);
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
		vi.useFakeTimers();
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
		vi.advanceTimersByTime(PUSH_WINDOW);
		expect(pushes).toBe(1);
		emit("fleet-double-install", usageTop!.channel, usageTop!.data);
		vi.advanceTimersByTime(PUSH_WINDOW);
		expect(pushes).toBe(2);
		expect(store.snapshot().agents[SPAWNED]!.model).toBe(usageTop!.data.model);
		// A second set of subscriptions hides behind both rows above, which is worth saying out loud: two
		// listeners for one emit both call `apply`, and `reduceFleet` hands back the object it was given the
		// second time, so a double install still pushes exactly once — and once the frame is coalesced, even a
		// duplicate that *did* change the row lands in the one open window. So the push count is not what
		// catches a duplicate; the row is. `:steered` stamps `steeredAt` with the store's own clock because
		// neither payload shape carries a time (`$SA/src/index.ts:619,3114`), so one steer applied twice with a
		// clock that moves between the applies leaves a `steeredAt` one tick later than one apply does — and
		// the assertion below wants the one-apply answer.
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
		vi.advanceTimersByTime(PUSH_WINDOW);
		expect(steers).toBe(1);
		emit(id, "subagents:steered", { id: SPAWNED, message: "once" });
		vi.advanceTimersByTime(PUSH_WINDOW);
		expect(steers).toBe(2);
		expect(ticking.snapshot().agents[SPAWNED]!.steeredAt).toBe(2);
	});

	it("the store pushes on a change and not on a no-op", () => {
		vi.useFakeTimers();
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
		vi.advanceTimersByTime(PUSH_WINDOW);
		expect(pushes).toBe(1);
		// The same event again: `reduceFleet` hands back the identical object, and that identity is what
		// lets the store skip a push instead of comparing snapshots (decision 1, T46.4.5's coalescer). The
		// window is advanced on the way past it, so "no push" here means nothing was armed for it.
		emitRow(started!);
		vi.advanceTimersByTime(PUSH_WINDOW);
		expect(pushes).toBe(1);
		emitRow(created!);
		vi.advanceTimersByTime(PUSH_WINDOW);
		expect(pushes).toBe(2);
		emitRow(created!);
		vi.advanceTimersByTime(PUSH_WINDOW);
		expect(pushes).toBe(2);
		// `:disposed` and `:compacted` say nothing about this fleet (decision 4), so they push nothing.
		emit("fleet-push", "subagents:disposed", {});
		emit(id, "subagents:compacted", started!.data);
		vi.advanceTimersByTime(PUSH_WINDOW);
		expect(pushes).toBe(2);
		// Availability is part of the snapshot, so resolving it is a change a reader is owed — once, and
		// without waiting for a window: the rows are the fire hose the coalescer exists for, and this is the
		// answer a page is waiting on (`schedulePush`'s note).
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
		vi.useFakeTimers();
		installFleetBus();
		let pushes = 0;
		const id = "fleet-close";
		// No `now` here: the default clock is the path the registry takes, and nothing below reads a time.
		opened.push(id);
		const store = openFleet(id, { push: () => {
			pushes += 1;
		} });
		emit(id, started!.channel, started!.data);
		vi.advanceTimersByTime(PUSH_WINDOW);
		expect(pushes).toBe(1);
		closeFleet(id);
		emit(id, usageTop!.channel, usageTop!.data);
		// Nothing armed on the way past, because a closed store folds nothing: the window that would have
		// carried this is not waiting either (`close()` clears it).
		vi.advanceTimersByTime(PUSH_WINDOW);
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
		vi.useFakeTimers();
		installFleetBus();
		let pushes = 0;
		const id = "fleet-close-apply";
		const store = open(id, () => {
			pushes += 1;
		});
		emit(id, started!.channel, started!.data);
		expect(Object.keys(store.snapshot().agents)).toEqual([SPAWNED]);
		vi.advanceTimersByTime(PUSH_WINDOW);
		expect(pushes).toBe(1);
		closeFleet(id);
		// Straight at the handle rather than through the bus: the router stopped routing that id at close,
		// so an emit would prove only that. This is the emit that reaches a store still held in a closure.
		store.apply(usageTop!.channel, usageTop!.data);
		expect(Object.keys(store.snapshot().agents)).toEqual([SPAWNED]);
		expect(store.snapshot().agents[SPAWNED]!.model).toBeUndefined();
		expect(pushes).toBe(1);
	});

	// Decision 6's precedence, proven through `seed` rather than through `reconstruct`: `seed` is the verb
	// `src/server/session-registry.ts` calls while it binds a conversation, and it is the store — not the
	// caller — that hands `reconstruct` the rows the bus already wrote. A `reconstruct` that merged an entry
	// into a live row instead of skipping it still passes when `reconstruct` is called with `{}`; this is the
	// order that reports a running agent as a finished one, and it is the order production reaches.
	it("seed() will not rewrite a row the bus already minted", () => {
		installFleetBus();
		const id = "fleet-seed-precedence";
		// The recorded resume (`resumeChain`): one id, a `completed` entry with a `result`, a `completedAt` and
		// a `sessionFile` — the run *before* the one an agent going now would be in.
		const resumed = "1126ec61-f442-4de";
		const store = open(id);
		emit(id, "subagents:started", { id: resumed, type: "coder", description: "the run going now" });
		store.seed(entries.resumeChain);
		const row = store.snapshot().agents[resumed]!;
		expect(row.status).toBe("running");
		expect(row.description).toBe("the run going now");
		// Not one field of the entry landed on it — neither its finish nor its answer, and not the three
		// fields only the entry carries.
		expect(row.result).toBeUndefined();
		expect(row.completedAt).toBeUndefined();
		expect(row.sessionFile).toBeUndefined();
		expect(row.handle).toBeUndefined();
	});

	// The third way anything reaches a closed store, and the one `src/server/session-registry.ts` uses while it
	// builds a conversation: `seed` folds the session's persisted `subagents:record` entries in. A teardown that
	// lands between the store opening and the seed has to be able to refuse it, or a store nobody routes to keeps
	// gathering rows nobody will ever read.
	it("seed() after close() adds no rows", () => {
		vi.useFakeTimers();
		installFleetBus();
		let pushes = 0;
		const id = "fleet-close-seed";
		const store = open(id, () => {
			pushes += 1;
		});
		store.seed([entries.completedAgent]);
		// Open, it does add them — otherwise "adds none below" would pass for a `seed` that did nothing at all.
		expect(Object.keys(store.snapshot().agents)).toEqual(["0b20fe8c-f8ad-45d"]);
		// And seeding never pushes, open or closed: the caller is a conversation being bound, where no page can
		// be attached yet, and the rows are there for whoever asks for a snapshot next.
		vi.advanceTimersByTime(PUSH_WINDOW);
		expect(pushes).toBe(0);
		closeFleet(id);
		store.seed([entries.error]);
		expect(Object.keys(store.snapshot().agents)).toEqual(["0b20fe8c-f8ad-45d"]);
		expect(pushes).toBe(0);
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

// ---------------------------------------------------------------------------
// T46.4.4 — the coalescer: at most one push per window
// ---------------------------------------------------------------------------

/**
 * `subagents:usage` fires once per assistant message per agent (`$SA/src/index.ts:603-617`, deliberately
 * ungated by `reportUsage`), so a sixteen-agent fan-out is a frame every 200 ms unless something throttles it
 * (plan decision 8). The store's answer is one trailing 250 ms window.
 *
 * Six tests, because a coalescer fails in more ways than one and each test here is the only one that sees one
 * of them: one window folding two changes, a change after the window, a change that is no change at all, a
 * window outliving the store, a stream that never pauses (the starvation decision 8 exists for), and the frame
 * a `:ready` inside an open window costs. Counting pushes alone cannot see any of it — a coalescer that
 * swallows every push has a perfect push count — so each test also reads what the push handed its reader
 * (`push()` takes nothing; the reader re-reads `snapshot()`, which is the value the frame carries).
 *
 * The window is **250 ms wide and fixed**: it is armed by the first change and not pushed along by the ones
 * after it, so a busy fleet still reports every quarter second rather than starving. The tests therefore
 * assert both edges — nothing out at 249 ms, one frame at 250 — which is also what makes them notice the
 * window itself changing (`COALESCE_MS = 0` pushes at once and fails the 249 ms row).
 */
describe("FleetStore — one push per 250 ms window", () => {
	/** Ids this section opened, dropped afterwards so no store outlives its conversation. */
	const opened: string[] = [];

	afterEach(() => {
		for (const id of opened) closeFleet(id);
		opened.length = 0;
		vi.useRealTimers();
	});

	/** Emit as an extension does: from inside the conversation, on its own view of the process bus. */
	function emit(conversationId: string, channel: string, data: unknown): void {
		flypiEventBus().view(conversationId).emit(channel, data);
	}

	/**
	 * A store that keeps one entry per push: the snapshot read **at the push**, which is what the frame will
	 * carry. Rows move as events fold, so reading them after the fact would show every change in every frame
	 * and prove nothing about when a reader was told.
	 */
	function tracking(conversationId: string): { store: FleetStore; frames: SubagentsSnapshot[] } {
		opened.push(conversationId);
		const frames: SubagentsSnapshot[] = [];
		let current: FleetStore | undefined;
		const store = openFleet(conversationId, {
			push: () => {
				frames.push(current!.snapshot());
			},
			now: () => NOW,
		});
		current = store;
		return { store, frames };
	}

	it("folds two changes in one window into one push that carries both", () => {
		vi.useFakeTimers();
		installFleetBus();
		const { store, frames } = tracking("fleet-coalesce-both");
		emit("fleet-coalesce-both", started!.channel, started!.data);
		emit("fleet-coalesce-both", usageTop!.channel, usageTop!.data);
		// The window is trailing: the rows are already folded, and nothing has been pushed while it is open.
		vi.advanceTimersByTime(PUSH_WINDOW - 1);
		expect(frames.length).toBe(0);
		expect(store.snapshot().agents[SPAWNED]!.model).toBe(usageTop!.data.model);
		vi.advanceTimersByTime(1);
		expect(frames.length).toBe(1);
		// One frame, and it carries the *latest* state rather than the state as of the first change: a
		// leading-edge push, or one that fires on the first change and goes quiet, has `type` and no `model`.
		expect(frames[0]!.agents[SPAWNED]!.type).toBe("general-purpose");
		expect(frames[0]!.agents[SPAWNED]!.model).toBe(usageTop!.data.model);
	});

	it("pushes again for a change that arrives after the window", () => {
		vi.useFakeTimers();
		installFleetBus();
		const { store, frames } = tracking("fleet-coalesce-again");
		emit("fleet-coalesce-again", started!.channel, started!.data);
		vi.advanceTimersByTime(PUSH_WINDOW);
		expect(frames.length).toBe(1);
		expect(frames[0]!.agents[SPAWNED]!.model).toBeUndefined();
		// A coalescer that pushed once and stayed quiet passes the test above and fails here.
		emit("fleet-coalesce-again", usageTop!.channel, usageTop!.data);
		vi.advanceTimersByTime(PUSH_WINDOW - 1);
		expect(frames.length).toBe(1);
		vi.advanceTimersByTime(1);
		expect(frames.length).toBe(2);
		expect(frames[1]!.agents[SPAWNED]!.model).toBe(usageTop!.data.model);
		// The frame already sent keeps what it was sent — `reduceFleet` is copy-on-write, so a later fold
		// cannot rewrite a snapshot a reader has in hand.
		expect(frames[0]!.agents[SPAWNED]!.model).toBeUndefined();
		expect(Object.keys(store.snapshot().agents)).toEqual([SPAWNED]);
	});

	// The reason decision 8 exists at all, and the case a re-arming debounce passes every other test in this
	// file with while it starves a live panel: `subagents:usage` is emitted once per assistant message per agent
	// (`.scratch/plans/t46-4-plan.md` decision 8 — 16 agents is a frame every ~200 ms otherwise), so a stream
	// that never pauses is the normal case for a busy fleet, not an edge. A **fixed** window reports it every
	// `PUSH_WINDOW`; a debounce restarted by each arriving event never expires and reports it never.
	it("pushes every window while events keep arriving faster than the window", () => {
		vi.useFakeTimers();
		installFleetBus();
		const { frames } = tracking("fleet-coalesce-busy");
		// `model` alternates because the no-op test is the reducer's identity: a repeat of the same payload
		// folds back to the row it was handed, arms nothing, and this would measure nothing. Alternating it
		// makes every one of the twenty emits a real row change, one every 100 ms — faster than the window.
		for (let i = 0; i < 20; i++) {
			emit("fleet-coalesce-busy", usageTop!.channel, { ...usageTop!.data, model: i % 2 ? "a" : "b" });
			vi.advanceTimersByTime(100);
		}
		// 2 000 ms of a stream that never pauses: a fixed window pushes 6 times, a re-arming debounce 0. The
		// assertion is a floor, not an exact count — the exact count is what would break if `COALESCE_MS` or
		// the emit spacing moved, and "the panel updates" is not about the seventh frame vs the fifth.
		expect(frames.length).toBeGreaterThanOrEqual(5);
	});

	it("pushes nothing and arms nothing for an event that changed nothing", () => {
		vi.useFakeTimers();
		installFleetBus();
		const { store, frames } = tracking("fleet-coalesce-noop");
		// The discovery window is the one timer armed on an idle store, so `getTimerCount` below means
		// something: an armed coalescer would make it two. (They are two timers on purpose — one answers "is
		// pi-subagents here", the other "how often do pages re-render" — and merging them is not on.)
		expect(vi.getTimerCount()).toBe(1);
		// A real change first, so the no-op below is a no-op on a row that exists rather than a fresh mint.
		emit("fleet-coalesce-noop", started!.channel, started!.data);
		expect(vi.getTimerCount()).toBe(2);
		vi.advanceTimersByTime(PUSH_WINDOW);
		expect(frames.length).toBe(1);
		expect(vi.getTimerCount()).toBe(1);
		// The identity contract, straight from the reducer: a repeat folds back to the object it was handed,
		// and that identity — not a snapshot comparison — is what the store reads to decide not to schedule.
		const rows = store.snapshot().agents;
		expect(reduceFleet(rows, started!.channel, started!.data, NOW)).toBe(rows);
		emit("fleet-coalesce-noop", started!.channel, started!.data);
		expect(store.snapshot().agents).toBe(rows);
		expect(vi.getTimerCount()).toBe(1);
		emit("fleet-coalesce-noop", started!.channel, started!.data);
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(PUSH_WINDOW);
		expect(frames.length).toBe(1);
	});

	// The window is armed by a change and outlives the code that made it, so the conversation's teardown owns
	// it: `close()` already stops the availability timer for the same reason (`closeFleet`'s note), and a frame
	// pushed into a conversation whose listeners are gone is a frame nobody reads.
	it("drops a window that had not fired when the store closed", () => {
		vi.useFakeTimers();
		installFleetBus();
		const { store, frames } = tracking("fleet-coalesce-close");
		emit("fleet-coalesce-close", started!.channel, started!.data);
		expect(vi.getTimerCount()).toBe(2);
		closeFleet("fleet-coalesce-close");
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(PUSH_WINDOW);
		expect(frames.length).toBe(0);
		// The rows survive the close — `snapshot()` keeps answering (the teardown's last read is owed a
		// state) — it is the frame that is gone.
		expect(Object.keys(store.snapshot().agents)).toEqual([SPAWNED]);
	});

	// The two timers stay two (see `setAvailability`'s and `schedulePush`'s notes in `src/agent/fleet.ts`), and
	// the cost of that is pinned rather than left to a comment: availability pushes at once, the window a
	// changed row armed is left to expire, so a `:ready` that lands mid-window hands the page two frames with
	// identical content. Deliberate — a page that re-renders early lost nothing, and the state that would
	// notice is dearer than the frame — but asserted, so folding the two rules together cannot go unnoticed.
	it("hands the page the same snapshot twice when :ready lands inside an open window", () => {
		vi.useFakeTimers();
		installFleetBus();
		const { frames } = tracking("fleet-coalesce-ready");
		emit("fleet-coalesce-ready", started!.channel, started!.data);
		vi.advanceTimersByTime(10);
		emit("fleet-coalesce-ready", "subagents:ready", {});
		// The availability frame goes ahead of the window, and the rows already folded ride along with it.
		expect(frames.length).toBe(1);
		expect(frames[0]!.availability).toBe("available");
		expect(Object.keys(frames[0]!.agents)).toEqual([SPAWNED]);
		// And the window still fires, on content identical to the frame the `:ready` forced early.
		vi.advanceTimersByTime(PUSH_WINDOW - 10);
		expect(frames.length).toBe(2);
		expect(frames[1]).toEqual(frames[0]);
	});
});

// ---------------------------------------------------------------------------
// T46.4.3 — reconstruct the finished fleet off the session's own entries
// ---------------------------------------------------------------------------

/**
 * `reconstruct(rows, entries)` reads what the extension leaves in the session, the way
 * `src/agent/goals.ts:149-155` reads `flypi-goal` entries: scan the branch, match `customType`, last
 * entry per id wins. The fixtures are real entries off this machine's own session files —
 * `tests/fixtures/subagents/record-entries.json` names the file each came from and says which of its
 * fields carry placeholders in place of the recorded free text — and
 * that file's `note` carries the finding that shapes every row below: an entry exists only for a
 * **top-level agent that settled**, because the only append that writes one for a finished agent sits
 * behind `if (!isTopLevelAgent(record)) return;` (`$SA/src/index.ts:521`, the append at `:525`). So a
 * reopen shows top-level agents only, each with no `depth`, no tree, no `model`, no `usage` and no
 * cost — none of those is a field of `AgentRecordEntryData` (`$SA/src/agent-record-entry.ts:25-45`).
 */
describe("reconstruct — the finished fleet, off the extension's own session entries", () => {
	/** The agent ids in `data.id`, which is what rows key off — not the envelope's own `id`, another string. */
	const FINISHED = "0b20fe8c-f8ad-45d";
	const RESUMED = "1126ec61-f442-4de";
	const STEERED = "872796c9-3a23-4ca";
	const FAILED = "9287d557-46a9-4a4";
	const ABORTED = "523921b2-a0f2-486";
	const UNFINISHED = "6e0a2c1f-9b47-4a0";

	/** Wrap data the way pi's `CustomEntry` does, for the rows that need an entry the fixtures do not carry. */
	function entry(data: Record<string, unknown>): Entry {
		return { type: "custom", customType: "subagents:record", data };
	}

	// Decision 6 as revised: **the completion time is the signal; a status label is not a finish
	// indicator.** They are still read in an order of trust — a terminal label first, because it is the
	// extension's own word for how the run ended and it survives an unreadable `completedAt`, then the
	// completion time — so `interrupted` needs the record to say *neither*: no terminal status and no
	// `completedAt`. An entry is appended only on the settle path (`$SA/src/index.ts:525`, second site
	// `:2195`), so that pair is the one thing in the record that says the agent never settled — and no live
	// agent can back a row in a store that was just rebuilt.
	//
	// No such entry exists on disk, and that is stated rather than hidden: across the 233
	// `subagents:record` entries read off this machine's session files **0** carry no `completedAt`
	// (167 `completed`, 59 `steered`, 4 `stopped`, 2 `error`, 1 `aborted`, 0 `running`) — a writer that
	// only ever runs when an agent settles always has a completion time to write (`settleOutcome`,
	// `$SA/src/agent-manager.ts:1399-1414`, sets it at `:1414` before the append). The consequence, and
	// `reconstruct`'s note carries it in full: **`interrupted` is unreachable from 0.26.2 data** — an agent
	// killed mid-run persists no entry at all, so it leaves **no row**, not a row labelled interrupted. So
	// the entry below is the fixture's one interface-built entry (`running`, named in the fixture's `note`,
	// same class as a missing `completedAt`), and the assertion after it takes **recorded bytes** — the real
	// `steered` entry — and removes their `completedAt`. Recorded vs reconstructed, both halves.
	it("an entry with no completedAt reads as interrupted", () => {
		const rows = reconstruct({}, [entries.running]);
		expect(Object.keys(rows)).toEqual([UNFINISHED]);
		const row = rows[UNFINISHED]!;
		expect(row.status).toBe("interrupted");
		// The status is all the rule touches: what the agent was doing is still the row's own history,
		// and `interrupted` is a status, not a flag — there is no duplicate `interrupted?: boolean` to
		// keep in step with it.
		expect(row.startedAt).toBe(1795322054641);
		expect(row.completedAt).toBeUndefined();
		expect(row.description).toBe("describe the work");
		expect(row.handle).toBe("coder");
		// And the label is not what decides on its own: the real `steered` entry, recorded bytes with its
		// completion time removed, is interrupted too — `steered` is one of the three names in
		// `$SA/src/types.ts:204` that is not a finish indicator, so with no `completedAt` the record says
		// nothing about how this agent ended.
		const stripped = reconstruct({}, [entry({ ...entries.steered.data, completedAt: undefined })])[STEERED]!;
		expect(stripped.status).toBe("interrupted");
	});

	// The order the two signals are read in, pinned. A stored `completedAt` that is not a number is not the
	// same thing as a missing one — `count` takes a finite number, and a stored entry is transcript content,
	// so an older writer or a hand-edited session can hold anything in that field — and the entry's own
	// terminal status is the extension's word for how the run ended. Reading the completion time first
	// would take a real `status:"error"` (the one status with something to say, since it is the entry that
	// carries an `error`) and report it as `interrupted`: a restart that never happened, standing in for the
	// outcome, and losing it.
	it("a terminal status survives a malformed completedAt", () => {
		for (const status of ["completed", "error", "stopped", "aborted"]) {
			const row = reconstruct({}, [entry({ ...entries.completedAgent.data, status, completedAt: "1795105170325" })])[FINISHED]!;
			expect(row.status).toBe(status);
			// The malformed timestamp is still not kept: the row holds no number it could not read.
			expect(row.completedAt).toBeUndefined();
		}
		// The trade the order makes, said out loud rather than left to be rediscovered: a terminal status
		// with no completion time at all keeps its label now too. The label is the better evidence either
		// way, and nothing measured rides on the difference — 0 of the entries counted above are missing a
		// `completedAt`, so no real entry is in this shape. An entry that says `completed` is not turned
		// into a restart on the strength of a field the extension always writes.
		expect(reconstruct({}, [entry({ ...entries.completedAgent.data, completedAt: undefined })])[FINISHED]!.status).toBe("completed");
		// And `interrupted` still needs both halves missing: the same four fields minus the terminal word.
		expect(reconstruct({}, [entry({ id: "no-status-no-time", type: "coder", status: "running", startedAt: 1 })])["no-status-no-time"]!.status).toBe("interrupted");
	});

	// The test that would have caught the rule this replaces. `entries.steered` is one of the 59 real
	// entries off this machine's files (the fixture's `note` names its file), and all 59 look like this:
	// `status:"steered"` stored next to a `completedAt` *and* a `result`, because the append at
	// `$SA/src/index.ts:525` snapshots `record.status` at the moment of writing, when a steered agent's
	// record still said `steered`. It settled and answered. Reading the label would call a quarter of a
	// finished fleet `interrupted` — a restart that never happened, on agents that succeeded.
	it("a steered entry that carries a completedAt and a result reads as completed, not interrupted", () => {
		const row = reconstruct({}, [entries.steered])[STEERED]!;
		expect(row.status).toBe("completed");
		expect(row.completedAt).toBe(1795322094657);
		expect(row.result).toBe("first line of the agent's report");
	});

	it("a reconstructed completed entry keeps completed, its result, its handle and its sessionFile", () => {
		const row = reconstruct({}, [entries.completedAgent])[FINISHED]!;
		// Whole-row equality, because what is *not* on a reconstructed row is the half a reader has to
		// know: no `model`, no `usage`, no `durationMs`, no `toolUses`, no `isBackground` — the entry
		// carries none of them, so a reopened fleet has no cost column until an agent runs again.
		expect(row).toEqual({
			id: FINISHED,
			type: "coder",
			description: "describe the work",
			status: "completed",
			depth: 1,
			result: "first line of the agent's report",
			startedAt: 1795104345375,
			completedAt: 1795105170325,
			sessionFile: "/home/operator/.pi/agent/sessions/--home-operator-ws-project--/2026-11-19T16-05-45-430Z_01a1f48e-8d56-7793-a8b3-00a630a97b0a.jsonl",
			handle: "coder-3",
			alias: "fix-31",
		});
		// `sessionFile` is the field the entry has and `outputFile` does not (decision 2 leaves
		// `outputFile` off the row precisely because no source carries it): the agent's own pi session,
		// which is what T46.6's drilldown will open after a reload. `handle`/`alias` ride on this entry
		// and on no event, so a reopen is the only place they can come from. `worktreeLost` is in the
		// entry and deliberately not on the row: absent from all 233 recorded entries, and nothing in
		// T46.4 asks what worktree an agent's work died in.
	});

	it("the last entry for an id wins", () => {
		const [stopped, completed] = entries.resumeChain as [Entry, Entry];
		// Real bytes for one id with two entries: this agent was stopped, then resumed and finished, so
		// the second entry is a different run with its own `startedAt`, its own `sessionFile` and its own
		// answer. `$SA/src/agent-record-entry.ts:84-93`: "a resumed agent appends a new entry on each
		// finish, so the last one wins".
		const rows = reconstruct({}, entries.resumeChain);
		expect(Object.keys(rows)).toEqual([RESUMED]);
		const row = rows[RESUMED]!;
		expect(row.status).toBe("completed");
		expect(row.result).toBe("first line of the agent's report");
		expect(row.startedAt).toBe(1794521177001);
		expect(row.completedAt).toBe(1794523226736);
		expect(row.sessionFile).toContain("01a1d1cc-1be4-70a9-b480-18bda91661df");
		// Last wins over *terminal*, not in favour of it: the earlier entry says `completed` and the
		// later one is the interface-built entry that never completed, so the row is `interrupted`. "Any
		// terminal entry wins" would report the stopped first run as the last word on an agent that ran
		// again after it, which is the mistake the extension's own reader refuses.
		const revived = reconstruct({}, [completed, { ...entries.running, data: { ...entries.running.data, id: RESUMED } }]);
		expect(Object.keys(revived)).toEqual([RESUMED]);
		expect(revived[RESUMED]!.status).toBe("interrupted");
		// And the first entry of the pair, alone, keeps its own terminal status: last-wins is not a rule
		// that only reads the tail of the branch.
		expect(reconstruct({}, [stopped, completed])[RESUMED]!.completedAt).toBe(1794523226736);
	});

	it("an entry missing a field the extension does not require is skipped, not thrown", () => {
		// Both halves of what a stored entry can get wrong. A field the extension's own guard requires
		// (`$SA/src/agent-record-entry.ts:80-81`: `id`, `type`, `status` strings and a `startedAt`
		// number) means the entry is not one this build understands — an older or newer extension, or a
		// hand-edited session — and it is *skipped*, because a reopen that threw on it would lose every
		// agent in the conversation. A field the guard does not require is optional in the interface, so
		// it lands as the row's own default.
		const good = entries.completedAgent.data!;
		// The unreadable ones carry an id of their own, and that is the point of it: sharing the good
		// entry's id would make a *missed* skip rebuild the same row the last entry rebuilds anyway, so the
		// assertion below could not tell a skipped entry from a read one. Its own id makes a missed skip an
		// extra row. The two entries whose id *is* the defect keep it (`7`, then the empty string), and an
		// entry with no data at all has no id to give.
		const unreadable: Record<string, unknown>[] = [
			{ ...good, id: "unreadable", startedAt: undefined },
			{ ...good, id: "unreadable", startedAt: "yesterday" },
			{ ...good, id: "unreadable", status: 42 },
			{ ...good, id: 7 },
			{ ...good, id: "" },
			{ ...good, id: "unreadable", type: undefined },
			{},
		];
		const rows = reconstruct({}, [
			...unreadable.map(entry),
			{ type: "custom", customType: "subagents:record" },
			{ type: "custom", customType: "subagents:record", data: null },
			{ type: "custom", customType: "subagents:record", data: "nope" },
			{ type: "custom_message", customType: "subagents:record", data: good },
			{ type: "custom", customType: "flypi-goal", data: good },
			entries.completedAgent,
		]);
		expect(Object.keys(rows)).toEqual([FINISHED]);
		// Optional fields absent, not guessed: only the four the guard requires.
		const minimal = reconstruct({}, [entry({ id: "only-the-required-fields", type: "coder", status: "completed", startedAt: 1 })]);
		const row = minimal["only-the-required-fields"]!;
		// `completed`, not `interrupted`: this entry carries only the four fields the extension's guard
		// requires, so it has no `completedAt`, but the status it does carry is a terminal word and that
		// outranks the missing timestamp (see "a terminal status survives a malformed completedAt"). Same
		// four fields with `running` in its place is the never-settled row:
		expect(row.status).toBe("completed");
		expect(reconstruct({}, [entry({ id: "running-and-no-time", type: "coder", status: "running", startedAt: 1 })])["running-and-no-time"]!.status).toBe("interrupted");
		expect(row.type).toBe("coder");
		expect(row.description).toBe("");
		expect(row.result).toBeUndefined();
		expect(row.error).toBeUndefined();
		expect(row.completedAt).toBeUndefined();
		expect(row.sessionFile).toBeUndefined();
		expect(row.handle).toBeUndefined();
		expect(row.alias).toBeUndefined();
	});

	it("an entry for a nested child never appears", () => {
		// The honesty, since there is nothing to filter: this row asserts an absence the *writer* is
		// responsible for. `$SA/src/index.ts:525` appends the entry only after
		// `if (!isTopLevelAgent(record)) return;` at `:521`, and the one other append (`:2195`, a
		// foreground resume) is reached only for a record that passed an `isTopLevelAgent` check at
		// `:2117`. A nested or workflow child therefore never persists at all — under 0.26.2 it is
		// announced on the live bus (see `reduceFleet`) and it is gone the moment the process is not — so
		// a reopen shows top-level agents only. `reconstruct` filters nothing by depth and could not:
		// `AgentRecordEntryData` (`$SA/src/agent-record-entry.ts:25-45`) has no `depth`, no
		// `parentAgentId` and no `workflowId` to read.
		const rows = reconstruct({}, [entries.completedAgent, entries.resumeChain[1]!, entries.steered, entries.error, entries.aborted]);
		expect(Object.keys(rows)).toHaveLength(5);
		for (const row of Object.values(rows)) {
			expect(row.depth).toBe(1);
			expect(row.parentAgentId).toBeUndefined();
			expect(row.workflowId).toBeUndefined();
		}
		// And refused in the other direction: a stray `depth` on an entry is transcript content, not a
		// field of this record. Reading it would invent a tree the extension never persisted; filtering
		// on it would invent a rule its writer does not have. Same refusal either way — not read.
		const stray = reconstruct({}, [entry({ ...entries.completedAgent.data, depth: 3, parentAgentId: "1cccd36f-2429-475", workflowId: "wf_b69b778d3ecf" })]);
		const row = stray[FINISHED]!;
		expect(row.depth).toBe(1);
		expect(row.parentAgentId).toBeUndefined();
		expect(row.workflowId).toBeUndefined();
	});

	// The precedence, chosen and pinned: **the live row wins outright**, and not one field of the entry
	// is merged into it. `reconstruct` runs when a store is created for a conversation that already has
	// a session, and a reload can re-create that store while the extension still lists the agent — so
	// the two sources can describe the same id at once. The rows are what *this* process heard on the
	// bus; the entry is the last thing a *previous* process wrote. Merging would rewrite a live row from
	// stale bytes: the recorded `1126ec61-f442-4de` says `completed` with a finished result, and a resume
	// of that agent that is still running would be reported as a finished agent holding the earlier
	// run's answer. The miss this buys is real: a row an event minted first keeps no `sessionFile`,
	// `handle` or `alias`, because those ride on the entry and on no event, so nothing puts them in later.
	// It is the smaller of the two lies, and it is only paid on this order of arrival — seed a fresh store
	// and the rows are empty, so every entry lands and precedence has nothing to refuse.
	it("reconstruct leaves an existing live row alone", () => {
		const live = reduceFleet({}, "subagents:started", { id: RESUMED, type: "coder", description: "describe the work" }, NOW);
		const rows = reconstruct(live, [entries.completedAgent, ...entries.resumeChain]);
		expect(rows[RESUMED]).toBe(live[RESUMED]);
		expect(rows[RESUMED]!.status).toBe("running");
		expect(rows[RESUMED]!.completedAt).toBeUndefined();
		expect(rows[RESUMED]!.sessionFile).toBeUndefined();
		// Per row, not per call: the ids nothing has a row for still land.
		expect(Object.keys(rows).sort()).toEqual([FINISHED, RESUMED]);
		expect(rows[FINISHED]!.status).toBe("completed");
		// Nothing to add, and the caller's object comes back untouched — the same identity the store's
		// push-skip is built on (decision 1).
		expect(reconstruct(rows, [])).toBe(rows);
		expect(reconstruct(rows, entries.resumeChain)).toBe(rows);
	});

	it("a stop/aborted entry stays stopped/aborted", () => {
		// The downgrade must not sweep the terminal set: four of these rows read as `interrupted` would
		// show a restart that never happened, on agents that were simply stopped.
		expect(reconstruct({}, [entries.resumeChain[0]!])[RESUMED]!.status).toBe("stopped");
		expect(reconstruct({}, [entries.aborted])[ABORTED]!.status).toBe("aborted");
		expect(reconstruct({}, [entries.error])[FAILED]!.status).toBe("error");
		expect(reconstruct({}, [entries.completedAgent])[FINISHED]!.status).toBe("completed");
		// `error` is the one recorded entry with both a `result` and an `error`, and the result it stored
		// is `""` — the row keeps no empty string for it, exactly as the reducer's `:completed` arm
		// refuses one. The `error` text is all that agent has to say.
		const failed = reconstruct({}, [entries.error])[FAILED]!;
		expect(failed.result).toBeUndefined();
		expect(failed.error).toBe("run hit the output token limit before producing any text");
		expect(failed.alias).toBeUndefined();
		// The predicate the rule is written in, both ways round.
		for (const status of ["completed", "error", "stopped", "aborted"]) expect(isTerminalStatus(status)).toBe(true);
		for (const status of ["running", "queued", "steered", "interrupted", "", 42, undefined, null]) expect(isTerminalStatus(status)).toBe(false);
	});

	// Both directions of the non-terminal half, pinned so nobody re-derives a status from a label again.
	// `AgentRecord["status"]` (`$SA/src/types.ts:204`) admits seven names — `queued`, `running`,
	// `completed`, `steered`, `aborted`, `stopped`, `error` — and three of them are not finish indicators;
	// `hibernating` stands for a word no version admits (an entry from a newer extension), and `""` for a
	// label worth nothing. With a completion time each is an agent that finished; without one each is the
	// row that never did. The safe direction of the old rule is kept either way: an unrecognisable status
	// can cost a row the word "finished" only when it also has no completion time, and nothing here ever
	// invents a live agent. (`42` is absent from this list on purpose — the extension's own guard
	// requires `status` to be a string, so a numeric one never reaches the rule; see the skip test.)
	it("a non-terminal or unrecognised status follows the completion time, both ways round", () => {
		for (const status of ["queued", "running", "steered", "hibernating", ""]) {
			const data = { ...entries.completedAgent.data, status };
			expect(reconstruct({}, [entry(data)])[FINISHED]!.status).toBe("completed");
			expect(reconstruct({}, [entry({ ...data, completedAt: undefined })])[FINISHED]!.status).toBe("interrupted");
		}
	});

	it("an entry whose id is inherited off Object.prototype still gets its row", () => {
		// The gate that asks "does a live row already own this id?" is `hasOwnProperty`, not `rows[id]`:
		// `rows["toString"]`, `rows["constructor"]` and `rows["__proto__"]` are all truthy off a plain
		// object, and an entry's `id` is transcript content rather than a UUID minted by this process. A
		// truthy gate would drop those agents from a reopen in silence. (The reducer's twin of this test
		// refuses to *mint* off an inherited name; here minting is unconditional, so the rows are real
		// and keyed as own properties, which is what `Object.keys` reads back.)
		const rows = reconstruct({}, ["__proto__", "constructor", "toString"].map((id) => entry({ ...entries.completedAgent.data, id })));
		expect(Object.keys(rows)).toEqual(["__proto__", "constructor", "toString"]);
		for (const id of ["__proto__", "constructor", "toString"]) expect(rows[id]!.id).toBe(id);
	});
});

// ---------------------------------------------------------------------------
// T46.4.6 — the vault's values do not leave the server in a subagent's text
// ---------------------------------------------------------------------------

/**
 * The fleet's free text crosses the same boundary every other durable write in flypi crosses:
 * `redactSecrets` (`src/secrets/redact.ts:121`). That function is **process-global and value-pulled** — one
 * string in, one string out, no vault argument — and it takes its values from `setSecretSource`, whose only
 * wiring site in the whole tree is `openSecretVault` (`src/secrets/vault.ts:394`). So the vault here is
 * opened the way a process opens one (`tempConnectedVault`, which calls `openSecretVault`) rather than
 * faked by calling `setSecretSource` from the test: the wiring is part of what is under test, and a fixture
 * that wired it by hand would pass in a process that redacts nothing (plan D12, risk R2).
 *
 * Four fields are in scope, and `redactedRow` in `src/agent/fleet.ts` carries the reason: `description`,
 * `result` and `error` are text a model wrote — a task line and a report, either of which can quote a
 * credential that was in the agent's context — and `alias` is too, despite looking like an identifier. The
 * rest of the row is ids, enums, paths, numbers and a `usage` object, and rewriting one of those breaks
 * whatever keys or matches on it. The redaction runs in
 * `snapshot()` — the one reader both exits use — so the store keeps what the bus said and the daemon log
 * stays a thing a row can be debugged against.
 */
describe("redaction — the vault's values do not ride out on a fleet row", () => {
	const SECRET = "sk-fleet-4f9c21ab7d30";
	const MARK = "[secret:fleet_api_key]";
	/** The recorded `:completed` id, reused for the seeded rows so both sources name a real agent. */
	const FINISHED = "0b20fe8c-f8ad-45d";

	/** Ids this section opened, and the vault it opened, both dropped after every test. */
	const opened: string[] = [];
	let held: { vault: SecretStore; dispose(): void } | undefined;

	afterEach(() => {
		for (const id of opened) closeFleet(id);
		opened.length = 0;
		// Disposing matters beyond tidiness: `SecretStore.close()` calls `closeSecretSource()`, and a source
		// left wired would make the limit test below a lie about this process.
		held?.dispose();
		held = undefined;
	});

	/** A vault holding `SECRET`, wired into this process exactly as the daemon's is (`src/daemon/index.ts:156`). */
	function vaultWithSecret(): void {
		held = tempConnectedVault();
		held.vault.put({ name: "fleet_api_key", value: SECRET, kind: "password", actor: "test" });
	}

	/** A store driven straight rather than through the bus: no timers to wait out, nothing to route. */
	function fleet(conversationId: string): FleetStore {
		opened.push(conversationId);
		return openFleet(conversationId, { push: () => {}, now: () => NOW });
	}

	/** The recorded `:started`, told to ask for something that quotes the vault's value. */
	const startedQuoting = (description: string): Recorded => ({ channel: started!.channel, data: { ...started!.data, description } });
	/** `apply` one of those, once: an event built twice would be two events. */
	function apply(store: FleetStore, event: Recorded): void {
		store.apply(event.channel, event.data);
	}

	// The disclosure, which is the whole sub-task: a subagent's task line and its report are model text, and
	// a model that was handed a credential repeats it. Both leave as the placeholder, and nothing in the
	// snapshot — which is the resource's answer and the frame's body at once — carries the value.
	it("a vault value in a row's description, result or error leaves as a placeholder", () => {
		vaultWithSecret();
		const store = fleet("fleet-redact-disclosure");
		apply(store, startedQuoting(`read SPIKE.md using ${SECRET}`));
		// Readable before the completion too: `result` and `error` are absent on a running row, and the
		// redaction reads the three by value rather than assuming all three are there.
		expect(store.snapshot().agents[SPAWNED]!.description).toBe(`read SPIKE.md using ${MARK}`);
		expect(store.snapshot().agents[SPAWNED]!.description).not.toContain(SECRET);

		store.apply(completed!.channel, { ...completed!.data, result: `SPIKE.md quotes ${SECRET} in its setup step` });
		const done = store.snapshot().agents[SPAWNED]!;
		expect(done.result).toBe(`SPIKE.md quotes ${MARK} in its setup step`);
		expect(done.result).not.toContain(SECRET);

		// The failure text — the third free-text field, and the one a page shows in red. It arrives on the
		// channel that carries no result at all, so it needs its own row.
		const failed = "9287d557-46a9-4a4";
		store.apply(started!.channel, { ...started!.data, id: failed, description: "read the deploy log" });
		store.apply("subagents:failed", { id: failed, status: "error", error: `curl -u ${SECRET}@internal exited 7` });
		expect(store.snapshot().agents[failed]!.error).toBe(`curl -u ${MARK}@internal exited 7`);

		// The agent's own name — the fourth field, and model text like the other three. `Agent({ name })`
		// becomes `record.alias` through `handleBase`, which keeps `[a-z0-9_-]` verbatim, so a key handed to
		// the calling model survives it byte for byte (`sk-…` is all `[a-z0-9_-]`). It reaches a row only on a
		// persisted entry, so the seeded row is where the disclosure shows it.
		store.seed([{ ...entries.completedAgent, data: { ...entries.completedAgent.data, alias: SECRET } }]);
		expect(store.snapshot().agents[FINISHED]!.alias).toBe(MARK);

		// The whole snapshot is what goes on the wire, so the whole snapshot is what must be clean.
		expect(JSON.stringify(store.snapshot())).not.toContain(SECRET);
		// And the store still holds what the bus said: the redaction is a property of the read, not of the
		// rows, so `reduceFleet`'s own output — what every section above asserts and what a daemon log is
		// compared against — keeps the text the event carried.
		const quoting = startedQuoting(`read SPIKE.md using ${SECRET}`);
		expect(reduceFleet({}, quoting.channel, quoting.data, NOW)[SPAWNED]!.description).toBe(`read SPIKE.md using ${SECRET}`);
		// And the same claim about the **store's own rows**, which the line above cannot make: it reads a fresh
		// reducer call rather than this store. `redactedRow` copies (`{ ...row, … }`) instead of writing onto
		// the row it was handed, and the harm in writing through is not aliasing — it is that the placeholder
		// gets baked in, so once the value leaves the vault the row reads `"use [secret:fleet_api_key]"`
		// forever and no later reader ever sees the text the bus carried. Take the source away and redaction
		// is the identity, so plaintext off this snapshot means the row was never rewritten.
		//
		// Deliberately not asserted off the push count: the coalescer arms a 250 ms window, so a read that
		// rewrote the store would not move a push synchronously either and the assertion would pass either way.
		closeSecretSource();
		expect(store.snapshot().agents[SPAWNED]!.description).toBe(`read SPIKE.md using ${SECRET}`);
	});

	// A row can also arrive from `seed` — a persisted `subagents:record` entry whose `result` is the whole
	// report, kilobytes of agent output written by a previous process. Same exit, so the same redaction; a
	// redaction bolted to the live event path would let every reopened fleet out with it.
	it("redacts a seeded entry's report the same way", () => {
		vaultWithSecret();
		const store = fleet("fleet-redact-seed");
		store.seed([{ ...entries.completedAgent, data: { ...entries.completedAgent.data, result: `the report ends with ${SECRET}` } }]);
		const row = store.snapshot().agents[FINISHED]!;
		expect(row.result).toBe(`the report ends with ${MARK}`);
		expect(JSON.stringify(store.snapshot())).not.toContain(SECRET);
	});

	// The limit, said out loud because the redaction above is not unconditional (plan D12, risk R2).
	// `redactSecrets` pulls its values from a process-wide source and `openSecretVault` is the only thing in
	// the tree that wires one; with no source it is the identity, silently (`src/secrets/redact.ts:112-123`).
	// So a fleet store in a process that never opened a vault redacts **nothing** and every row ships
	// verbatim. `src/daemon/index.ts` opens its vault before it builds the `SessionRegistry`, so the served
	// path is covered; this file cannot make that true of some other process, and nobody reading
	// `snapshot()` should think the call is a guarantee on its own.
	it("the limit: a process that never opened a vault ships the value verbatim", () => {
		// The precondition, asserted so this cannot pass because a vault leaked in from a test above it: in
		// this process, right now, nothing would match anything.
		expect(containsSecret(SECRET)).toBe(false);
		const store = fleet("fleet-redact-no-vault");
		apply(store, startedQuoting(`read SPIKE.md using ${SECRET}`));
		store.apply(completed!.channel, { ...completed!.data, result: `SPIKE.md quotes ${SECRET}` });
		const row = store.snapshot().agents[SPAWNED]!;
		expect(row.description).toBe(`read SPIKE.md using ${SECRET}`);
		expect(row.result).toBe(`SPIKE.md quotes ${SECRET}`);
	});

	// Redaction that ate legitimate text would be its own outage: an agent asked to summarise a redacted
	// transcript quotes `[secret:NAME]` back, and the clean rows are the common case in every conversation
	// that never touched a credential. Both survive, and a read is stable — a placeholder is not somebody
	// else's secret, and the second snapshot is the first (`redact.ts:120`'s idempotence, which the store
	// inherits because it redacts the row it was given rather than the row it handed out last).
	it("leaves clean text and placeholder-looking text alone, and reads are stable", () => {
		vaultWithSecret();
		const store = fleet("fleet-redact-clean");
		const clean = "read SPIKE.md and report the heading count";
		const echoed = `the transcript said ${MARK} and nothing else`;
		apply(store, startedQuoting(clean));
		store.apply(usageNested!.channel, { ...usageNested!.data, id: NESTED, description: echoed });
		const rows = store.snapshot().agents;
		expect(rows[SPAWNED]!.description).toBe(clean);
		expect(rows[NESTED]!.description).toBe(echoed);
		// Idempotence on the very text the store handed out.
		expect(redactSecrets(rows[NESTED]!.description)).toBe(echoed);
		expect(redactSecrets(rows[SPAWNED]!.description)).toBe(clean);
		// Stable reads, and cheap ones: nothing matched, so `snapshot()` hands out the rows the store holds
		// rather than a copy of every row in the fleet — the reference identity the coalescer's no-op test
		// reads, which is what lets `snapshot()` stay the single choke point without a memo for it.
		expect(store.snapshot().agents).toBe(rows);
	});

	// The boundary, pinned from the other side — with one field that moved out of it, `alias`, below. These
	// fields carry the vault's value here because the value
	// is what makes the assertion mean something, not because it is realistic for a model slug to be a
	// credential: `id` is how the rows are keyed and how T46.6's drilldown asks, `type` is what the panel
	// groups and matches on, `handle` is how an agent is addressed, `sessionFile` is the file the
	// drilldown opens. Redact one of those and the row arrives with a value nobody can look up — a row whose
	// `type` reads `[secret:fleet_api_key]` is a row that cannot be grouped, matched or drilled into, and a
	// row whose `id` reads that is a key nothing holds. The cost of that choice is stated in `redactedRow`:
	// a value that reaches one of these fields is not redacted, and on the fields the frame still carries it is
	// on the wire — `sessionFile` is the exception since T46.6.1b, which kept the path in the store.
	it("does not rewrite the fields that are ids, enums or paths, even when one carries the value", () => {
		vaultWithSecret();
		const store = fleet("fleet-redact-fields");
		const id = `${SPAWNED}-${SECRET}`;
		store.apply(started!.channel, { ...started!.data, id, type: `agent-for-${SECRET}`, description: "read SPIKE.md" });
		store.apply(usageTop!.channel, { ...usageTop!.data, id, model: `macstrata/${SECRET}-q4`, thinking: SECRET, requestedThinking: SECRET, parentAgentId: `parent-${SECRET}`, workflowId: `wf-${SECRET}` });
		// The key is not rewritten either — the record is addressed by the id, so this is the same refusal,
		// read off the object rather than off a field of the row.
		expect(Object.keys(store.snapshot().agents)).toEqual([id]);
		const row = store.snapshot().agents[id]!;
		expect(row.id).toBe(id);
		expect(row.type).toBe(`agent-for-${SECRET}`);
		expect(row.model).toBe(`macstrata/${SECRET}-q4`);
		expect(row.thinking).toBe(SECRET);
		expect(row.requestedThinking).toBe(SECRET);
		expect(row.parentAgentId).toBe(`parent-${SECRET}`);
		expect(row.workflowId).toBe(`wf-${SECRET}`);
		expect(row.description).toBe("read SPIKE.md");

		// `handle` and `sessionFile` reach a row only through a persisted entry, so the seeded row is where
		// they are pinned: the drilldown addresses the agent by `handle` and opens `sessionFile`, and a
		// rewritten path opens nothing. `alias` rides on the same entry and looks exactly as much like an
		// identifier, which is what fooled the first pass at this — but it is `handleBase(name)` over the
		// calling model's own `name`, and `handleBase` keeps `[a-z0-9_-]` verbatim, so it is free text in an
		// identifier's clothing. It is redacted; `handle` is not, because that one derives from the agent
		// **type** and never from a payload a model wrote.
		store.seed([{ ...entries.completedAgent, data: { ...entries.completedAgent.data, handle: `@${SECRET}`, alias: `alias-${SECRET}` } }]);
		const seeded = store.snapshot().agents[FINISHED]!;
		expect(seeded.handle).toBe(`@${SECRET}`);
		expect(seeded.alias).toBe(`alias-${MARK}`);
		expect(seeded.alias).not.toContain(SECRET);
		expect(seeded.sessionFile).toContain(".jsonl");
	});
});
