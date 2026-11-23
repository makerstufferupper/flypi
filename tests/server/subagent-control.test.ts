/**
 * T46.6.3 — `src/server/subagent-control.ts`: **stop** and **steer** one top-level subagent, spoken to the
 * `@tintinweb/pi-subagents` RPC handlers over the pi extension bus
 * (`.scratch/plans/t46-6-plan.md` decisions 6-10).
 *
 * What the bus answers with is not proved here. `.scratch/live/t46-6-spike.md` proved it against the real
 * 0.26.2 handler and a live spawned child: both channels are answered, the reply rides
 * `` `${channel}:reply:${requestId}` ``, and the refusal strings are exactly the five mapped below. What this
 * file owns is flypi's half of that conversation, which needs the strings replayed rather than produced —
 * `FakeBus` is a stand-in extension that quotes `$SA` verbatim (`dist/cross-extension-rpc.js:149-193`) and
 * nothing more:
 *
 * - **Routed by the row's own conversation** (decision 9). Agent ids do not cross conversations: conversation
 *   B answers A's id with `Agent not found`, so a control emitted on the *active* conversation for a row of
 *   another one reads as a vanished agent rather than as a wrong address.
 * - **Correlated on the id flypi generated**, and on nothing else (decision 8). The requestId is part of the
 *   reply channel's name, so a fixed id would cross-deliver two replies to one listener.
 * - **Success is `success === true`, not the presence of `data`** (decision 10). `steer` replies
 *   `{"success":true}` with no `data` at all, and a stop that ran out of settle time replies
 *   `{"success":true,"data":{"settled":false}}`; reading `data` to decide calls both of them failures.
 * - **The extension is optional**, so a reply is never guaranteed: silence is `no-answer` after a bounded wait
 *   rather than a hang or a throw, and the wait is above the 5 s settle default a real stop is measured at
 *   (628 ms unwinding, 5 s bound, 60 s clamp).
 * - **The refusal keeps the host's own words**, because "a parent owns it" and "it already finished" are
 *   different next moves for the operator.
 */
import { describe, expect, it, vi } from "vitest";
import {
	controlSubagent,
	FLEET_CONTROL_WAIT_MS,
	type ControlBus,
	type SubagentControlRequest,
} from "../../src/server/subagent-control.ts";
import type { SubagentControl } from "../../src/server/protocol.ts";

/** The request as `$SA`'s handler receives it: `requestId` is what the reply channel is named by. */
interface RpcRequest {
	requestId: string;
	agentId: string;
	message?: string;
	settleTimeoutMs?: unknown;
}

/** The stand-in's idea of one agent: does this conversation know it, does it own it, is it running? */
interface FakeAgent {
	owned?: boolean;
	running?: boolean;
	/** What `waitForSettled` returns inside the 5 s bound. `false` is the bound having passed first. */
	settled?: boolean;
}

/** Every refusal `$SA` can answer a `stop` or a `steer` with, verbatim (`cross-extension-rpc.ts:149-193`). */
const NOT_FOUND = "Agent not found";
const OWNED = "Agent is owned by another agent or workflow";
const NOT_RUNNING = "Agent is not running";
const EMPTY_MESSAGE = "Steer message must be a non-empty string";
const BAD_SETTLE = "settleTimeoutMs must be a number of milliseconds";

/**
 * The bus as an extension sees it: `emitTo` runs one conversation's handler, and what a handler emits lands on
 * the host listeners `on(...)` registers — which is the whole transport `.0` spike proved for the real
 * extension, minus the real extension.
 */
class FakeBus implements ControlBus {
	readonly requests: { conversationId: string; channel: string; data: RpcRequest }[] = [];
	readonly replies: { requestId: string; frame: unknown }[] = [];
	#extensions = new Map<string, (request: RpcRequest) => void>();
	#host = new Map<string, Set<(data: unknown) => void>>();

	/** Install one conversation's RPC handler, the way `$SA` registers one per activation (`index.ts:776,793`). */
	serve(conversationId: string, agents: Record<string, FakeAgent>): void {
		for (const verb of ["stop", "steer"] as const) {
			this.#extensions.set(`${conversationId}\0subagents:rpc:${verb}`, (request) => {
				const channel = `subagents:rpc:${verb}`;
				// The checks, in `$SA`'s own order: settle bound, then the message, then ownership, then running.
				if (verb === "stop" && request.settleTimeoutMs !== undefined && typeof request.settleTimeoutMs !== "number") {
					return this.answer(channel, request.requestId, { success: false, error: BAD_SETTLE });
				}
				if (verb === "steer" && (typeof request.message !== "string" || request.message.trim().length === 0)) {
					return this.answer(channel, request.requestId, { success: false, error: EMPTY_MESSAGE });
				}
				const agent = agents[request.agentId];
				if (!agent) return this.answer(channel, request.requestId, { success: false, error: NOT_FOUND });
				if (agent.owned) return this.answer(channel, request.requestId, { success: false, error: OWNED });
				if (agent.running === false) return this.answer(channel, request.requestId, { success: false, error: NOT_RUNNING });
				this.answer(channel, request.requestId, verb === "steer" ? { success: true } : { success: true, data: { settled: agent.settled !== false } });
			});
		}
	}

	emitTo(conversationId: string, channel: string, data: unknown): void {
		this.requests.push({ conversationId, channel, data: data as RpcRequest });
		// Synchronous, as the real handler is for `steer`: the reply can land before `emitTo` returns.
		this.#extensions.get(`${conversationId}\0${channel}`)?.(data as RpcRequest);
	}

	on(channel: string, handler: (data: unknown) => void): () => void {
		const handlers = this.#host.get(channel) ?? new Set<(data: unknown) => void>();
		this.#host.set(channel, handlers);
		handlers.add(handler);
		return () => handlers.delete(handler);
	}

	/** An extension answering: the reply rides the channel the request's **own** id names. */
	answer(channel: string, requestId: string, frame: unknown): void {
		this.replies.push({ requestId, frame });
		for (const handler of [...(this.#host.get(`${channel}:reply:${requestId}`) ?? [])]) handler(frame);
	}

	/** Who is still listening on a channel, so a retired request can be shown to have let go. */
	listeners(channel: string): number {
		return this.#host.get(channel)?.size ?? 0;
	}

	/** The last thing flypi asked for on a channel, including the id it invented. */
	last(channel: string): { conversationId: string; data: RpcRequest } {
		const found = [...this.requests].reverse().find((request) => request.channel === channel);
		if (!found) throw new Error(`nothing emitted on ${channel}`);
		return { conversationId: found.conversationId, data: found.data };
	}

	/** The request id flypi generated for the last request on a channel — the only thing that names its reply. */
	lastId(channel: string): string {
		return this.last(channel).data.requestId;
	}
}

const STOP = "subagents:rpc:stop";
const STEER = "subagents:rpc:steer";

const stop = (conversationId: string, agentId: string): SubagentControlRequest => ({ verb: "stop", conversationId, agentId });
const steer = (conversationId: string, agentId: string, message: string): SubagentControlRequest => ({ verb: "steer", conversationId, agentId, message });

/**
 * One bus holding two conversations, as the daemon does: `conv-a` has one running top-level agent, and
 * `conv-b` has none of its own — so it answers `Agent not found` for `conv-a`'s id, which is what §Spike row 4
 * measured on a shared root (per-activation managers, ids that do not cross).
 */
function served(agents: Record<string, FakeAgent> = { "a-1": { running: true } }): FakeBus {
	const bus = new FakeBus();
	bus.serve("conv-a", agents);
	bus.serve("conv-b", {});
	return bus;
}

describe("stopping and steering a subagent over the bus", () => {
	it("stops an agent on the conversation its own row came from, and reports it settled", async () => {
		const bus = served();
		const outcome = await controlSubagent(bus, stop("conv-a", "a-1"));

		expect(outcome).toEqual({ ok: true, agentId: "a-1", settled: true });
		const { conversationId, data } = bus.last(STOP);
		expect(conversationId).toBe("conv-a");
		// `settleTimeoutMs` is **not** sent: the extension's own 5 s default is what the wait is sized against,
		// and a value flypi invented would be one more thing to get wrong (`settleTimeoutMs must be a number…`).
		expect(Object.keys(data).sort()).toEqual(["agentId", "requestId"]);
		expect(data.agentId).toBe("a-1");
		expect(data.requestId).toBeTruthy();
	});

	// Decision 9, and the case the spike measured: the extension answers only for its own conversation's
	// agents, so an address that is merely *a* conversation is wrong in a way the operator cannot read. The
	// routing is the whole requirement here, and it is asserted twice — where the request went, and what came
	// back from there.
	it("asks the row's conversation and not another, so a wrong address is not a vanished agent", async () => {
		const bus = served();
		// The row belongs to conv-a; this request is put to conv-b, whose own manager has never heard of the id.
		const misrouted = await controlSubagent(bus, stop("conv-b", "a-1"));

		expect(misrouted).toEqual({ ok: false, agentId: "a-1", code: "not-found", message: NOT_FOUND });
		expect(bus.last(STOP).conversationId).toBe("conv-b");
		// And the same request, addressed as the row says, is a stop. One id, two conversations, two answers.
		expect(await controlSubagent(bus, stop("conv-a", "a-1"))).toEqual({ ok: true, agentId: "a-1", settled: true });
		expect(bus.last(STOP).conversationId).toBe("conv-a");
	});

	it("asks a steer the host's own way, and treats a reply with no data as a success", async () => {
		const bus = served();
		// `$SA` replies `{"success":true}` with no `data` for a steer (`cross-extension-rpc.ts:151-161`,
		// §Spike: 0 ms). Code that reads `data` to decide success calls this a failure.
		const outcome = await controlSubagent(bus, steer("conv-a", "a-1", "the CI failure is on the fixture, not your change"));

		expect(outcome).toEqual({ ok: true, agentId: "a-1", settled: false });
		const { data } = bus.last(STEER);
		expect(data.message).toBe("the CI failure is on the fixture, not your change");
		expect(data.agentId).toBe("a-1");
	});

	// `settled` is not a success flag: the reply can arrive as late as the settle bound, and `false` means the
	// bound passed with something still unwinding. The stop was requested and may well have landed.
	it("reports a stop that ran out of settle time as a success that has not settled", async () => {
		const bus = served({ "a-1": { running: true, settled: false } });
		expect(await controlSubagent(bus, stop("conv-a", "a-1"))).toEqual({ ok: true, agentId: "a-1", settled: false });
	});

	it("correlates the reply on the id it generated, and on nothing else", async () => {
		// Nothing answers on this bus: the request is answered by hand, below.
		const quiet = new FakeBus();
		const pending = controlSubagent(quiet, stop("conv-a", "a-1"));
		const requestId = quiet.last(STOP).data.requestId;
		// A generated id, not a fixed one: it is part of the reply channel's name, so two in-flight requests
		// sharing an id would each hear the other's reply.
		expect(requestId).not.toBe("flypi-stop");
		expect(requestId).not.toBe(quiet.last(STOP).data.agentId);

		// A reply for some other request must not be taken for this one — not while it is outstanding, and not
		// after it is retired either.
		quiet.answer(STOP, "someone-elses-request", { success: true, data: { settled: true } });
		expect(await Promise.race([pending, Promise.resolve("still waiting")])).toBe("still waiting");

		quiet.answer(STOP, requestId, { success: true, data: { settled: true } });
		expect(await pending).toEqual({ ok: true, agentId: "a-1", settled: true });
	});

	// The five strings the host can refuse with, each its own code, with the host's own words kept. Nested and
	// workflow-owned rows never reach here from the panel (`openable` hides the control), so `owned` is the
	// host's backstop for a stale row rather than the common path — and it still has to be told apart.
	it.each([
		[OWNED, "owned"],
		[NOT_FOUND, "not-found"],
		[NOT_RUNNING, "not-running"],
		[EMPTY_MESSAGE, "bad-request"],
		[BAD_SETTLE, "bad-request"],
	] as const)("maps %j to %s, keeping the host's words", async (error, code) => {
		const quiet = new FakeBus();
		const pending = controlSubagent(quiet, stop("conv-a", "a-1"));
		quiet.answer(STOP, quiet.last(STOP).data.requestId, { success: false, error });
		const outcome = await pending;
		expect(outcome).toEqual({ ok: false, agentId: "a-1", code, message: error });
		// A refusal is a sentence an operator can act on, never a stack.
		expect(outcome.ok === false && /(\n|at .*\.ts:\d+)/.test(outcome.message)).toBe(false);
	});

	it("refuses a control for an agent that is not running, through the handler itself", async () => {
		const bus = served({ "a-1": { running: false } });
		expect(await controlSubagent(bus, stop("conv-a", "a-1"))).toEqual({ ok: false, agentId: "a-1", code: "not-running", message: NOT_RUNNING });
		expect(await controlSubagent(bus, steer("conv-a", "a-1", "one more thing"))).toEqual({ ok: false, agentId: "a-1", code: "not-running", message: NOT_RUNNING });
	});

	it("refuses a steer whose message is blank the way the host does, not the way the panel does", async () => {
		// The panel disables Send while the box is empty, but a whitespace-only message is legal on the wire and
		// the host is the one that says what counts as empty.
		const bus = served();
		expect(await controlSubagent(bus, steer("conv-a", "a-1", "   "))).toEqual({ ok: false, agentId: "a-1", code: "bad-request", message: EMPTY_MESSAGE });
	});

	// A refusal this file has never seen is still a refusal the operator reads in the host's words. `bad-request`
	// is the one code whose page text passes the reason through, so an unmapped sentence is told as it was said
	// rather than as a wrong specific reason.
	it("keeps a refusal it does not recognise, and says so as the host's own reason", async () => {
		for (const frame of [{ success: false, error: "Agent not found or still running" }, { success: false }, null, {}, "no"]) {
			const quiet = new FakeBus();
			const pending = controlSubagent(quiet, stop("conv-a", "a-1"));
			quiet.answer(STOP, quiet.last(STOP).data.requestId, frame);
			const outcome = await pending;
			expect(outcome.ok).toBe(false);
			if (outcome.ok) continue;
			expect(outcome.code, JSON.stringify(frame)).toBe("bad-request");
			expect(outcome.message, JSON.stringify(frame)).toBe(typeof (frame as { error?: unknown })?.error === "string" ? (frame as { error: string }).error : "");
		}
	});

	// The negative control of §Spike row 2: no package, no handler, **silence** — not an error frame. flypi
	// waits, gives up, and says the outcome is unknown. That is a normal answer here, not an exception.
	it("answers `no-answer` when nothing on the conversation is a subagents extension", async () => {
		vi.useFakeTimers();
		try {
			const bus = new FakeBus();
			let outcome: SubagentControl | undefined;
			void controlSubagent(bus, stop("conv-a", "a-1")).then((value) => {
				outcome = value;
			});
			await vi.advanceTimersByTimeAsync(FLEET_CONTROL_WAIT_MS - 1);
			expect(outcome).toBeUndefined(); // and it did not give up early
			await vi.advanceTimersByTimeAsync(1);
			expect(outcome?.ok).toBe(false);
			expect(outcome).toMatchObject({ ok: false, agentId: "a-1", code: "no-answer" });
			// The reply listener goes with the wait: the request id is part of the channel name, so a listener
			// left behind is a leak per request rather than one shared leak.
			expect(bus.listeners(`${STOP}:reply:${bus.last(STOP).data.requestId}`)).toBe(0);
			expect(bus.requests).toHaveLength(1); // and it asks once, with no retry
		} finally {
			vi.useRealTimers();
		}
	});

	// Decision 8: the wait is above the settle bound, because a stop that has to unwind its child's turn is
	// measured at 628 ms against a 5 s default. A wait inside that bound reports a stop that worked as a failure.
	it("waits longer than the extension is allowed to spend settling", async () => {
		expect(FLEET_CONTROL_WAIT_MS).toBeGreaterThan(5_000);
		// A reply that takes most of the bound is still an answer, so the wait is slack rather than a race.
		vi.useFakeTimers();
		try {
			const bus = new FakeBus();
			let outcome: SubagentControl | undefined;
			void controlSubagent(bus, stop("conv-a", "a-1")).then((value) => {
				outcome = value;
			});
			const requestId = bus.last(STOP).data.requestId;
			await vi.advanceTimersByTimeAsync(19_000);
			bus.answer(STOP, requestId, { success: true, data: { settled: false } });
			await Promise.resolve();
			expect(outcome).toEqual({ ok: true, agentId: "a-1", settled: false });
		} finally {
			vi.useRealTimers();
		}
	});

	it("lets go of the reply channel once a reply has been taken", async () => {
		const bus = served();
		await controlSubagent(bus, stop("conv-a", "a-1"));
		const requestId = bus.lastId(STOP);
		expect(bus.listeners(`${STOP}:reply:${requestId}`)).toBe(0);
		// A duplicate reply — a second stop's echo, a late frame — finds no listener and cannot resolve twice.
		bus.answer(STOP, requestId, { success: false, error: NOT_RUNNING });
		expect(bus.replies).toHaveLength(2);
	});

	// The two verbs are one path on purpose: a stop and a steer that drift apart in addressing, correlation or
	// error mapping are two bugs where one was fixed (`src/docs/pitfalls.md:47`).
	it("speaks both verbs on one path, with the same address and the same id discipline", async () => {
		const bus = served();
		expect(await controlSubagent(bus, stop("conv-a", "a-1"))).toEqual({ ok: true, agentId: "a-1", settled: true });
		expect(await controlSubagent(bus, steer("conv-a", "a-1", "stop reading and write the test"))).toEqual({ ok: true, agentId: "a-1", settled: false });

		const stopRequest = bus.requests[0]!;
		const steerRequest = bus.requests[1]!;
		expect(stopRequest.channel).toBe(STOP);
		expect(steerRequest.channel).toBe(STEER);
		expect([stopRequest.conversationId, steerRequest.conversationId]).toEqual(["conv-a", "conv-a"]);
		// Two in-flight requests need two ids, or each listener hears the other's reply.
		expect(steerRequest.data.requestId).not.toBe(stopRequest.data.requestId);
	});
});
