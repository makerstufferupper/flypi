/**
 * Which chat a fleet snapshot lands on, and when the page asks for one (T46.5.1, T46.5.4).
 *
 * No component here, because the question is not what the page renders: it is which `Chat` the frame is
 * written to, and which edge puts a read on the wire. The snapshot carries no conversation id (`src/server/protocol.ts:585`), so the request id is
 * the only thing that can route a late reply to the chat that asked instead of the one on screen — and the
 * push frame carries a conversation id, which must find a chat or be dropped.
 *
 * The transport fake is copied from `ui/app.test.ts:22-37` rather than imported: that file is the harness
 * every other UI test shares, and it stays untouched.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { FLEET_CONTROL_WAIT_MS, FLEET_READ_WAIT_MS, FlypiAppState } from "./app-state.svelte.ts";
import type { ClientCommand, FleetRow, ServerFrame, SubagentControl, SubagentsSnapshot, SubagentTranscript } from "../../src/server/protocol.ts";
import type { RenderedMessage } from "../../src/shared/transcript.ts";
import type { Transport } from "./client.ts";

type Signal = ServerFrame | { type: "connected" } | { type: "disconnected" };

class FakeTransport implements Transport {
	sent: ClientCommand[] = [];
	#handlers = new Set<(signal: Signal) => void>();

	on(handler: (signal: Signal) => void): () => void {
		this.#handlers.add(handler);
		return () => this.#handlers.delete(handler);
	}

	send(command: ClientCommand): void {
		this.sent.push(command);
	}

	emit(signal: Signal): void {
		for (const handler of this.#handlers) handler(signal);
	}
}

type SubagentsRead = Extract<ClientCommand, { type: "subagents" }>;

const fleetReads = (transport: FakeTransport): SubagentsRead[] =>
	transport.sent.filter((command): command is SubagentsRead => command.type === "subagents");

const sent = (transport: FakeTransport, type: string): ClientCommand[] =>
	transport.sent.filter((command) => command.type === type);

/** Commands of one type, with that command's own fields readable (no cast at each call site). */
const sentOf = <T extends ClientCommand["type"]>(transport: FakeTransport, type: T): Extract<ClientCommand, { type: T }>[] =>
	transport.sent.filter((command): command is Extract<ClientCommand, { type: T }> => command.type === type);

/** Every drilldown read the page has put on the wire, in order. */
const transcriptReads = (transport: FakeTransport) => sentOf(transport, "subagentTranscript");

const said = (text: string): RenderedMessage[] => [{ role: "assistant", blocks: [{ kind: "text", text }] }];

/** The answer to a row's read, as the resource dispatcher sends it: the request id and no conversation. */
function answerTranscript(transport: FakeTransport, requestId: string, answer: SubagentTranscript): void {
	transport.emit({ type: "result", requestId, subagentTranscript: answer });
}

/** The conversations the page told the server to follow (`resume`) or let go (`unsubscribe`), in order. */
const edges = (transport: FakeTransport, type: "resume" | "unsubscribe"): string[] =>
	sentOf(transport, type).map((command) => command.conversationId);

/** Which conversations each fleet read asked about, in the order they went out. */
const readConversations = (transport: FakeTransport): (string | undefined)[] =>
	fleetReads(transport).map((command) => command.conversationId);

/** Let a command's own reply land: `deleteSession` removes its chat in a continuation of that promise. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

const agent = (over: Partial<FleetRow> = {}): FleetRow => ({
	id: "a1",
	type: "general-purpose",
	description: "reads the repo",
	status: "running",
	depth: 1,
	...over,
});

/** A page holding two conversations, the **second** one on screen and the first detached. */
function openTwo(): { app: FlypiAppState; transport: FakeTransport } {
	const transport = new FakeTransport();
	const app = new FlypiAppState(transport);
	app.watch();
	transport.emit({ type: "connected" });
	// A result naming a conversation *and* a session path is the server binding a file: `handleFrame`
	// recognises it structurally, so two of them are two chats, the second one active.
	transport.emit({ type: "result", requestId: "r1", conversationId: "c1", sessionPath: "/tmp/a.jsonl" });
	transport.emit({ type: "result", requestId: "r2", conversationId: "c2", sessionPath: "/tmp/b.jsonl" });
	return { app, transport };
}

describe("the fleet snapshot and its push frame", () => {
	it("lands on the chat that asked for it, not the one on screen", () => {
		const { app, transport } = openTwo();
		expect(app.chats.length).toBe(2);
		const first = app.chats[0]!;
		expect(app.activeChatId).toBe(app.chats[1]!.id);

		app.loadFleet(first);
		const requestId = fleetReads(transport).at(-1)!.requestId;
		expect(requestId).toBeTruthy();

		// The answer to that read, arriving while a different chat is on screen. It names the request and no
		// conversation, exactly as the resource dispatcher answers a read (src/server/index.ts:302).
		transport.emit({ type: "result", requestId: requestId!, subagents: { availability: "available", agents: { a1: agent() } } });

		expect(first.fleet?.agents.a1?.status).toBe("running");
		// The projection follows the chat being looked at, and that one never asked.
		expect(app.fleet).toBeUndefined();
	});

	it("drops a push frame for a conversation no chat owns", () => {
		const { app, transport } = openTwo();
		expect(() =>
			transport.emit({ type: "subagents", conversationId: "c-nobody", availability: "available", agents: { a1: agent() } }),
		).not.toThrow();
		for (const chat of app.chats) expect(chat.fleet).toBeUndefined();
	});

	it("writes a push frame to the chat that owns the conversation it names", () => {
		const { app, transport } = openTwo();
		// The frame the sender coalesces out of `subagents:*` events, for the conversation on screen.
		transport.emit({ type: "subagents", conversationId: "c2", availability: "available", agents: { a1: agent() } });
		expect(app.chats[1]!.fleet?.agents.a1?.status).toBe("running");
		// The other chat gains nothing that was not its own, and the projection is the chat on screen.
		expect(app.chats[0]!.fleet).toBeUndefined();
		expect(app.fleet?.agents.a1?.type).toBe("general-purpose");
	});

	// What `app.fleet` holds is the interface T46.5.2's view module reads. Either path could write the wrong
	// object and still typecheck — a push frame assigned whole (`chat.fleet = frame`) carries the frame's own
	// `conversationId` alongside the snapshot's two fields — so the shape is pinned here, for both of them.
	it("holds exactly the two fields of a snapshot, whichever path wrote it", () => {
		const { app, transport } = openTwo();
		const rows = { a1: agent(), b2: agent({ id: "b2", status: "completed" }) };
		// The snapshot answer to the read the attach made, for the chat on screen.
		transport.emit({ type: "result", requestId: fleetReads(transport).at(-1)!.requestId!, subagents: { availability: "available", agents: rows } });
		expect(app.fleet).toEqual({ availability: "available", agents: rows });
		expect(Object.keys(app.fleet!)).toEqual(["availability", "agents"]);
		expect(Object.keys(app.fleet!.agents)).toEqual(["a1", "b2"]); // keyed by agent id, as the events keyed them

		// The push frame, which spells the same two fields out flat on the wire.
		const stopped = agent({ id: "c3", status: "stopped" });
		transport.emit({ type: "subagents", conversationId: "c2", availability: "unavailable", agents: { c3: stopped } });
		expect(app.fleet).toEqual({ availability: "unavailable", agents: { c3: stopped } });
		expect(Object.keys(app.fleet!)).toEqual(["availability", "agents"]);
		expect(Object.keys(app.fleet!.agents)).toEqual(["c3"]);
	});

	// A restart forgets the conversation, and the chat that held it is reopened on its own file (§T46.3).
	// Everything bound to the forgotten conversation is rebuilt there — its transcript, its debug snapshot,
	// its notes — and its fleet belongs to that list: the rows describe agents that no conversation answers
	// for any more, and a fleet read that fails afterwards would leave them on screen indefinitely.
	it("drops the forgotten conversation's fleet when the chat is rebound", () => {
		const { app, transport } = openTwo();
		const rebound = app.chats[0]!;
		transport.emit({ type: "subagents", conversationId: "c1", availability: "available", agents: { a1: agent() } });
		expect(rebound.fleet?.agents.a1?.status).toBe("running"); // control: the rows are there before the rebind

		transport.emit({ type: "error", message: "unknown conversation c1", code: "unknownConversation", conversationId: "c1" });
		const reopened = sent(transport, "switchSession").at(-1) as { requestId: string; sessionPath: string };
		expect(reopened.sessionPath).toBe("/tmp/a.jsonl");
		// The same file answered by a conversation of its own, so the chat is rebuilt rather than replaced.
		transport.emit({ type: "result", requestId: reopened.requestId, conversationId: "c9", sessionPath: "/tmp/a.jsonl" });

		expect(rebound.conversationId).toBe("c9"); // control: the rebind happened
		expect(rebound.fleet).toBeUndefined();
	});

	// The other direction: the chat is gone while its read is still in flight. The reply names only the
	// request (`src/server/index.ts:302`), so once its chat is off the page there is nothing left to write
	// to — and the chat on screen must not become the substitute for one the user deleted.
	it("does not write a fleet reply whose chat was deleted onto the chat on screen", async () => {
		const { app, transport } = openTwo();
		const gone = app.chats[0]!;
		app.loadFleet(gone);
		const requestId = fleetReads(transport).at(-1)!.requestId!;

		app.deleteSession("/tmp/a.jsonl");
		transport.emit({ type: "result", requestId: (sent(transport, "deleteSession").at(-1) as { requestId: string }).requestId });
		await settled();
		expect(app.chats).toHaveLength(1); // control: the delete landed, and the read is still unanswered

		transport.emit({ type: "result", requestId, subagents: { availability: "available", agents: { a1: agent() } } });
		for (const chat of app.chats) expect(chat.fleet).toBeUndefined();
		expect(app.fleet).toBeUndefined();
	});

	it("asks for a conversation's fleet when that conversation attaches", () => {
		const { app, transport } = openTwo();
		const before = fleetReads(transport).length;

		// The real switch: a sidebar row goes through `openSession`, which is what re-attaches a detached chat.
		app.openSession(app.chats[0]!.sessionPath!);
		expect(app.activeChatId).toBe(app.chats[0]!.id);

		const added = fleetReads(transport).slice(before);
		expect(added.length).toBe(1);
		// What goes on the wire is the conversation the chat is bound to. `activeChatId` is the page's own row
		// id (`chat-N`), and a read that carried it would be refused as an unknown conversation.
		expect(added[0]!.conversationId).toBe("c1");
		expect(added[0]!.conversationId).not.toBe(app.activeChatId);
		expect(added[0]!.requestId).toBeTruthy();
	});
});

/**
 * When the page asks for a fleet (T46.5.4). T46.4 measured it live: `resume` has **no** `result` ack and
 * there is no "replay finished" frame, so the snapshot has to be taken as the conversation attaches and can
 * never be held waiting for a frame. Hence the two halves:
 *
 * - the read rides the **attach edge** — one per attach, for the conversation that attached; not one per
 *   `#syncSubscriptions` pass, per turn event, or per conversation the page merely holds (R3: a page with
 *   20 chats must not poll 20 fleet reads);
 * - nothing waits for, or depends on, an ack — a result frame that says nothing about the fleet leaves the
 *   rows alone, and a conversation that pushes **zero** frames still shows its rows, because the read is
 *   what fills it.
 */
describe("the fleet is read on attach and never on an ack", () => {
	it("asks exactly once for the conversation a switch attached", () => {
		const { app, transport } = openTwo();
		const before = fleetReads(transport).length;

		app.openSession(app.chats[0]!.sessionPath!);

		const added = fleetReads(transport).slice(before);
		expect(added.length).toBe(1);
		expect(added[0]!.conversationId).toBe("c1");
		expect(added[0]!.requestId).toBeTruthy();
		// The read rides the same edge as the `resume`: the last thing the page attached to, and the last thing
		// it asked about. `openSession` also refetches the chat's debug snapshot — another lane, not a second
		// read of this one.
		expect(edges(transport, "resume").at(-1)).toBe("c1");
		expect(readConversations(transport)).toEqual(["c1", "c2", "c1"]);
	});

	// The edge is the *change* of attachment, so a second look at a conversation that never left cannot re-read.
	it("does not read a conversation it is already attached to", () => {
		const { app, transport } = openTwo();
		app.openSession(app.chats[0]!.sessionPath!);
		const before = fleetReads(transport).length;

		// The same sidebar row clicked again: `openSession` reuses the chat, makes it active and refetches its
		// debug snapshot. Nothing detached, so nothing re-attaches, so nothing re-reads.
		app.openSession(app.chats[0]!.sessionPath!);
		expect(fleetReads(transport).length).toBe(before);
		expect(readConversations(transport)).toEqual(["c1", "c2", "c1"]);
	});

	// `agent_start` and `agent_settled` both run `#syncSubscriptions` (which chats need a live subscription).
	// If the read hung off that pass instead of off the attach, a long turn would poll its own fleet.
	it("is not re-read by the events of a turn it is already watching", () => {
		const { app, transport } = openTwo();
		let seq = 0;
		const turn = (conversationId: string, event: AgentSessionEvent) =>
			transport.emit({ type: "event", conversationId, seq: ++seq, event });

		// Two whole turns on the conversation on screen, which is watched from the moment it was adopted.
		turn("c2", { type: "agent_start" } as AgentSessionEvent);
		turn("c2", { type: "agent_settled" } as AgentSessionEvent);
		turn("c2", { type: "agent_start" } as AgentSessionEvent);
		turn("c2", { type: "agent_settled" } as AgentSessionEvent);

		expect(readConversations(transport)).toEqual(["c1", "c2"]); // the two adopts, and nothing since
		expect(edges(transport, "resume")).toEqual(["c1", "c2"]); // nor did it re-attach to get them
	});

	// The other half of the same edge: a background turn makes its conversation worth watching again, and that
	// attach reads it too — with no help from the sidebar.
	it("reads once when a background turn brings a conversation back", () => {
		const { app, transport } = openTwo();
		const before = fleetReads(transport).length;

		transport.emit({ type: "event", conversationId: "c1", seq: 1, event: { type: "agent_start" } as AgentSessionEvent });
		expect(app.chats[0]!.transcript.running).toBe(true);
		expect(readConversations(transport).slice(before)).toEqual(["c1"]);

		// The turn settles and the conversation is let go again — settling is not a reason to ask a second time.
		transport.emit({ type: "event", conversationId: "c1", seq: 2, event: { type: "agent_settled" } as AgentSessionEvent });
		expect(readConversations(transport)).toEqual(["c1", "c2", "c1"]);
		expect(edges(transport, "unsubscribe")).toEqual(["c1", "c1"]);
	});

	it("leaves a held fleet alone on a result frame that answers nothing about it", () => {
		const { app, transport } = openTwo();
		const held: SubagentsSnapshot = { availability: "available", agents: { a1: agent(), b2: agent({ id: "b2", status: "completed" }) } };
		transport.emit({ type: "result", requestId: fleetReads(transport).at(-1)!.requestId!, subagents: held });
		expect(app.chats[1]!.fleet).toEqual(held); // control: the read answered and the rows are held

		// Why there is nothing to wait for: the page asks for a replay without a request id at all
		// (`#syncSubscriptions` sends `resume` with `send`, not `request`), so no result frame can be its ack.
		expect(sentOf(transport, "resume").at(-1)!.requestId).toBeUndefined();

		// Two frames that name this conversation and say nothing about its fleet: the ack `resume` does not
		// send, and the reply to another of its reads (the debug snapshot `openSession` refetched).
		transport.emit({ type: "result", requestId: "ack-for-resume", conversationId: "c2" });
		transport.emit({ type: "result", requestId: sentOf(transport, "debug").at(-1)!.requestId!, conversationId: "c2" });

		expect(app.chats[1]!.fleet).toEqual(held);
		expect(app.chats[1]!.fleet!.agents.a1?.status).toBe("running");
		expect(app.chats[1]!.fleet!.agents.b2?.status).toBe("completed");
	});

	it("re-reads a conversation it let go and picked up again", () => {
		const { app, transport } = openTwo();
		// `openTwo` ends with c1 let go: it is neither on screen nor running, so its subscription is gone.
		expect(edges(transport, "unsubscribe")).toEqual(["c1"]);

		app.openSession("/tmp/a.jsonl"); // back to c1
		app.openSession("/tmp/b.jsonl"); // and away again
		app.openSession("/tmp/a.jsonl"); // and back a second time

		// Each attach asked again, in step with the `resume`: no "read once per page" latch. The rows a chat
		// holds after a detach are as old as the last time that conversation was on screen.
		expect(readConversations(transport)).toEqual(["c1", "c2", "c1", "c2", "c1"]);
		expect(edges(transport, "resume")).toEqual(["c1", "c2", "c1", "c2", "c1"]);
		expect(edges(transport, "unsubscribe")).toEqual(["c1", "c2", "c1", "c2"]);
	});

	it("shows a fleet for a conversation that never pushed a frame", () => {
		const transport = new FakeTransport();
		const app = new FlypiAppState(transport);
		app.watch();
		transport.emit({ type: "connected" });
		const opened = sentOf(transport, "newSession").at(-1)!;
		transport.emit({ type: "result", requestId: opened.requestId!, conversationId: "c1", sessionPath: "/tmp/a.jsonl" });

		// The attach asked, and it is all this conversation ever gives the page: `subagents` is seqless and
		// lives in no event log, so a page that was not attached when a row started receives no frame for it
		// (`src/server/protocol.ts:1196-1199`). No push is emitted here, ever.
		const reads = fleetReads(transport);
		expect(reads.length).toBe(1);
		expect(reads[0]!.conversationId).toBe("c1");
		transport.emit({ type: "result", requestId: reads[0]!.requestId!, subagents: { availability: "available", agents: { a1: agent() } } });
		expect(app.fleet?.agents.a1?.status).toBe("running");

		// And letting it go keeps them: detached, this conversation receives nothing at all, so clearing on
		// the unsubscribe would empty a section the read filled. Coming back re-reads (the case above).
		transport.emit({ type: "result", requestId: "r2", conversationId: "c2", sessionPath: "/tmp/b.jsonl" });
		expect(edges(transport, "unsubscribe")).toEqual(["c1"]);
		expect(app.fleet).toBeUndefined(); // c2 is on screen now, and it has asked for nothing of its own
		expect(app.chats[0]!.fleet?.agents.a1?.status).toBe("running");
	});
});

/**
 * The drilldown read (T46.6.2): which conversation is asked, which row the answer lands on, and when the page
 * stops waiting. Three facts drive it, all of them measured rather than assumed:
 *
 * - **the answer names no conversation** (`src/server/resources-server.ts:282-300` answers through the same
 *   generic dispatcher as `subagents`), so the request id is the only thing that can route a late reply to the
 *   row that asked instead of to whatever is on screen — and `§Spike` measured that agent ids do not cross
 *   conversations, so a wrong-routed answer reads as a vanished agent at best;
 * - **a child's transcript is a file read, not a stream**: there is nothing to keep open and nothing to send
 *   back, which is why one row asks once and a re-open re-reads nothing;
 * - **no ack, no replay, no frame is owed** (`§T46.5.4`), so a read that never answers would leave the row
 *   saying "reading…" for the rest of the session. The page owns the wait.
 */
describe("a subagent transcript is read once, on its own conversation", () => {
	afterEach(() => vi.useRealTimers());

	/** The page on one conversation, with a fleet of two openable rows pushed onto it. */
	function openOne(): { app: FlypiAppState; transport: FakeTransport } {
		const transport = new FakeTransport();
		const app = new FlypiAppState(transport);
		app.watch();
		transport.emit({ type: "connected" });
		transport.emit({ type: "result", requestId: "r1", conversationId: "c1", sessionPath: "/tmp/a.jsonl" });
		return { app, transport };
	}

	it("asks for the row's own conversation, named by conversation id and agent id", () => {
		const { app, transport } = openOne();
		app.toggleFleetTranscript("a1");

		const reads = transcriptReads(transport);
		expect(reads).toHaveLength(1);
		expect(reads[0]!.agentId).toBe("a1");
		// The chat's own row id (`chat-N`) is not a conversation; a read that carried it is refused outright.
		expect(reads[0]!.conversationId).toBe("c1");
		expect(reads[0]!.conversationId).not.toBe(app.activeChatId);
		expect(reads[0]!.requestId).toBeTruthy();
	});

	// The bug class the spike found for controls, in the read half: agent ids do not cross conversations, and
	// the answer names none, so only the request id says whose row this was.
	it("lands a late answer on the chat that asked, not the one now on screen", () => {
		const { app, transport } = openTwo();
		// Ask while c1 is on screen, then leave it: the read is still in flight.
		app.openSession("/tmp/a.jsonl");
		expect(app.activeChatId).toBe(app.chats[0]!.id);
		app.toggleFleetTranscript("a1");
		const requestId = transcriptReads(transport).at(-1)!.requestId!;

		app.openSession("/tmp/b.jsonl");
		expect(app.activeChatId).toBe(app.chats[1]!.id); // control: the other conversation is on screen now

		answerTranscript(transport, requestId, { ok: true, agentId: "a1", entries: said("listed the files") });

		const asked = app.chats[0]!.fleetTranscripts?.a1;
		expect(asked?.loading).toBe(false);
		expect((asked?.entries ?? [])[0]?.blocks).toEqual([{ kind: "text", text: "listed the files" }]);
		// The chat on screen never asked and gains nothing: no read, no open row, nothing for the panel to paint.
		expect(app.chats[1]!.fleetTranscripts).toBeUndefined();
		expect(app.fleetTranscript("a1")).toBeUndefined();
	});

	// One row asked about is a file opened on the server; a row the operator opened, closed and opened again is
	// the same file. Asking twice is a second read of bytes that cannot have changed underneath the page.
	it("reads a row once, and shows what came back when the row is opened again", () => {
		const { app, transport } = openOne();
		app.toggleFleetTranscript("a1");
		const requestId = transcriptReads(transport).at(-1)!.requestId!;
		expect(app.fleetTranscript("a1")?.loading).toBe(true);
		// Open is visible before the answer arrives — the region has to say it is waiting.
		expect(transcriptReads(transport)).toHaveLength(1);

		answerTranscript(transport, requestId, { ok: true, agentId: "a1", entries: said("done") });
		expect(app.fleetTranscript("a1")?.loading).toBe(false);
		expect(app.fleetTranscript("a1")?.entries).toHaveLength(1);

		app.toggleFleetTranscript("a1"); // close
		expect(app.fleetTranscript("a1")).toBeUndefined();
		expect(transcriptReads(transport)).toHaveLength(1); // closing asked for nothing

		app.toggleFleetTranscript("a1"); // and open again
		expect(transcriptReads(transport)).toHaveLength(1); // zero re-reads
		expect(app.fleetTranscript("a1")?.entries).toHaveLength(1);
	});

	// A second row is its own read, and its own answer: one row's entries must not answer for another's.
	it("keeps each row's read its own", () => {
		const { app, transport } = openOne();
		app.toggleFleetTranscript("a1");
		app.toggleFleetTranscript("b2");
		expect(transcriptReads(transport).map((read) => read.agentId)).toEqual(["a1", "b2"]);

		answerTranscript(transport, transcriptReads(transport)[0]!.requestId!, { ok: true, agentId: "a1", entries: said("mine") });
		expect(app.fleetTranscript("a1")?.entries).toHaveLength(1);
		expect(app.fleetTranscript("b2")?.loading).toBe(true);
		expect(app.fleetTranscript("b2")?.failure).toBeUndefined();
	});

	// Each reason is a different fact about the child — gone, never kept, kept and unopenable — and the page
	// must not smooth them into one sentence. The wording is `fleet-view.ts`'s, tested there; what is pinned
	// here is that the reason survives the frame.
	it.each(["unknown-agent", "no-transcript", "unreadable"] as const)("keeps the %s reason distinct", (reason) => {
		const { app, transport } = openOne();
		app.toggleFleetTranscript("a1");
		answerTranscript(transport, transcriptReads(transport).at(-1)!.requestId!, { ok: false, agentId: "a1", reason });
		expect(app.fleetTranscript("a1")).toMatchObject({ loading: false, failure: reason, entries: [] });
	});

	// Nothing owes the page an answer (`§T46.5.4`: no ack, no replay-finished frame), so the wait is the page's
	// own, and it is bounded: the row stops saying "reading…" rather than saying it forever.
	it("stops waiting after its own bound and says nothing answered", () => {
		vi.useFakeTimers();
		const { app, transport } = openOne();
		app.toggleFleetTranscript("a1");

		vi.advanceTimersByTime(FLEET_READ_WAIT_MS - 1);
		expect(app.fleetTranscript("a1")?.loading).toBe(true); // the bound is a bound, not a hunch

		vi.advanceTimersByTime(1);
		expect(app.fleetTranscript("a1")).toMatchObject({ loading: false, failure: "no-answer" });
		// And it asks nothing further: no retry, no second request.
		expect(transcriptReads(transport)).toHaveLength(1);
	});

	// The wait is a bound, not a bomb: once the row has its answer, the timer that was set for it has nothing
	// left to retire, and firing must not touch what arrived. Otherwise a read that answered in 20 ms would be
	// rewritten to "nothing answered" ten seconds after the operator stopped looking at it.
	it("leaves an answered row alone when its wait expires", () => {
		vi.useFakeTimers();
		const { app, transport } = openOne();
		app.toggleFleetTranscript("a1");
		answerTranscript(transport, transcriptReads(transport).at(-1)!.requestId!, { ok: true, agentId: "a1", entries: said("four files") });

		vi.advanceTimersByTime(FLEET_READ_WAIT_MS * 2);
		expect(app.fleetTranscript("a1")).toMatchObject({ loading: false });
		expect(app.fleetTranscript("a1")?.failure).toBeUndefined(); // no "nothing answered" over a good answer
		expect(app.fleetTranscript("a1")!.entries).toHaveLength(1);
	});

	// The frame and the wait both write the same row; whichever lands first is the answer. A late frame that
	// overwrote "nothing answered" would put a transcript on screen under a sentence saying there is none.
	it("drops a frame that arrives after the wait expired", () => {
		vi.useFakeTimers();
		const { app, transport } = openOne();
		app.toggleFleetTranscript("a1");
		const requestId = transcriptReads(transport).at(-1)!.requestId!;

		vi.advanceTimersByTime(FLEET_READ_WAIT_MS);
		answerTranscript(transport, requestId, { ok: true, agentId: "a1", entries: said("too late") });

		expect(app.fleetTranscript("a1")).toMatchObject({ loading: false, failure: "no-answer", entries: [] });
		// The expired read is retired: closing and re-opening shows the same sentence and asks for nothing.
		app.toggleFleetTranscript("a1"); // close
		expect(transcriptReads(transport)).toHaveLength(1);
		app.toggleFleetTranscript("a1"); // and open again
		expect(transcriptReads(transport)).toHaveLength(1);
		expect(app.fleetTranscript("a1")?.failure).toBe("no-answer");
	});

	// A rebind rebuilds everything bound to the forgotten conversation (`#resetChat`), and an open transcript
	// is one of them: the agent ids described a conversation that no longer exists.
	it("drops the open transcript when the conversation is rebound", () => {
		const { app, transport } = openOne();
		const chat = app.chats[0]!;
		app.toggleFleetTranscript("a1");
		expect(chat.fleetTranscripts?.a1?.open).toBe(true); // control

		transport.emit({ type: "error", message: "unknown conversation c1", code: "unknownConversation", conversationId: "c1" });
		const reopened = sentOf(transport, "switchSession").at(-1)!;
		transport.emit({ type: "result", requestId: reopened.requestId!, conversationId: "c9", sessionPath: "/tmp/a.jsonl" });

		expect(chat.conversationId).toBe("c9"); // control: the rebind happened
		expect(chat.fleetTranscripts).toBeUndefined();
		expect(app.fleetTranscript("a1")).toBeUndefined();
	});

	it("does nothing when there is no conversation on screen", () => {
		const transport = new FakeTransport();
		const app = new FlypiAppState(transport);
		expect(app.chats).toHaveLength(0);
		expect(() => app.toggleFleetTranscript("a1")).not.toThrow();
		expect(transcriptReads(transport)).toHaveLength(0);
		expect(app.fleetTranscript("a1")).toBeUndefined();
	});
});

/**
 * The agent chat's view state (T53.1): one pointer to the agent whose chat replaces the conversation's chat in
 * the main column, and the transcript read that opens with it. The rendering half (`ui/AgentChat.svelte`) is
 * its own test's; this half is which state a click writes, how many reads that click issues, and when the
 * pointer dies with its conversation.
 */
describe("the viewed agent chat", () => {
	/** The page on one conversation, with a fleet of two openable rows pushed onto it. */
	function openOne(): { app: FlypiAppState; transport: FakeTransport } {
		const transport = new FakeTransport();
		const app = new FlypiAppState(transport);
		app.watch();
		transport.emit({ type: "connected" });
		transport.emit({ type: "result", requestId: "r1", conversationId: "c1", sessionPath: "/tmp/a.jsonl" });
		transport.emit({ type: "subagents", conversationId: "c1", availability: "available", agents: { a1: agent(), b2: agent({ id: "b2" }) } });
		return { app, transport };
	}

	it("openAgentChat names the agent and asks for its transcript exactly once", () => {
		const { app, transport } = openOne();
		app.openAgentChat("a1");
		expect(app.viewingAgent).toBe("a1");
		const reads = transcriptReads(transport);
		expect(reads).toHaveLength(1);
		expect(reads[0]!.agentId).toBe("a1");
		expect(reads[0]!.conversationId).toBe("c1");
		expect(app.fleetTranscript("a1")).toMatchObject({ open: true, loading: true });
	});

	// The old activity panel gated its transcript button on `openable(row)` (T46.6.2 decision 5), and the gate
	// lives in the state too: a nested or workflow-owned child keeps no session of its own, so its read could
	// only come back refused. A non-openable or unknown id sets no pointer and puts nothing on the wire — the
	// click the panel never offered must not become one here.
	it("does nothing for a non-openable or unknown row", () => {
		const { app, transport } = openOne();
		transport.emit({ type: "subagents", conversationId: "c1", availability: "available", agents: { a1: agent(), kid: agent({ id: "kid", parentAgentId: "a1", depth: 2 }) } });

		app.openAgentChat("kid"); // a nested child: owned by its parent, so not openable
		expect(app.viewingAgent).toBeNull();
		app.openAgentChat("nobody"); // and an id the snapshot never held
		expect(app.viewingAgent).toBeNull();

		expect(transcriptReads(transport)).toHaveLength(0);
		expect(sentOf(transport, "subagentStop")).toHaveLength(0);
	});

	// Decision 3: one click, one wire request — the same pair a panel click performs, so a row already read
	// (open, closed, or viewed before) re-opens from its existing read and asks for nothing.
	it("does not ask again for a row whose read is already there", () => {
		const { app, transport } = openOne();
		app.openAgentChat("a1");
		answerTranscript(transport, transcriptReads(transport)[0]!.requestId!, { ok: true, agentId: "a1", entries: said("done") });
		app.closeAgentChat();
		app.openAgentChat("a1");
		expect(app.viewingAgent).toBe("a1");
		expect(transcriptReads(transport)).toHaveLength(1);
		expect(app.fleetTranscript("a1")?.entries).toHaveLength(1);
	});

	it("closeAgentChat clears the pointer and nothing else", () => {
		const { app, transport } = openOne();
		app.openAgentChat("a1");
		app.closeAgentChat();
		expect(app.viewingAgent).toBeNull();
		// The read the open issued is still held on the chat, so a re-open asks nothing (the case above).
		expect(transcriptReads(transport)).toHaveLength(1);
	});

	// The T52.4 failure mode again: the pointer names an agent of the conversation that was just forgotten,
	// so it is cleared wherever the per-chat fleet state resets (`#resetChat`).
	it("clears the viewed agent when the chat is rebound to a new conversation", () => {
		const { app, transport } = openOne();
		app.openAgentChat("a1");
		expect(app.viewingAgent).toBe("a1"); // control

		transport.emit({ type: "error", message: "unknown conversation c1", code: "unknownConversation", conversationId: "c1" });
		const reopened = sentOf(transport, "switchSession").at(-1)!;
		transport.emit({ type: "result", requestId: reopened.requestId!, conversationId: "c9", sessionPath: "/tmp/a.jsonl" });

		expect(app.chats[0]!.conversationId).toBe("c9"); // control: the rebind happened
		expect(app.viewingAgent).toBeNull();
	});

	it("does nothing when there is no conversation on screen", () => {
		const transport = new FakeTransport();
		const app = new FlypiAppState(transport);
		expect(app.chats).toHaveLength(0);
		app.openAgentChat("a1");
		expect(app.viewingAgent).toBeNull();
		expect(transcriptReads(transport)).toHaveLength(0);
	});
});

/**
 * What the state behind a control does (T46.6.3), with no page in the way.
 *
 * The panel half (`ui/fleet-panel.test.ts`) is about what the operator reads. This half is about which `Chat`
 * the answer is written to and what a control is allowed to touch on the way there:
 *
 * - **the address** is the chat's own conversation, because agent ids do not cross conversations (§Spike) and
 *   the answer names none, so the request id is the only thing tying a reply to the row that pressed it;
 * - **the wait is the page's own**, above the server's 20 s, and an answer that arrives after it is dropped —
 *   the row has already said the outcome is unknown;
 * - **a control never writes a row's status.** The rows come from fleet frames, and a page that repainted a
 *   row as stopped at the click would be asserting something no one had confirmed for the 628 ms to 5 s a real
 *   stop takes.
 */
describe("a control belongs to the row that pressed it", () => {
	afterEach(() => vi.useRealTimers());

	/** The page on one conversation, with a fleet of two openable rows pushed onto it. */
	function openOne(): { app: FlypiAppState; transport: FakeTransport } {
		const transport = new FakeTransport();
		const app = new FlypiAppState(transport);
		app.watch();
		transport.emit({ type: "connected" });
		transport.emit({ type: "result", requestId: "r1", conversationId: "c1", sessionPath: "/tmp/a.jsonl" });
		transport.emit({ type: "subagents", conversationId: "c1", availability: "available", agents: { a1: agent(), b2: agent({ id: "b2" }) } });
		return { app, transport };
	}

	const answer = (transport: FakeTransport, requestId: string, control: SubagentControl): void => {
		transport.emit({ type: "result", requestId, subagentControl: control });
	};

	it("asks the chat's own conversation, by conversation id and agent id", () => {
		const { app, transport } = openOne();
		app.stopFleetAgent("b2");
		app.steerFleetAgent("a1", "the failure is in the fixture");

		const stops = sentOf(transport, "subagentStop");
		const steers = sentOf(transport, "subagentSteer");
		expect(stops).toHaveLength(1);
		expect(steers).toHaveLength(1);
		expect(stops[0]!.agentId).toBe("b2");
		expect(steers[0]!.agentId).toBe("a1");
		expect(steers[0]!.message).toBe("the failure is in the fixture");
		for (const command of [...stops, ...steers]) {
			// The chat's row id (`chat-N`) is not a conversation; a control that carried it would be answered
			// by no conversation at all, and read as an agent that vanished.
			expect(command.conversationId).toBe("c1");
			expect(command.conversationId).not.toBe(app.activeChatId);
			expect(command.requestId).toBeTruthy();
		}
		expect(stops[0]!.requestId).not.toBe(steers[0]!.requestId);
	});

	// A stop and a steer on one row, answered out of order: each answer belongs to the control that asked, or
	// a steer's success would paint itself over a stop's outcome.
	it("answers each control of one row from the request that asked", () => {
		const { app, transport } = openOne();
		app.stopFleetAgent("a1");
		const stopId = sentOf(transport, "subagentStop").at(-1)!.requestId!;
		app.steerFleetAgent("a1", "second");
		const steerId = sentOf(transport, "subagentSteer").at(-1)!.requestId!;
		expect(app.fleetControl("a1")).toEqual({ phase: "pending", verb: "steer" });

		answer(transport, stopId, { ok: true, agentId: "a1", settled: true });
		expect(app.fleetControl("a1")).toEqual({ phase: "done", verb: "stop", outcome: { ok: true, agentId: "a1", settled: true } });

		answer(transport, steerId, { ok: false, agentId: "a1", code: "not-running", message: "Agent is not running" });
		expect(app.fleetControl("a1")).toEqual({
			phase: "done",
			verb: "steer",
			outcome: { ok: false, agentId: "a1", code: "not-running", message: "Agent is not running" },
		});
	});

	it("lands a late answer on the chat that asked, not the one now on screen", () => {
		const { app, transport } = openTwo();
		app.openSession("/tmp/a.jsonl");
		expect(app.activeChatId).toBe(app.chats[0]!.id);
		app.stopFleetAgent("a1");
		const requestId = sentOf(transport, "subagentStop").at(-1)!.requestId!;

		app.openSession("/tmp/b.jsonl");
		expect(app.activeChatId).toBe(app.chats[1]!.id); // control: the other conversation is on screen now

		answer(transport, requestId, { ok: true, agentId: "a1", settled: true });
		expect(app.chats[0]!.fleetControls?.a1?.phase).toBe("done");
		// The chat on screen never pressed anything, so it has no outcome to show.
		expect(app.chats[1]!.fleetControls).toBeUndefined();
		expect(app.fleetControl("a1")).toBeUndefined();
	});

	// No optimistic status, at the layer that could invent one: a control writes its own state and the row's
	// own fields, which the page reads as `data-status`, stay whatever the last frame said.
	it("does not touch the row it stopped, before or after the answer", () => {
		const { app, transport } = openOne();
		const chat = app.chats[0]!;
		expect(chat.fleet?.agents.a1?.status).toBe("running");

		app.stopFleetAgent("a1");
		expect(chat.fleet?.agents.a1?.status).toBe("running"); // control: pending, and still `running`
		answer(transport, sentOf(transport, "subagentStop").at(-1)!.requestId!, { ok: true, agentId: "a1", settled: true });
		expect(chat.fleet?.agents.a1?.status).toBe("running"); // and after a confirmed stop, still so

		// A frame is what moves a row, and only a frame.
		transport.emit({ type: "subagents", conversationId: "c1", availability: "available", agents: { a1: agent({ status: "stopped" }) } });
		expect(chat.fleet?.agents.a1?.status).toBe("stopped");
	});

	// A control that was answered has no wait left to fire: the timer runs out against a retired request and
	// leaves the row alone, rather than rewriting a confirmed stop into "unknown" half a minute later.
	it("retires its wait when the answer arrives", () => {
		vi.useFakeTimers();
		const { app, transport } = openOne();
		app.stopFleetAgent("a1");
		answer(transport, sentOf(transport, "subagentStop").at(-1)!.requestId!, { ok: true, agentId: "a1", settled: true });

		vi.advanceTimersByTime(FLEET_CONTROL_WAIT_MS * 2);
		expect(app.fleetControl("a1")).toEqual({ phase: "done", verb: "stop", outcome: { ok: true, agentId: "a1", settled: true } });
	});

	// The page's own bound, for a socket that answers nothing. Without it the row says "stopping…" until the
	// page is closed, which is the dead-spinner state the fleet section was built to avoid.
	it("gives up in bounded time, and does not take an answer that arrives afterwards", () => {
		vi.useFakeTimers();
		const { app, transport } = openOne();
		app.stopFleetAgent("a1");
		const requestId = sentOf(transport, "subagentStop").at(-1)!.requestId!;
		expect(app.fleetControl("a1")).toEqual({ phase: "pending", verb: "stop" });

		vi.advanceTimersByTime(FLEET_CONTROL_WAIT_MS);
		expect(app.fleetControl("a1")).toEqual({
			phase: "done",
			verb: "stop",
			outcome: { ok: false, agentId: "a1", code: "no-answer", message: "" },
		});

		// A server that answers late has a real answer, and it is still not worth contradicting the row that
		// has already told the operator the outcome is unknown.
		answer(transport, requestId, { ok: true, agentId: "a1", settled: true });
		expect(app.fleetControl("a1")?.phase).toBe("done");
		expect(app.fleetControl("a1")).toEqual({
			phase: "done",
			verb: "stop",
			outcome: { ok: false, agentId: "a1", code: "no-answer", message: "" },
		});
		// One request, no retry, and the wait retired rather than left to fire again.
		vi.advanceTimersByTime(FLEET_CONTROL_WAIT_MS);
		expect(sentOf(transport, "subagentStop")).toHaveLength(1);
	});

	// A frame answering a control the page never made, or one whose wait already ran out, writes nothing: no
	// lane, no row, no crash.
	it("drops a control answer that belongs to no row on this page", () => {
		const { app, transport } = openOne();
		expect(() => answer(transport, "never-asked", { ok: true, agentId: "a1", settled: true })).not.toThrow();
		expect(app.chats[0]!.fleetControls).toBeUndefined();
	});

	it("drops the pressed control when the conversation is rebound", () => {
		const { app, transport } = openOne();
		const chat = app.chats[0]!;
		app.stopFleetAgent("a1");
		expect(chat.fleetControls?.a1?.phase).toBe("pending"); // control

		transport.emit({ type: "error", message: "unknown conversation c1", code: "unknownConversation", conversationId: "c1" });
		const reopened = sentOf(transport, "switchSession").at(-1)!;
		transport.emit({ type: "result", requestId: reopened.requestId!, conversationId: "c9", sessionPath: "/tmp/a.jsonl" });

		expect(chat.conversationId).toBe("c9"); // control: the rebind happened
		expect(chat.fleetControls).toBeUndefined();
		expect(app.fleetControl("a1")).toBeUndefined();
	});

	it("does nothing when there is no conversation on screen", () => {
		const transport = new FakeTransport();
		const app = new FlypiAppState(transport);
		expect(app.chats).toHaveLength(0);
		expect(() => app.stopFleetAgent("a1")).not.toThrow();
		expect(() => app.steerFleetAgent("a1", "anything")).not.toThrow();
		expect(sentOf(transport, "subagentStop")).toHaveLength(0);
		expect(sentOf(transport, "subagentSteer")).toHaveLength(0);
		expect(app.fleetControl("a1")).toBeUndefined();
	});
});
