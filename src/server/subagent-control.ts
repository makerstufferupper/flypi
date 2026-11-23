/**
 * T46.6.3 — **stop** and **steer** one top-level subagent, spoken to `@tintinweb/pi-subagents` over the pi
 * extension bus (`.scratch/plans/t46-6-plan.md` decisions 6-10).
 *
 * One function, both verbs. They are one path because two paths that address, correlate and refuse
 * independently are two bugs where one was fixed (`src/docs/pitfalls.md:47`), and upstream they already are one
 * pair: `subagents:rpc:stop` and `subagents:rpc:steer`, each answered on
 * `` `${channel}:reply:${requestId}` `` with `{success:true,data?}|{success:false,error}`
 * (`$SA/src/cross-extension-rpc.ts:151-193`).
 *
 * Whether that transport answers at all was settled by `.scratch/live/t46-6-spike.md`, against the real 0.26.2
 * handler and a live spawned child: it does — steer at 0 ms, stop at 13 ms, 628 ms when the child's run had to
 * unwind. Three of its measurements are the shape of this file, and `tests/server/subagent-control.test.ts`
 * pins each one with a listener that quotes those strings back:
 *
 * - **The conversation is part of the address** (decision 9). One id asked of two conversations gets
 *   `Agent not found` from the second, because each activation has its own manager. So `emitTo` takes the
 *   **row's own** `conversationId`, and a control emitted on the conversation the page happens to be looking at
 *   fails as a vanished agent. Nothing here guesses a conversation for an id.
 * - **A reply is never guaranteed** (decision 8). A conversation with no extension is silence, not an error, so
 *   flypi owns the wait: `FLEET_CONTROL_WAIT_MS`, above the 5 s settle default the extension may spend inside a
 *   single `stop`, and the answer it gives out is `no-answer` — an outcome the page is told is *unknown*, never a
 *   failure.
 * - **`success === true` is the answer, not the presence of `data`** (decision 10). A steer replies
 *   `{"success":true}` with no `data` at all, and a stop whose settle bound passed replies
 *   `{"success":true,"data":{"settled":false}}`. Reading `data` to decide calls both of them failures.
 *
 * The request id is flypi's own and it is the only correlation there is: it names the reply channel, so a fixed
 * id would cross-deliver two replies to two in-flight requests. The page's `requestId` never reaches the bus.
 *
 * This module holds no conversation, no fleet row and no path. It cannot look an agent up, so it cannot act on
 * one the caller did not name, and it cannot open a file the caller chose: the id it speaks is
 * `FleetRowSchema.id` (`src/server/protocol.ts`), and the host's `assertOwned` is the backstop for a row the page
 * had no business offering (`Agent is owned by another agent or workflow` → `owned`).
 */
import { randomUUID } from "node:crypto";
import type { SubagentControl, SubagentControlCode } from "./protocol.ts";

/**
 * How long flypi waits for one control reply before it calls the outcome unknown.
 *
 * Above the extension's settle bound, not inside it: `stop` awaits `waitForSettled` with a 5 s default (clamped
 * to 60 s), and a reply that legitimately arrives at 4.9 s is a stop that worked (§Spike: 628 ms measured for a
 * child that had to unwind). A wait inside that bound reports a successful stop as a failure, which is worse than
 * waiting. Twenty seconds is four settle bounds of slack, and still short enough that an operator who closed the
 * tab is not hanging a request open for a minute — the page's own wait is above *this* one
 * (`ui/lib/app-state.svelte.ts`), so the answer with the real reason is the one that wins.
 */
export const FLEET_CONTROL_WAIT_MS = 20_000;

/** The bus as this module needs it: speak into one conversation, hear what a conversation says back. */
export interface ControlBus {
	emitTo(conversationId: string, channel: string, data: unknown): void;
	on(channel: string, handler: (data: unknown) => void): () => void;
}

/** One control, addressed the only way an agent can be addressed: its conversation, its id, and for a steer, the message. */
export type SubagentControlRequest =
	| { verb: "stop"; conversationId: string; agentId: string }
	| { verb: "steer"; conversationId: string; agentId: string; message: string };

/**
 * Every way `$SA` 0.26.2 refuses a `stop` or a `steer`, quoted from `src/cross-extension-rpc.ts:149-193` and
 * confirmed verbatim by the spike. Both validation strings are `bad-request`: they say the *request* was wrong,
 * which is what the page can act on, and its text passes the host's reason through.
 */
const REFUSALS: Record<string, SubagentControlCode> = {
	"Agent is owned by another agent or workflow": "owned",
	"Agent not found": "not-found",
	"Agent is not running": "not-running",
	"Steer message must be a non-empty string": "bad-request",
	"settleTimeoutMs must be a number of milliseconds": "bad-request",
};

/** What a wait that ended says. The code, not this sentence, is what the page renders. */
const NO_ANSWER = `the subagents extension answered nothing within ${FLEET_CONTROL_WAIT_MS} ms`;

/**
 * Ask one conversation's extension to stop or steer one agent, and answer with the outcome. Never throws: a
 * refusal, a reply nobody recognises and silence are each an answer, and the caller is a socket that has one
 * frame to send.
 */
export function controlSubagent(bus: ControlBus, request: SubagentControlRequest): Promise<SubagentControl> {
	const { agentId, conversationId } = request;
	const channel = `subagents:rpc:${request.verb}`;
	// Part of the reply channel's name, so it is unique per in-flight request by construction.
	const requestId = randomUUID();
	// A stop sends the address and nothing else. `settleTimeoutMs` is deliberately absent: the extension's own
	// default is what the wait above is sized against, and a value here would be one more thing to get refused.
	const payload = request.verb === "steer" ? { requestId, agentId, message: request.message } : { requestId, agentId };

	return new Promise((resolve) => {
		const finish = (outcome: SubagentControl): void => {
			clearTimeout(timer);
			unsubscribe();
			resolve(outcome);
		};
		// Both set up before the emit: the real handler answers a `steer` synchronously, so a reply can be here
		// before `emitTo` returns. Subscribing afterwards would miss it, and a timer created afterwards would leave
		// `finish` clearing something that does not exist yet.
		const timer = setTimeout(() => finish({ ok: false, agentId, code: "no-answer", message: NO_ANSWER }), FLEET_CONTROL_WAIT_MS);
		// The reply channel carries *this* request's id, so the listener is retired with the request — a leak per
		// request rather than one shared leak, and a late frame cannot resolve a settled one.
		const unsubscribe = bus.on(`${channel}:reply:${requestId}`, (data) => finish(outcome(data, agentId)));
		bus.emitTo(conversationId, channel, payload);
	});
}

/**
 * What a reply frame means. `success === true` and nothing else (decision 10); `settled` is read out of `data`
 * when the reply has any, which is how a steer's bare success and a stop that ran out of settle time both come
 * back `settled: false` — one with nothing to settle, the other still unwinding, both successes.
 *
 * A refusal keeps the host's sentence and adds a code, so the page renders each outcome without parsing prose.
 * A reply that is not a reply at all — no `success`, no `error`, not even an object — is a refusal whose reason
 * the host never gave, which is `bad-request` with an empty message: the words the page falls back to, and not a
 * claim that the agent is fine.
 */
function outcome(reply: unknown, agentId: string): SubagentControl {
	const frame = reply as { success?: unknown; data?: unknown; error?: unknown } | null | undefined;
	if (frame?.success === true) {
		return { ok: true, agentId, settled: (frame.data as { settled?: unknown } | undefined)?.settled === true };
	}
	// Verbatim, and verbatim is safe: `$SA` answers `error: err?.message` (`cross-extension-rpc.ts:68`), so there
	// is a sentence here and never a stack.
	const message = typeof frame?.error === "string" ? frame.error : "";
	return { ok: false, agentId, code: REFUSALS[message] ?? "bad-request", message };
}
