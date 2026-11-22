/**
 * Which chat a fleet snapshot lands on (T46.5.1).
 *
 * No component here, because the question is not what the page renders: it is which `Chat` the frame is
 * written to. The snapshot carries no conversation id (`src/server/protocol.ts:585`), so the request id is
 * the only thing that can route a late reply to the chat that asked instead of the one on screen — and the
 * push frame carries a conversation id, which must find a chat or be dropped.
 *
 * The transport fake is copied from `ui/app.test.ts:22-37` rather than imported: that file is the harness
 * every other UI test shares, and it stays untouched.
 */
import { describe, expect, it } from "vitest";
import { FlypiAppState } from "./app-state.svelte.ts";
import type { ClientCommand, FleetRow, ServerFrame } from "../../src/server/protocol.ts";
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
