/**
 * The subagent's chat in the main column (T53.2).
 *
 * The same surface the activity panel's fleet drilldown was, moved: the header names the agent and offers a
 * way back, the transcript is the conversation's own message layout (`ui/MessageBody.svelte`), and the
 * steer/stop controls carry the gating `ui/lib/fleet-view.ts` decides. What only a mounted page can say lives
 * here; every string and rule is covered where it lives (`ui/lib/fleet-view.ts`, `ui/lib/app-state.svelte.ts`).
 *
 * The page is driven the way the server drives it: real wire frames through a fake transport
 * (`ui/lib/fleet-state.test.ts`'s pattern — the fake is copied, like every other UI test, because that file is
 * the shared harness and stays untouched), `app.openAgentChat` for the click, and the view mounted over the
 * same state. The wire assertions the panel's fleet tests proved (decision 7) land here, retargeted: the
 * transcript read, the stop and the steer, each with the conversation and agent id the host needs to route it.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import AgentChat from "./AgentChat.svelte";
import { FlypiAppState } from "./lib/app-state.svelte.ts";
import type { ClientCommand, FleetRow, ServerFrame, SubagentControl, SubagentTranscript, SubagentsSnapshot } from "../src/server/protocol.ts";
import type { RenderedMessage } from "../src/shared/transcript.ts";
import type { Transport } from "./lib/client.ts";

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

const row = (over: Partial<FleetRow> = {}): FleetRow => ({
	id: "p",
	type: "general-purpose",
	description: "plans the work",
	status: "running",
	depth: 1,
	...over,
});

/** The tree: one top-level agent the host can reach, and one it owns (a nested child). */
const tree = {
	p: row(),
	c: row({ id: "c", parentAgentId: "p", depth: 2, type: "researcher", description: "reads the repo" }),
};

const NO_CONTROL = "a nested or workflow agent cannot be steered or stopped by the host";
const NO_TRANSCRIPT = "a nested or workflow agent keeps no transcript of its own";
const OMITS = "thinking and tool calls are not shown here";

const said = (text: string): RenderedMessage[] => [{ role: "assistant", blocks: [{ kind: "text", text }] }];

/** The host path T46.4 left on a row, planted here as a field the wire no longer declares (moved from the panel's fleet tests). */
const HOST_PATH = "/home/pi/.pi/agent/sessions/p.jsonl";

/** Commands of one type, with that command's own fields readable. */
const sent = <T extends ClientCommand["type"]>(transport: FakeTransport, type: T): Extract<ClientCommand, { type: T }>[] =>
	transport.sent.filter((command): command is Extract<ClientCommand, { type: T }> => command.type === type);

const transcriptReads = (transport: FakeTransport) => sent(transport, "subagentTranscript");

async function answer(transport: FakeTransport, requestId: string, transcript: SubagentTranscript): Promise<void> {
	transport.emit({ type: "result", requestId, subagentTranscript: transcript });
	await tick();
}

async function answerControl(transport: FakeTransport, requestId: string, control: SubagentControl): Promise<void> {
	transport.emit({ type: "result", requestId, subagentControl: control });
	await tick();
}

/**
 * One conversation on screen with `tree` pushed onto it, its agent `id` opened the way the sidebar row
 * opens it (`app.openAgentChat`), and the view mounted over that state.
 */
async function mountView(
	agents: Record<string, FleetRow> = tree,
	id = "p",
): Promise<{ app: FlypiAppState; transport: FakeTransport; rerender: (props: { agentId: string }) => Promise<void>; container: HTMLElement }> {
	const transport = new FakeTransport();
	const app = new FlypiAppState(transport);
	app.watch();
	transport.emit({ type: "connected" });
	transport.emit({ type: "result", requestId: "r1", conversationId: "c1", sessionPath: "/tmp/fleet.jsonl" });
	await tick();
	transport.emit({ type: "subagents", conversationId: "c1", availability: "available" satisfies SubagentsSnapshot["availability"], agents });
	await tick();
	app.openAgentChat(id);
	await tick();
	const view = render(AgentChat as Parameters<typeof render>[0], { props: { app, agentId: id } });
	await tick();
	return { app, transport, rerender: view.rerender, container: view.container };
}

const name = () => document.querySelector("[data-role='agent-name']")?.textContent ?? "";
const meta = () => document.querySelector("[data-role='agent-meta']")?.textContent ?? "";
const back = () => document.querySelector<HTMLButtonElement>("[data-role='agent-back']")!;
const region = () => document.querySelector("[data-role='fleet-transcript']");
const line = () => document.querySelector("[data-role='transcript-line']")?.textContent ?? "";
const controls = () => document.querySelector("[data-role='fleet-controls']");
const stopButton = () => document.querySelector<HTMLButtonElement>("[data-role='fleet-stop']")!;
const sendButton = () => document.querySelector<HTMLButtonElement>("[data-role='fleet-send']")!;
const steerInput = () => document.querySelector<HTMLInputElement>("[data-role='fleet-steer-input']")!;
const outcome = () => document.querySelector("[data-role='fleet-outcome']")?.textContent ?? "";

/** Type into the steer box, the way a person does. */
async function type(value: string): Promise<void> {
	fireEvent.input(steerInput(), { target: { value } });
	await tick();
}

afterEach(() => {
	cleanup();
});

describe("the agent chat's header", () => {
	// The layout's single-root contract: `.main` is `display: contents` (ui/app.css), so every root node of
	// this view auto-places as its own grid item of `.layout` — the live-page bug that put the transcript in
	// the gutter column. Chat.svelte holds one `<section class="chat">`; this view must hold exactly one root
	// with that class, or the page breaks in a way jsdom's layout-blind queries cannot see.
	it("renders exactly one root element, carrying the chat's own placement", async () => {
		const { container } = await mountView();
		expect(container.children).toHaveLength(1);
		expect(container.firstElementChild!.classList.contains("chat")).toBe(true);
	});

	it("names the agent, shows its status line, and goes back on click", async () => {
		const { app } = await mountView();
		expect(name()).toBe("general-purpose · plans the work");
		expect(meta()).toBe("running");
		expect(back().textContent).toBe("back to the conversation");
		expect(app.viewingAgent).toBe("p");

		fireEvent.click(back());
		await tick();
		expect(app.viewingAgent).toBeNull();
	});

	// The agent can vanish from the snapshot while its chat is open — a fleet frame replaces the record. The
	// view keeps its way out and drops the name rather than inventing one; the transcript read stands on its own.
	it("keeps the way back and drops the name when the agent leaves the snapshot", async () => {
		const { app, transport } = await mountView();
		transport.emit({ type: "subagents", conversationId: "c1", availability: "available", agents: {} });
		await tick();
		expect(name()).toBe("");
		expect(meta()).toBe("");
		expect(region()).toBeTruthy(); // the read it asked for is still its to show
		fireEvent.click(back());
		await tick();
		expect(app.viewingAgent).toBeNull();
	});

	// The other half of degrading gracefully: a view over an id the snapshot never held shows no name and no
	// transcript block, and still offers the way back.
	it("renders nothing but the way back for an id the snapshot never held", async () => {
		const transport = new FakeTransport();
		const app = new FlypiAppState(transport);
		app.watch();
		transport.emit({ type: "connected" });
		transport.emit({ type: "result", requestId: "r1", conversationId: "c1", sessionPath: "/tmp/fleet.jsonl" });
		await tick();
		render(AgentChat as Parameters<typeof render>[0], { props: { app, agentId: "ghost" } });
		await tick();
		expect(name()).toBe("");
		expect(region()).toBeNull();
		expect(controls()).toBeNull();
		fireEvent.click(back());
		await tick();
		expect(app.viewingAgent).toBeNull();
	});
});

describe("the agent's transcript", () => {
	it("says it is reading while the read is on its way", async () => {
		await mountView();
		expect(line()).toContain("reading this agent's transcript");
		expect(document.querySelector("[data-role='transcript-entries']")).toBeNull();
	});

	// Three reasons, three sentences: an operator told the wrong one looks in the wrong place.
	it.each([
		["unknown-agent", "that agent is gone from this conversation", "cannot be read"],
		["no-transcript", "kept no transcript of its own", "cannot be read"],
		["unreadable", "kept but cannot be read", "no transcript of its own"],
	] as const)("says %s in its own words", async (reason, own, notAnother) => {
		const { transport } = await mountView();
		await answer(transport, transcriptReads(transport).at(-1)!.requestId!, { ok: false, agentId: "p", reason });
		expect(line()).toContain(own);
		expect(line()).not.toContain(notAnother);
		expect(document.querySelector("[data-role='transcript-entries']")).toBeNull();
	});

	// A transcript that exists and says nothing is not a read that failed; an empty block would read as one.
	it("says an empty transcript is empty", async () => {
		const { transport } = await mountView();
		await answer(transport, transcriptReads(transport).at(-1)!.requestId!, { ok: true, agentId: "p", entries: [] });
		expect(line()).toContain("this transcript holds nothing");
	});

	it("lays the entries out with the conversation's message markup, and says what it omits", async () => {
		const { transport } = await mountView();
		await answer(transport, transcriptReads(transport).at(-1)!.requestId!, {
			ok: true,
			agentId: "p",
			entries: [
				{ role: "user", blocks: [{ kind: "text", text: "read the repo" }] },
				{
					role: "assistant",
					blocks: [{ kind: "text", text: "**four** files" }],
					usage: { input: 1200, output: 34, cacheRead: 0, cacheWrite: 0, totalTokens: 1234, cost: 0.0234 },
				},
			],
		});
		const open = region()!;
		expect([...open.querySelectorAll(".msg")].map((node) => node.getAttribute("data-role"))).toEqual(["user", "assistant"]);
		expect(open.querySelector(".markdown strong")?.textContent).toBe("four");
		expect(open.querySelector('[data-role="usage"]')?.textContent).toBe("1.2k in / 34 out · $0.0234");
		expect(open.textContent).toContain(OMITS);
	});

	// Decision 7, retargeted: the read the sidebar click started goes to that row's own conversation, exactly
	// once — and coming back and reopening asks for nothing, because the read is kept.
	it("reads the agent once, on its own conversation, and re-opening asks for nothing", async () => {
		const { app, transport } = await mountView();
		const reads = transcriptReads(transport);
		expect(reads).toHaveLength(1);
		expect(reads[0]!.conversationId).toBe("c1");
		expect(reads[0]!.agentId).toBe("p");
		await answer(transport, reads[0]!.requestId!, { ok: true, agentId: "p", entries: said("four files, no tests") });

		app.closeAgentChat();
		await tick();
		app.openAgentChat("p");
		await tick();
		expect(transcriptReads(transport)).toHaveLength(1);
		expect(region()!.textContent).toContain("four files, no tests");
	});

	// L4/L10, moved from the panel's fleet tests (decision 7): reading a transcript must not be a way to learn
	// where the store keeps it. The row is handed the host path the way a leak would, and the entries come
	// back; neither puts a path on screen.
	it("puts no host session path on screen with a transcript open", async () => {
		const { transport } = await mountView({ p: { ...row(), sessionFile: HOST_PATH } as unknown as FleetRow });
		await answer(transport, transcriptReads(transport).at(-1)!.requestId!, { ok: true, agentId: "p", entries: said("wrote /tmp/out.txt") });
		expect(region()!.textContent).toContain("/tmp/out.txt"); // control: the entries are on screen
		expect(document.body.innerHTML).not.toContain(HOST_PATH);
		expect(document.body.textContent).not.toContain("/home/");
		expect(document.body.textContent).not.toContain(".jsonl");
		expect(document.body.innerHTML).not.toContain("sessionFile");
	});

	// The rows the host cannot reach persist nothing (`$SA/src/index.ts:521`), so the view says so in the
	// row's own words instead of showing an empty transcript.
	it("says an owned row keeps no transcript, and cannot be controlled", async () => {
		await mountView(tree, "c");
		expect(document.querySelector("[data-role='fleet-notranscript']")?.textContent).toBe(NO_TRANSCRIPT);
		expect(document.querySelector(".fleet-nocontrol")?.textContent).toBe(NO_CONTROL);
		expect(controls()).toBeNull();
	});

	// The draft belongs to the agent it was typed for: a switch must not carry one agent's message to
	// another's wire.
	it("empties the steer box when the viewed agent changes", async () => {
		const { rerender } = await mountView({ p: row(), q: row({ id: "q", description: "watches the deploy" }) });
		await type(" stop touching main ");
		expect(sendButton().disabled).toBe(false); // p's box is armed

		await rerender({ agentId: "q" });
		await tick();

		expect(steerInput().value).toBe("");
		expect(sendButton().disabled).toBe(true);
	});
});

describe("the agent's controls", () => {
	it("stops the agent on its own conversation, holds every control while it works, then says what came back", async () => {
		const { transport } = await mountView();
		fireEvent.click(stopButton());
		await tick();

		const stops = sent(transport, "subagentStop");
		expect(stops).toHaveLength(1);
		expect(stops[0]!.agentId).toBe("p");
		expect(stops[0]!.conversationId).toBe("c1");
		expect(stops[0]!.requestId).toBeTruthy();

		expect(outcome()).toContain("stopping this agent");
		expect(stopButton().disabled).toBe(true);
		expect(steerInput().disabled).toBe(true);
		expect(sendButton().disabled).toBe(true);

		await answerControl(transport, stops[0]!.requestId!, { ok: true, agentId: "p", settled: true });
		expect(outcome()).toContain("stopped — only this agent");
		expect(stopButton().disabled).toBe(false);
	});

	it("says what a stop does, on the button, in the wrong-proof order", async () => {
		await mountView();
		expect(stopButton().textContent).toContain("stop");
		expect(stopButton().textContent).toMatch(/stop.*stops this agent only/s);
	});

	it("steers with the message as it was typed, and refuses to send nothing", async () => {
		const { transport } = await mountView();
		// The box's own copy is the panel's, unchanged.
		expect(steerInput().getAttribute("maxlength")).toBe("8000");
		expect(steerInput().getAttribute("placeholder")).toBe("steer this agent");
		expect(steerInput().getAttribute("aria-label")).toBe("Steer general-purpose · plans the work");

		expect(sendButton().disabled).toBe(true); // empty box, no request to make
		await type("  ");
		expect(sendButton().disabled).toBe(true); // whitespace is not a message either

		await type(" the CI failure is on the fixture ");
		expect(sendButton().disabled).toBe(false);
		fireEvent.click(sendButton());
		await tick();

		const steers = sent(transport, "subagentSteer");
		expect(steers).toHaveLength(1);
		expect(steers[0]!.message).toBe(" the CI failure is on the fixture "); // verbatim; the host says what is empty
		expect(steers[0]!.agentId).toBe("p");
		expect(steers[0]!.conversationId).toBe("c1");
		expect(outcome()).toContain("sending to this agent");
		// The stop is held too: one press cannot become two, and a steer cannot race a stop.
		expect(stopButton().disabled).toBe(true);
		// And the box: `busy` still holds Send while the control is pending — the draft is kept, not sent twice.
		expect(steerInput().value).toBe(" the CI failure is on the fixture ");
		expect(sendButton().disabled).toBe(true);

		// A steer's success carries no `settled` upstream, so it arrives `settled: false` — delivered, not unwinding.
		await answerControl(transport, steers[0]!.requestId!, { ok: true, agentId: "p", settled: false });
		expect(outcome()).toContain("sent — this agent has your message");
		expect(outcome()).not.toContain("unwinding");
	});

	// `settled: false` is a success with a caveat, not a failure: the stop was requested and the agent has not
	// finished unwinding. Saying "stopped" here would be the same lie in the other direction. Moved from the
	// panel's fleet tests (decision 7).
	it("says a stop that has not settled is still unwinding", async () => {
		const { transport } = await mountView();
		fireEvent.click(stopButton());
		await tick();
		await answerControl(transport, sent(transport, "subagentStop").at(-1)!.requestId!, { ok: true, agentId: "p", settled: false });
		expect(outcome()).toContain("still unwinding");
		expect(outcome()).not.toContain("stopped —");
	});
});