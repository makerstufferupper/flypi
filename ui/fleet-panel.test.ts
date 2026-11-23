/**
 * The subagent fleet on the activity panel (T46.5.3).
 *
 * What is asserted here is the panel's half of the design, which is a rendering half and nothing else: the
 * order, the nesting, the workflow group and every string on a row come from `ui/lib/fleet-view.ts` and are
 * covered there. What follows is only answerable by mounting the page, so it lives here.
 *
 * - The section is driven by `app.fleet` — the **active chat's** snapshot — and by nothing else, so a frame
 *   has to arrive over the transport the way the server sends it.
 * - `unknown` availability renders nothing at all. The fleet may still answer within the 5 s discovery window
 *   (`src/server/protocol.ts:564-576`), and a "checking…" line that never resolves is the dead-spinner risk
 *   the plan refuses (decision 8).
 * - The row carries no affordance: no button, no `role=button`, no `tabindex`, no click handler. T46.6 owns
 *   controls, and a DOM provably free of them is what stops .6 inheriting a half-built one (decision 6).
 * - A row's absolute host path never reaches the page. T46.6.1b moved `sessionFile` from the frame to the fleet
 *   store, so the field cannot arrive at all; the panel is still handed one the way a leak would hand it, and
 *   renders neither it nor the path (decision 7, defence in depth). The closed sheet's peek line stays what it
 *   was (risk R4: it is 51 px of measured layout).
 * - A row keeps its own DOM across a frame that adds a row: a group's open state lives on its `<details>`
 *   element, so an unkeyed list closes it under the operator (review 1).
 * - The ` · ` between a row's title and its meta is markup, not generated content, so the row still reads as
 *   two things without styles and to a screen reader (review 4).
 * - A cyclic `children` graph terminates. `fleet-view.test.ts` says what the grouping makes of it; only the
 *   page can say the render walk is never handed it (review 5).
 *
 * The transport fake is copied from `ui/app.test.ts:22-37` rather than imported, like every other UI test:
 * that file is the shared harness and stays untouched.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import App from "./App.svelte";
import { FLEET_CONTROL_WAIT_MS, FLEET_READ_WAIT_MS } from "./lib/app-state.svelte.ts";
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

/** The host path T46.4 left on a top-level row, planted here as a field the wire no longer declares. */
const HOST_PATH = "/home/pi/.pi/agent/sessions/p.jsonl";

/**
 * A row carrying an absolute host path, as a **leak** rather than as a declared field: T46.6.1b moved
 * `sessionFile` to the fleet store and off `FleetRowSchema`, so a frame that still carried one is refused at the
 * protocol (`tests/server/protocol.test.ts`). What the panel's own refusal now pins is the layer behind that —
 * handed a row with the field anyway, it renders neither the field nor the path.
 */
const leaked = (r: FleetRow): FleetRow => ({ ...r, sessionFile: HOST_PATH }) as unknown as FleetRow;

const row = (over: Partial<FleetRow> = {}): FleetRow => ({
	id: "a1",
	type: "general-purpose",
	description: "",
	status: "running",
	depth: 1,
	...over,
});

const NO_CONTROL = "a nested or workflow agent cannot be steered or stopped by the host";
/** The sentence an owned row says instead of a button (plan decision 5). */
const NO_TRANSCRIPT = "a nested or workflow agent keeps no transcript of its own";

async function bind(transport: FakeTransport): Promise<void> {
	transport.emit({ type: "connected" });
	await tick();
	transport.emit({ type: "result", requestId: "r1", conversationId: "c1", sessionPath: "/tmp/fleet.jsonl" });
	await tick();
}

/** The frame the sender coalesces out of `subagents:*` events, for the conversation on screen. */
async function push(
	transport: FakeTransport,
	snapshot: { availability: SubagentsSnapshot["availability"]; agents: Record<string, FleetRow> },
): Promise<void> {
	transport.emit({ type: "subagents", conversationId: "c1", ...snapshot });
	await tick();
}

/** Mount the page with the phone's sheet state remembered open (ui/mobile.test.ts). */
async function mountSheet(): Promise<FakeTransport> {
	localStorage.setItem("flypi.sheetOpen", "1");
	const transport = new FakeTransport();
	render(App as Parameters<typeof render>[0], { props: { transport } });
	await bind(transport);
	return transport;
}

/** One conversation on screen with a fleet pushed onto it. */
async function mountFleet(
	snapshot: { availability: SubagentsSnapshot["availability"]; agents: Record<string, FleetRow> },
): Promise<FakeTransport> {
	const transport = new FakeTransport();
	render(App as Parameters<typeof render>[0], { props: { transport } });
	await bind(transport);
	await push(transport, snapshot);
	return transport;
}

const available = (agents: Record<string, FleetRow>) => ({ availability: "available" as const, agents });

/**
 * The tree the panel is asked to draw: a top-level agent, its child with a clamped thinking
 * level, that child's own child interrupted mid-run, and a two-member workflow fan-out that
 * arrived in the same frame. Key order is deliberately not start order. No row carries a `handle`, because
 * none of the 12 rows T46.5 live captured did — ownership is `parentAgentId`/`workflowId`, not `handle`.
 */
const tree = {
	m2: row({ id: "m2", workflowId: "wf", type: "general-purpose", status: "running", startedAt: 5000 }),
	g: row({ id: "g", parentAgentId: "c", depth: 3, type: "coder", status: "interrupted", startedAt: 3000 }),
	c: row({
		id: "c",
		parentAgentId: "p",
		depth: 2,
		type: "researcher",
		description: "reads the repo",
		status: "completed",
		durationMs: 2500,
		model: "lmstudio/qwen",
		thinking: "off",
		requestedThinking: "low",
		startedAt: 2000,
	}),
	m1: row({ id: "m1", workflowId: "wf", type: "general-purpose", status: "completed", startedAt: 4000 }),
	p: leaked(row({ id: "p", type: "general-purpose", description: "plans the work", status: "running", startedAt: 1000 })),
};

const section = () => document.querySelector<HTMLElement>("[data-role='fleet-block']");
const li = (id: string) => document.querySelector(`[data-role='fleet'] [data-agent='${id}']`);
/**
 * The row's own line, with the nested list left out: `textContent` of an `<li>` would answer for its
 * children too, and a parent must not look like it says what its child says.
 */
function parts(id: string): { title: string; meta: string; noControl: string; noTranscript: string } {
	const own = (cls: string) =>
		[...(li(id)?.children ?? [])].find((node) => node.classList.contains(cls))?.textContent ?? "";
	return {
		title: own("fleet-title"),
		meta: own("fleet-meta"),
		noControl: own("fleet-nocontrol"),
		noTranscript: own("fleet-notranscript"),
	};
}
const attr = (id: string, name: string) => li(id)?.getAttribute(name);
/** The row's own transcript button — a direct child, so a child row's button cannot answer for the parent's. */
const openButton = (id: string) =>
	[...(li(id)?.children ?? [])].find((node) => (node as HTMLElement).dataset.role === "fleet-open") as HTMLButtonElement | undefined;
/** The transcript region opened under a row. */
const region = (id: string) => document.querySelector(`[data-role='fleet-transcript'][data-agent='${id}']`);
/** Drilldown reads the page has put on the wire, in order. */
const transcriptReads = (transport: FakeTransport) =>
	transport.sent.filter(
		(command): command is Extract<ClientCommand, { type: "subagentTranscript" }> => command.type === "subagentTranscript",
	);
/** Answer a row's read the way the resource dispatcher does: the request id, and no conversation. */
async function answer(transport: FakeTransport, requestId: string, transcript: SubagentTranscript): Promise<void> {
	transport.emit({ type: "result", requestId, subagentTranscript: transcript });
	await tick();
}
/** One row's control line: the buttons, the box, and what the last control answered. A row the host cannot
 *  reach has no control block at all, so this is undefined for it rather than empty. */
const controls = (id: string) => document.querySelector(`[data-role='fleet-controls'][data-agent='${id}']`);
const rowButton = (id: string, role: string) =>
	[...(controls(id)?.children ?? [])].find((node) => (node as HTMLElement).dataset.role === role) as HTMLButtonElement | undefined;
const stopButton = (id: string) => rowButton(id, "fleet-stop");
const sendButton = (id: string) => rowButton(id, "fleet-send");
const steerInput = (id: string) =>
	[...(controls(id)?.children ?? [])].find((node) => (node as HTMLElement).dataset.role === "fleet-steer-input") as HTMLInputElement | undefined;
/** The line a pressed control writes, or `""` for a row nobody pressed. */
const outcome = (id: string) => document.querySelector(`[data-role='fleet-outcome'][data-agent='${id}']`)?.textContent ?? "";
/** Controls the page has put on the wire, in order. */
const sentCommands = <T extends ClientCommand["type"]>(transport: FakeTransport, type: T) =>
	transport.sent.filter((command): command is Extract<ClientCommand, { type: T }> => command.type === type);

/** Type into a row's steer box, the way a person does. */
async function type(transport: FakeTransport, id: string, value: string): Promise<void> {
	fireEvent.input(steerInput(id)!, { target: { value } });
	await tick();
}

/** Answer a control the way the dispatcher does: the request id, and no conversation. */
async function answerControl(transport: FakeTransport, requestId: string, control: SubagentControl): Promise<void> {
	transport.emit({ type: "result", requestId, subagentControl: control });
	await tick();
}
const said = (text: string): RenderedMessage[] => [{ role: "assistant", blocks: [{ kind: "text", text }] }];
/** The ids and workflow groups that sit at the top of the list, in the order they render. */
const topLevel = () =>
	[...document.querySelectorAll<HTMLLIElement>("[data-role='fleet'] > li")].map((li) => li.dataset.agent ?? `wf:${li.dataset.workflow}`);

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	localStorage.removeItem("flypi.sheetOpen");
	delete document.documentElement.dataset.sheet;
	delete document.documentElement.dataset.nav;
});

describe("the fleet section", () => {
	it("renders nothing at all before a snapshot arrives", async () => {
		const transport = new FakeTransport();
		render(App as Parameters<typeof render>[0], { props: { transport } });
		await bind(transport);
		expect(section()).toBeNull();
		expect(document.querySelector("[data-role='fleet']")).toBeNull();
		expect(document.querySelector("[data-role='fleet-unavailable']")).toBeNull();
		expect(document.querySelector("[data-role='fleet-empty']")).toBeNull();
	});

	// Decision 8: `unknown` is the open question with a 5 s discovery window. A line about it would be a
	// spinner that answers nothing, and a conversation the extension never answers for would wear it forever.
	it("renders neither a list nor a line while availability is unknown", async () => {
		await mountFleet({ availability: "unknown", agents: tree });
		expect(section()).toBeNull();
		expect(document.querySelector("[data-role='fleet']")).toBeNull();
		expect(document.querySelector("[data-role='fleet-unavailable']")).toBeNull();
		expect(document.querySelector("[data-role='fleet-empty']")).toBeNull();
	});

	it("lists a conversation whose fleet is available, in startedAt order", async () => {
		await mountFleet(available(tree));
		expect(topLevel()).toEqual(["p", "wf:wf"]);
		expect(attr("p", "data-kind")).toBe("general-purpose");
		expect(attr("p", "data-status")).toBe("running");
		expect(parts("p").title).toBe("general-purpose · plans the work");
		expect(parts("c").meta).toBe("completed · 2.5s · lmstudio/qwen · low → off");
	});

	// Carried fact 2: a nested child can land 5.9 s after its parent, so the tree is drawn from the parent
	// link, and a child that is present must sit inside its parent's own list — two deep.
	it("nests a child inside its parent's list, two deep", async () => {
		await mountFleet(available(tree));
		expect(document.querySelector("[data-agent='p'] > [data-agent='c']")).toBeNull(); // nested in a <ul>, not inline
		expect(document.querySelector("[data-agent='p'] > ul > [data-agent='c']")).toBeTruthy();
		expect(document.querySelector("[data-agent='c'] > ul > [data-agent='g']")).toBeTruthy();
		// The grandchild is one list, not two, below the top of the section.
		expect(document.querySelector("[data-role='fleet'] > li > ul > li > ul > [data-agent='g']")).toBeTruthy();
	});

	it("groups a workflow fan-out in one node, behind a details disclosure", async () => {
		await mountFleet(available(tree));
		const group = document.querySelector("[data-role='fleet'] [data-workflow='wf']");
		expect(group).toBeTruthy();
		expect(group!.querySelector("[data-agent='m1']")).toBeTruthy();
		expect(group!.querySelector("[data-agent='m2']")).toBeTruthy();
		expect(group!.querySelector("details")).toBeTruthy();
		// The group's own line, asserted whole: the row bodies follow it inside the same `<li>`, so a
		// `toContain("… 1 member")` over the group also matched `"1 members"` and the plural could have
		// collapsed to always-`members` with nothing red.
		expect(group!.querySelector("summary")?.textContent).toBe("workflow wf · 2 members");
		expect(topLevel()).toEqual(["p", "wf:wf"]);
	});

	// A fan-out of one is what the first frame of a two-member run looks like, and the group's line is the
	// only place the count is spelled out.
	it("groups a fan-out of one member too, and says member", async () => {
		await mountFleet(available({ m1: row({ id: "m1", workflowId: "wf", status: "running", startedAt: 1000 }) }));
		const group = document.querySelector("[data-role='fleet'] [data-workflow='wf']");
		expect(group?.querySelector("summary")?.textContent).toBe("workflow wf · 1 member");
		expect(group?.querySelector("[data-agent='m1']")).toBeTruthy();
	});

	// T46.4 measured a nested child landing **5.9 s** after its parent, so a frame that adds a row arrives
	// while the operator is reading an opened group. `{#each fleet as node}` keyed by index shifts every
	// node one place when a row sorts in front of the group, and Svelte rebuilds the group's `<details>` —
	// so the panel collapses itself mid-read.
	it("keeps an opened workflow group open when a new row sorts in front of it", async () => {
		const fanout = {
			m1: row({ id: "m1", workflowId: "wf", status: "running", startedAt: 4000 }),
			m2: row({ id: "m2", workflowId: "wf", status: "running", startedAt: 5000 }),
		};
		const transport = await mountFleet(available(fanout));
		const details = document.querySelector<HTMLDetailsElement>("[data-workflow='wf'] details")!;
		fireEvent.click(document.querySelector("[data-workflow='wf'] summary")!);
		await tick();
		expect(details.open).toBe(true);
		await push(transport, available({ early: row({ id: "early", startedAt: 100 }), ...fanout }));
		expect(topLevel()).toEqual(["early", "wf:wf"]);
		expect(document.querySelector("[data-workflow='wf'] details")).toBe(details);
		expect(details.open).toBe(true);
	});

	// The same argument one level down: the child that lands late shifts the indices of the siblings it lands
	// among, so a nested list keyed by index repaints the row that was already there instead of keeping it.
	it("keeps a nested row's own element when an earlier sibling lands", async () => {
		const transport = await mountFleet(available({
			p: row({ id: "p", startedAt: 1 }),
			c: row({ id: "c", parentAgentId: "p", startedAt: 30 }),
		}));
		const nested = document.querySelector("[data-agent='c']");
		await push(transport, available({
			p: row({ id: "p", startedAt: 1 }),
			c0: row({ id: "c0", parentAgentId: "p", startedAt: 20 }),
			c: row({ id: "c", parentAgentId: "p", startedAt: 30 }),
		}));
		expect([...document.querySelectorAll("[data-agent='p'] > ul > li")].map((n) => n.getAttribute("data-agent"))).toEqual(["c0", "c"]);
		expect(document.querySelector("[data-agent='c']")).toBe(nested);
	});

	it("shows the clamped thinking level as low → off", async () => {
		await mountFleet(available(tree));
		expect(parts("c").meta).toContain("low → off");
	});

	// Risk R7: a run a restart cut short is neither running nor failed. Nothing on the row may say otherwise.
	it("prints interrupted with no running or busy marker", async () => {
		await mountFleet(available(tree));
		expect(attr("g", "data-status")).toBe("interrupted");
		expect(parts("g").meta).toBe("interrupted");
		expect(parts("g").meta).not.toContain("running");
		expect(section()!.querySelectorAll("[aria-busy]").length).toBe(0);
		expect(section()!.querySelectorAll('[data-status="running"]').length).toBe(2); // p and m2, and not g
	});

	// Decision 6: the reason line is the only control-shaped thing T46.5 renders, and it is rendered exactly
	// when a parent or a workflow owns the row — so both arms of it are on the page at once.
	it("says which controls are missing, on the rows a parent or a workflow owns", async () => {
		await mountFleet(available(tree));
		expect(parts("c").noControl).toBe(NO_CONTROL);
		expect(parts("m1").noControl).toBe(NO_CONTROL);
		expect(parts("p").noControl).toBe("");
	});

	it("says subagents do not answer, and lists nothing, when the extension is unavailable", async () => {
		await mountFleet({ availability: "unavailable", agents: {} });
		const line = document.querySelector("[data-role='fleet-unavailable']");
		expect(line?.textContent).toContain("do not answer");
		expect(line?.textContent).toBeTruthy();
		expect(document.querySelector("[data-role='fleet']")).toBeNull();
		expect(document.querySelector("[data-role='fleet-empty']")).toBeNull();
	});

	// Decision 8a: there is no dialog in flypi, so the empty state names the file that decides it and never
	// promises the operator will be asked. It is what a fresh root shows on day one.
	it("names the gate that leaves a fresh root with no rows", async () => {
		await mountFleet(available({}));
		const line = document.querySelector("[data-role='fleet-empty']");
		expect(line?.textContent).toContain("permissions.askBeforeUse");
		expect(line?.textContent).toContain(".flypi/agent/settings.json");
		// The diagnosis alone leaves the operator at a wall: the half that works is that taking the name off
		// that list is what lets the tool run.
		expect(line?.textContent).toMatch(/removing the name from that list/i);
		expect(line?.textContent).toMatch(/lets the tool run/i);
		expect(line?.textContent).not.toMatch(/will be asked|you will be prompted/);
		expect(document.querySelector("[data-role='fleet']")).toBeNull();
	});

	// Decision 7, and the layer behind it. T46.4 left an absolute host path on a top-level row; T46.6.1b took it
	// off the wire, where a row that carries it now **refuses the frame**. This stays as defence in depth: the
	// panel is handed the field the way a leak would hand it, and must not widen that leak by putting it on screen.
	it("renders no sessionFile value and no host path, even in a frame that leaks one", async () => {
		await mountFleet(available(tree));
		expect(section()).toBeTruthy(); // control: the rows that carry it are on the page
		expect((tree.p as unknown as Record<string, unknown>).sessionFile).toBe(HOST_PATH);
		expect(document.body.innerHTML).not.toContain(HOST_PATH);
		expect(document.body.textContent).not.toContain("/home/");
		expect(section()!.innerHTML).not.toContain("sessions");
	});

	// The gap between the two spans of a row was `content: " · "` in `ui/app.css`, so with styles off — or to
	// a screen reader — the row read `general-purpose · plans the workrunning`. It is the only text-generating
	// `content:` in the file while the `" · "` inside the meta is real text, so it belongs in the markup.
	it("keeps the title→meta separator in the markup, not in generated content", async () => {
		await mountFleet(available(tree));
		const sep = document.querySelector("[data-agent='p'] > .fleet-sep");
		expect(sep?.getAttribute("aria-hidden")).toBe("true");
		expect(li("p")?.textContent).toContain("plans the work · running");
	});

	// `parentAgentId` is an unvalidated wire string, so a cyclic `children` graph is constructible. It cannot
	// reach the page as a node (`ui/lib/fleet-view.test.ts` pins the groupings to `[]`), and mounting one has
	// to terminate rather than spin the browser — hence the 3 s ceiling: a hang is the failure here.
	it("mounts a cyclic snapshot and renders no row from it", async () => {
		await mountFleet(available({
			a: row({ id: "a", parentAgentId: "b" }),
			b: row({ id: "b", parentAgentId: "c" }),
			c: row({ id: "c", parentAgentId: "a" }),
		}));
		expect(section()).toBeTruthy();
		expect(document.querySelectorAll("[data-agent]").length).toBe(0);
	}, 3000);

	// The cycle must not take the healthy part of the fleet with it.
	it("renders a healthy root beside a cycle, and none of the cycle", async () => {
		await mountFleet(available({
			p: row({ id: "p", startedAt: 1 }),
			a: row({ id: "a", parentAgentId: "b", startedAt: 2 }),
			b: row({ id: "b", parentAgentId: "c", startedAt: 3 }),
			c: row({ id: "c", parentAgentId: "a", startedAt: 4 }),
		}));
		expect(topLevel()).toEqual(["p"]);
	}, 3000);

	// The T46.6.2 boundary, moved on by T46.6.3: a top-level row now has three controls — open its transcript,
	// stop it, steer it — and every row a parent or a workflow owns still has **nothing to press**, because the
	// host answers those with `Agent is owned by another agent or workflow` and they persist no transcript.
	// `ui/lib/fleet-view.ts`'s `openable` decides which rows get what; the panel only iterates.
	it("offers the controls on the rows the host can reach, and none at all on an owned row", async () => {
		await mountFleet(available(tree));
		const fleet = section()!;
		// The only row with controls is `p`, the one top-level agent in the tree.
		expect([...fleet.querySelectorAll("button")].map((button) => button.getAttribute("data-role"))).toEqual([
			"fleet-open",
			"fleet-stop",
			"fleet-send",
		]);
		expect(controls("p")).toBeTruthy();
		for (const owned of ["c", "g", "m1", "m2"]) {
			expect(openButton(owned), owned).toBeUndefined();
			expect(controls(owned), owned).toBeNull();
			expect(document.querySelector(`[data-agent='${owned}']`)!.querySelector("button, [role='button'], [tabindex], [onclick], a[href], input"), owned).toBeNull();
			expect(li(owned)!.outerHTML, owned).not.toMatch(/tabindex|onclick|role="button"/i);
		}
		// The two sentences an owned row says instead, still there.
		expect(parts("c").noControl).toBe(NO_CONTROL);
		expect(parts("c").noTranscript).toBe(NO_TRANSCRIPT);
	});

	// No control rendered for an owned row means no request either — the panel must not round-trip a refusal
	// the page already knows the answer to.
	it("sends no control for an owned row, however it is pressed", async () => {
		const transport = await mountFleet(available(tree));
		fireEvent.click(document.querySelector("[data-workflow='wf'] summary")!);
		await tick();
		for (const id of ["c", "g", "m1", "m2"]) {
			fireEvent.click(li(id)!);
			fireEvent.click(document.querySelector(`[data-agent='${id}'] .fleet-nocontrol`)!);
		}
		await tick();
		expect(sentCommands(transport, "subagentStop")).toHaveLength(0);
		expect(sentCommands(transport, "subagentSteer")).toHaveLength(0);
		expect(outcome("c")).toBe("");
	});
});

/**
 * Opening one subagent's transcript from its row (T46.6.2). The page's half is an affordance and a read-only
 * region: the affordance is a real `<button>` on the rows the host can read (the tree rule decides, not
 * `handle` — `ui/lib/fleet-view.ts`'s `openable`), the owned rows get a sentence instead because they persist
 * nothing (`$SA/src/index.ts:521`), and the region is the conversation's own message layout, because `entries`
 * is `RenderedMessage[]` (`src/server/protocol.ts:631`) and a second renderer would be a second set of rules
 * about what a message shows. No request is sent for a row the page knows cannot answer.
 */
describe("opening a subagent's transcript", () => {
	it("gives an openable row a keyboard-reachable button named for that agent", async () => {
		await mountFleet(available(tree));
		const button = openButton("p")!;
		expect(button.tagName).toBe("BUTTON");
		expect(button.getAttribute("aria-label")).toBe("Open transcript for general-purpose · plans the work");
		// A `<button>` is reachable with the keyboard on its own; `tabindex` would be the hack that says otherwise.
		expect(button.getAttribute("tabindex")).toBeNull();
		expect(button.getAttribute("aria-expanded")).toBe("false");
		expect(region("p")).toBeNull();
	});

	// Plan decision 5: a nested or workflow-owned child never persists a session, so there is nothing to open.
	// The row says that in words, and the page must not ask the server about a row it already knows the answer to.
	it("says an owned row keeps no transcript, on both kinds of owned row", async () => {
		await mountFleet(available(tree));
		expect(parts("c").noTranscript).toBe(NO_TRANSCRIPT); // a nested child
		expect(parts("g").noTranscript).toBe(NO_TRANSCRIPT); // a grandchild
		expect(parts("m1").noTranscript).toBe(NO_TRANSCRIPT); // a workflow member, at depth 1
		expect(parts("p").noTranscript).toBe(""); // the top-level row says nothing of the kind
	});

	it("sends no request for an owned row, however it is pressed", async () => {
		const transport = await mountFleet(available({
			c: row({ id: "c", parentAgentId: "p", depth: 2 }),
			m: row({ id: "m", workflowId: "wf" }),
			p: row({ id: "p" }),
		}));
		// Open the workflow group and press the member's row and its sentence: no control, so no request.
		fireEvent.click(document.querySelector("[data-workflow='wf'] summary")!);
		await tick();
		for (const id of ["c", "m"]) {
			fireEvent.click(li(id)!);
			fireEvent.click(document.querySelector(`[data-agent='${id}'] .fleet-notranscript`)!);
		}
		await tick();
		expect(transcriptReads(transport)).toHaveLength(0);
	});

	it("opens the transcript under the row, read-only, and asks that row's own conversation", async () => {
		const transport = await mountFleet(available(tree));
		fireEvent.click(openButton("p")!);
		await tick();

		const reads = transcriptReads(transport);
		expect(reads).toHaveLength(1);
		expect(reads[0]!.conversationId).toBe("c1");
		expect(reads[0]!.agentId).toBe("p");
		// The region is open and says it is waiting before anything answers.
		const open = region("p")!;
		expect(open.textContent).toContain("reading this agent's transcript");
		expect(openButton("p")!.getAttribute("aria-expanded")).toBe("true");

		await answer(transport, reads[0]!.requestId!, {
			ok: true,
			agentId: "p",
			entries: [{ role: "user", blocks: [{ kind: "text", text: "read the repo" }] }, ...said("four files, no tests")],
		});

		const lines = [...open.querySelectorAll(".msg")];
		expect(lines.map((node) => node.getAttribute("data-role"))).toEqual(["user", "assistant"]);
		expect(open.textContent).toContain("four files, no tests");
		expect(open.querySelector(".markdown")?.textContent).toContain("read the repo");
		// Read-only: no way to answer the agent from here — that is T46.6.3's, and it is not here yet.
		expect(open.querySelectorAll("input, textarea, select, button, [contenteditable], form").length).toBe(0);
	});

	it("reads a row exactly once, and re-opening asks for nothing", async () => {
		const transport = await mountFleet(available(tree));
		fireEvent.click(openButton("p")!);
		await tick();
		const requestId = transcriptReads(transport).at(-1)!.requestId!;
		await answer(transport, requestId, { ok: true, agentId: "p", entries: said("four files") });
		expect(region("p")!.textContent).toContain("four files");

		fireEvent.click(openButton("p")!); // close it
		await tick();
		expect(region("p")).toBeNull();
		expect(transcriptReads(transport)).toHaveLength(1);

		fireEvent.click(openButton("p")!); // and open it again
		await tick();
		expect(transcriptReads(transport)).toHaveLength(1); // zero re-reads for a row already read
		expect(region("p")!.textContent).toContain("four files");
	});

	// Three reasons, three sentences: an operator told the wrong one looks in the wrong place.
	it.each([
		["unknown-agent", "that agent is gone from this conversation", "cannot be read"],
		["no-transcript", "kept no transcript of its own", "cannot be read"],
		["unreadable", "kept but cannot be read", "no transcript of its own"],
	] as const)("says %s in its own words", async (reason, own, notAnother) => {
		const transport = await mountFleet(available(tree));
		fireEvent.click(openButton("p")!);
		await tick();
		await answer(transport, transcriptReads(transport).at(-1)!.requestId!, { ok: false, agentId: "p", reason });

		const line = region("p")!.textContent ?? "";
		expect(line).toContain(own);
		expect(line).not.toContain(notAnother); // not another reason's sentence
		expect(line).not.toContain("reading"); // and it stopped waiting
	});

	// Nothing owes the page a frame (`§T46.5.4`: no ack, no replay-finished), so the page stops waiting on its
	// own clock rather than spinning at the top of a scroll the operator cannot leave.
	it("gives up on a read that never answers, in bounded time", async () => {
		vi.useFakeTimers();
		const transport = await mountFleet(available(tree));
		fireEvent.click(openButton("p")!);
		await tick();
		expect(region("p")!.textContent).toContain("reading this agent's transcript");

		vi.advanceTimersByTime(FLEET_READ_WAIT_MS);
		await tick();
		expect(region("p")!.textContent).toContain("flypi did not answer");
		expect(transcriptReads(transport)).toHaveLength(1); // and it asks nothing further
	});

	// A transcript that exists and says nothing is not a read that failed; an empty region would read as one.
	it("says an empty transcript is empty", async () => {
		const transport = await mountFleet(available(tree));
		fireEvent.click(openButton("p")!);
		await tick();
		await answer(transport, transcriptReads(transport).at(-1)!.requestId!, { ok: true, agentId: "p", entries: [] });
		expect(region("p")!.textContent).toContain("this transcript holds nothing");
	});

	// §Spike: agent ids do not cross conversations, and the answer names none. Two conversations holding a row
	// of the same id is what tells a routed answer from a wrong-routed one — the reply for the conversation that
	// is no longer visible must not paint on the one that is.
	it("does not paint an answer for a conversation that is no longer visible", async () => {
		const transport = new FakeTransport();
		render(App as Parameters<typeof render>[0], { props: { transport } });
		await bind(transport);
		// A second conversation, so the page holds two — and a row of the same id on each.
		transport.emit({ type: "result", requestId: "r2", conversationId: "c2", sessionPath: "/tmp/other.jsonl" });
		await tick();
		const rows = available({ p: row({ id: "p", description: "plans the work" }) });
		transport.emit({ type: "subagents", conversationId: "c2", ...rows });
		await tick();

		// Open the row on the conversation on screen (c2)…
		fireEvent.click(openButton("p")!);
		await tick();
		const forC2 = transcriptReads(transport).at(-1)!.requestId!;
		// …go back to c1, open its fleet, and open its own row of the same id…
		transport.emit({ type: "result", requestId: "r3", conversationId: "c1", sessionPath: "/tmp/fleet.jsonl" });
		await tick();
		await push(transport, rows);
		fireEvent.click(openButton("p")!);
		await tick();
		expect(transcriptReads(transport).at(-1)!.conversationId).toBe("c1");
		const forC1 = transcriptReads(transport).at(-1)!.requestId!;

		// …then answer c1's read while c2 is on screen. Nothing of it may appear.
		transport.emit({ type: "result", requestId: "r2", conversationId: "c2", sessionPath: "/tmp/other.jsonl" });
		await tick();
		await answer(transport, forC1, { ok: true, agentId: "p", entries: said("c1 says hello") });
		expect(document.body.textContent).not.toContain("c1 says hello");
		expect(region("p")!.textContent).toContain("reading this agent's transcript");

		// And c2's own answer paints, once, on c2.
		await answer(transport, forC2, { ok: true, agentId: "p", entries: said("c2 says hello") });
		expect(document.body.textContent).toContain("c2 says hello");
		expect(document.body.textContent).not.toContain("c1 says hello");
	});

	// T46.5 live: an unkeyed list closed an open `<details>` when a late row sorted earlier. The region is added
	// *inside* a row, so it must not disturb that: a frame landing while a transcript is open keeps both the
	// group's open state and the open region's own element (live L11).
	it("keeps an opened group and an opened transcript when a new row sorts in front", async () => {
		const transport = await mountFleet(available(tree));
		const details = document.querySelector<HTMLDetailsElement>("[data-workflow='wf'] details")!;
		fireEvent.click(document.querySelector("[data-workflow='wf'] summary")!);
		await tick();
		expect(details.open).toBe(true);
		fireEvent.click(openButton("p")!);
		await tick();
		const opened = region("p")!;
		await answer(transport, transcriptReads(transport).at(-1)!.requestId!, { ok: true, agentId: "p", entries: said("four files") });

		await push(transport, available({ early: row({ id: "early", startedAt: 1 }), ...tree }));

		expect(topLevel()).toEqual(["early", "p", "wf:wf"]);
		expect(document.querySelector("[data-workflow='wf'] details")).toBe(details);
		expect(details.open).toBe(true);
		expect(region("p")).toBe(opened); // the same element, still open, still showing what it read
		expect(opened.textContent).toContain("four files");
	});

	// L4/L10: reading a transcript must not be a way to learn where the store keeps it. The row is handed the
	// field the way a leak would, and the entries come back; neither puts a path on screen.
	it("puts no path on screen with a transcript open", async () => {
		const transport = await mountFleet(available(tree));
		fireEvent.click(openButton("p")!);
		await tick();
		await answer(transport, transcriptReads(transport).at(-1)!.requestId!, { ok: true, agentId: "p", entries: said("wrote /tmp/out.txt") });
		expect(region("p")!.textContent).toContain("/tmp/out.txt"); // control: the entries are on screen
		expect(document.body.innerHTML).not.toContain(HOST_PATH);
		// Scoped to the section: the sidebar already spells the session's own file name, and that is not this read.
		expect(section()!.textContent).not.toContain("/home/");
		expect(section()!.textContent).not.toContain(".jsonl");
		expect(section()!.innerHTML).not.toContain("sessionFile");
	});

	// The phone has no second pane and no horizontal scroll (`ui/app.css`: the fleet box wraps, it does not
	// scroll sideways). The region stays inside the row it belongs to — the element that wrap rule covers —
	// rather than escaping the panel as an overlay the 390 px sheet cannot hold.
	//
	// What a unit test can say about the phone ceiling, and what it cannot: happy-dom lays nothing out, so no
	// number of pixels here proves that `max-height` stopped clipping. What it can pin is the **premise the CSS
	// rule is written against** — the open detail is a descendant of the `ul.fleet` that carries the ceiling, so
	// the one `.fleet:has(.fleet-transcript)` rule in `ui/app.css` reaches the box that needs to grow. The clip
	// itself is a live-layout fact and lives in `.scratch/live/`.
	it("renders the transcript inside its own row, inside the fleet box", async () => {
		const transport = await mountFleet(available(tree));
		fireEvent.click(openButton("p")!);
		await tick();
		await answer(transport, transcriptReads(transport).at(-1)!.requestId!, { ok: true, agentId: "p", entries: said("a very long line ".repeat(40)) });
		const open = region("p")!;
		expect(li("p")!.contains(open)).toBe(true);
		expect(section()!.contains(open)).toBe(true);
		expect(open.closest("[data-agent]")?.getAttribute("data-agent")).toBe("p");
		// The scroller whose ceiling the phone rule lifts while a detail is open.
		expect(open.closest("[data-role='fleet']")?.tagName).toBe("UL");
	});

	// The conversation's own renderer, so a transcript reads like the chat: role, price, markdown. This says
	// it is not a second layout — the selectors are the chat's (`ui/app.test.ts:145,671`) — and the price is the
	// chat's too **when there is one**. A zero is not: the row directly above the detail refuses to price a zero
	// (`priced()` in `ui/lib/fleet-view.ts`, T46.5.5), and `.0000` one line below a row that says nothing was
	// charged was the inconsistency live L4 named. `formatUsage` itself is untouched — the conversation view
	// printing `$0.0000` is a decision of its own.
	it("lays the entries out with the conversation's message markup", async () => {
		const transport = await mountFleet(available(tree));
		fireEvent.click(openButton("p")!);
		await tick();
		await answer(transport, transcriptReads(transport).at(-1)!.requestId!, {
			ok: true,
			agentId: "p",
			entries: [{ role: "assistant", blocks: [{ kind: "text", text: "**four** files" }], usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: 0 } }],
		});
		const message = region("p")!.querySelector(".msg")!;
		expect(message.querySelector(".role")?.textContent).toBe("assistant");
		expect(message.querySelector(".markdown strong")?.textContent).toBe("four");
		expect(message.querySelector('[data-role="usage"]')).toBeTruthy();
	});

	it.each([
		// [what the provider charged, what the entry's usage span says] — a charged run keeps `formatUsage`'s
		// words byte for byte; an unpriced one keeps the tokens and drops the price, as its row does.
		[0, "1.2k in / 34 out"],
		[0.0234, "1.2k in / 34 out · $0.0234"],
	] as const)("prices a child's entry the way its row is priced, for a cost of %s", async (cost, expected) => {
		const transport = await mountFleet(available(tree));
		fireEvent.click(openButton("p")!);
		await tick();
		const usage = { input: 1200, output: 34, cacheRead: 0, cacheWrite: 0, totalTokens: 1234, cost };
		await answer(transport, transcriptReads(transport).at(-1)!.requestId!, {
			ok: true,
			agentId: "p",
			entries: [{ role: "assistant", blocks: [{ kind: "text", text: "done" }], usage }],
		});
		expect(region("p")!.querySelector('[data-role="usage"]')?.textContent).toBe(expected);
	});

	// Live L4(b): the server ships a child's thinking and tool blocks and the page's message renderer draws text
	// and image, so a row that reads `6 tool uses` opens a list with no tool calls in it. The reason has to be on
	// the screen, or "the child did nothing" and "this view does not show it" look identical.
	it("says what the transcript does not show, beside the entries it does show", async () => {
		const transport = await mountFleet(available({ p: row({ id: "p" }), q: row({ id: "q" }) }));
		for (const id of ["p", "q"]) {
			fireEvent.click(openButton(id)!);
			await tick();
		}
		const [first, second] = transcriptReads(transport);
		await answer(transport, first!.requestId!, { ok: true, agentId: "p", entries: said("four files, no tests") });
		await answer(transport, second!.requestId!, { ok: false, agentId: "q", reason: "unreadable" });

		const open = region("p")!.textContent ?? "";
		expect(open).toContain("thinking and tool calls are not shown here");
		expect(open).toContain("four files, no tests"); // the caption is with the entries, not instead of them
		// A refusal explains a **different** absence, so it does not borrow this sentence.
		expect(region("q")!.textContent).not.toContain("not shown here");
	});
});

describe("the fleet in the mobile sheet", () => {
	// Risk R4: the closed sheet's one line is 51 px of measured layout built from the transcript alone. A
	// fleet row is not an entry (plan D2), so it must not appear there.
	it("keeps the closed peek line what it was", async () => {
		localStorage.setItem("flypi.sheetOpen", "0");
		const transport = new FakeTransport();
		render(App as Parameters<typeof render>[0], { props: { transport } });
		await bind(transport);
		const handle = document.querySelector(".sheet-handle")!;
		expect(handle.textContent?.trim()).toBe("Activity · nothing yet");
		await push(transport, available(tree));
		expect(handle.textContent?.trim()).toBe("Activity · nothing yet");
	});

	it("renders inside the opened sheet", async () => {
		const transport = new FakeTransport();
		render(App as Parameters<typeof render>[0], { props: { transport } });
		await bind(transport);
		await push(transport, available(tree));
		expect(document.documentElement.dataset.sheet).toBe("closed");
		// Like the goal and the checklist, the section is never unmounted — only CSS hides it (ui/app.css).
		fireEvent.click(document.querySelector(".sheet-handle")!);
		await tick();
		expect(document.documentElement.dataset.sheet).toBe("open");
		expect(document.querySelector("[data-role='fleet']")).toBeTruthy();
		expect(document.querySelector("[data-agent='p'] > ul > [data-agent='c']")).toBeTruthy();
	});

	it("renders with the sheet open from the start", async () => {
		const transport = await mountSheet();
		expect(document.documentElement.dataset.sheet).toBe("open");
		await push(transport, available(tree));
		expect(document.querySelector("[data-role='fleet']")).toBeTruthy();
	});
});

/**
 * Stopping and steering a subagent from its row (T46.6.3).
 *
 * Three things the page owes the operator, and only a mounted page can show them:
 *
 * - **The controls are on the rows the host can reach** — `openable`, the same predicate as the transcript
 *   button — and an owned row gets neither button nor input, so no request of any kind leaves for it.
 * - **No optimistic status.** A row's `data-status` and its meta line come from fleet frames and a control
 *   never writes them: a real stop takes 628 ms to unwind and up to the 5 s settle bound
 *   (`.scratch/live/t46-6-spike.md`), so a row repainted as stopped at the click would lie for the whole of
 *   that window. The control says *stopping*, then it says what came back, and the row changes when a frame
 *   says it changed.
 * - **The five refusals are five sentences** (`ui/lib/fleet-view.ts`), and the one an operator must never be
 *   told confidently is `no-answer`: an extension that is not installed answers with silence, and a stop that
 *   was never answered may have stopped the agent anyway.
 *
 * "stops this agent only" is decision 7 and it is on the button, not in a tooltip: upstream `abort()` mutates
 * one record while `waitForSettled` merely waits for that agent's tree, so a parent's children keep running.
 */
describe("stopping and steering a subagent", () => {
	it("says what a stop does, on the button, in the wrong-proof order", async () => {
		await mountFleet(available(tree));
		const stop = stopButton("p")!;
		expect(stop.textContent).toContain("stop");
		expect(stop.textContent).toContain("stops this agent only");
		// The caveat is the button's own name, so a screen reader cannot get the verb without it.
		expect(stop.textContent).toMatch(/stop.*stops this agent only/s);
	});

	it("asks one row's own conversation to stop it, once per press", async () => {
		const transport = await mountFleet(available({
			p: row({ id: "p", description: "plans the work" }),
			q: row({ id: "q", type: "coder" }),
		}));
		fireEvent.click(stopButton("q")!);
		await tick();
		const stops = sentCommands(transport, "subagentStop");
		expect(stops).toHaveLength(1);
		expect(stops[0]!.agentId).toBe("q");
		expect(stops[0]!.conversationId).toBe("c1");
		expect(stops[0]!.requestId).toBeTruthy();
	});

	// The whole point of the pending state: nothing about the row may change before the host answers.
	it("waits for the host before it says anything about the row", async () => {
		const transport = await mountFleet(available(tree));
		expect(attr("p", "data-status")).toBe("running");
		fireEvent.click(stopButton("p")!);
		await tick();

		const requestId = sentCommands(transport, "subagentStop").at(-1)!.requestId!;
		expect(outcome("p")).toContain("stopping this agent");
		expect(attr("p", "data-status")).toBe("running");
		expect(parts("p").meta).toContain("running");
		// Both controls are held while the host works, so one press cannot become two and a steer cannot race
		// the stop it is standing on.
		expect(stopButton("p")!.disabled).toBe(true);
		expect(sendButton("p")!.disabled).toBe(true);
		expect(steerInput("p")!.disabled).toBe(true);

		await answerControl(transport, requestId, { ok: true, agentId: "p", settled: true });
		expect(outcome("p")).toContain("stopped — only this agent");
		// And still the row says what the last fleet frame said, because nothing has told it otherwise.
		expect(attr("p", "data-status")).toBe("running");
		expect(stopButton("p")!.disabled).toBe(false);

		// The row changes when a frame says it changed — not before.
		await push(transport, available({ p: row({ id: "p", description: "plans the work", status: "stopped" }) }));
		expect(attr("p", "data-status")).toBe("stopped");
	});

	// `settled: false` is a success with a caveat, not a failure: the stop was requested and the agent has not
	// finished unwinding. Saying "stopped" here would be the same lie in the other direction.
	it("says a stop that has not settled is still unwinding", async () => {
		const transport = await mountFleet(available(tree));
		fireEvent.click(stopButton("p")!);
		await tick();
		await answerControl(transport, sentCommands(transport, "subagentStop").at(-1)!.requestId!, { ok: true, agentId: "p", settled: false });
		expect(outcome("p")).toContain("still unwinding");
		expect(outcome("p")).not.toContain("stopped —");
	});

	it("steers with the message as it was typed, and refuses to send nothing", async () => {
		const transport = await mountFleet(available(tree));
		const send = sendButton("p")!;
		expect(send.disabled).toBe(true); // empty box, no request to make
		await type(transport, "p", "  ");
		expect(sendButton("p")!.disabled).toBe(true); // whitespace is not a message either

		await type(transport, "p", " the CI failure is on the fixture ");
		expect(sendButton("p")!.disabled).toBe(false);
		fireEvent.click(sendButton("p")!);
		await tick();

		const steers = sentCommands(transport, "subagentSteer");
		expect(steers).toHaveLength(1);
		expect(steers[0]!.message).toBe(" the CI failure is on the fixture "); // verbatim; the host says what is empty
		expect(steers[0]!.agentId).toBe("p");
		expect(steers[0]!.conversationId).toBe("c1");
		expect(outcome("p")).toContain("sending to this agent");

		// A steer's success carries no `data` upstream, so it arrives as `settled: false`. That is a message
		// delivered, not a stop still unwinding.
		await answerControl(transport, steers[0]!.requestId!, { ok: true, agentId: "p", settled: false });
		expect(outcome("p")).toContain("sent — this agent has your message");
		expect(outcome("p")).not.toContain("unwinding");
	});

	// Five refusals, five outcomes. Each row asserts its own words and the nearest neighbour's absence, so a
	// map that collapsed two codes cannot pass.
	it.each([
		["owned", "a parent agent or a workflow owns this agent", "gone from this conversation"],
		["not-found", "that agent is gone from this conversation", "already finished"],
		["not-running", "that agent already finished", "gone from this conversation"],
		["bad-request", "Steer message must be a non-empty string", "the host answered nothing"],
		["no-answer", "the outcome is unknown", "stopped — only this agent"],
	] as const)("says %s in its own words", async (code, own, notAnother) => {
		const transport = await mountFleet(available(tree));
		fireEvent.click(stopButton("p")!);
		await tick();
		const message = code === "bad-request" ? "Steer message must be a non-empty string" : "";
		await answerControl(transport, sentCommands(transport, "subagentStop").at(-1)!.requestId!, {
			ok: false,
			agentId: "p",
			code,
			message,
		});
		const line = outcome("p");
		expect(line).toContain(own);
		expect(line).not.toContain(notAnother);
		expect(stopButton("p")!.disabled).toBe(false); // a refusal ends the wait; the operator decides what is next
	});

	// L9: an extension that is not installed answers nothing at all, and the page must say *unknown* in bounded
	// time — never "stopped", never "failed", and never forever.
	it("gives up waiting in bounded time and says the outcome is unknown", async () => {
		vi.useFakeTimers();
		const transport = await mountFleet(available(tree));
		fireEvent.click(stopButton("p")!);
		await tick();
		expect(outcome("p")).toContain("stopping this agent");

		vi.advanceTimersByTime(FLEET_CONTROL_WAIT_MS);
		await tick();
		expect(outcome("p")).toContain("the host answered nothing");
		expect(outcome("p")).toContain("may have stopped anyway");
		expect(outcome("p")).not.toMatch(/stopped —|it failed|could not stop/);
		expect(sentCommands(transport, "subagentStop")).toHaveLength(1); // and it asks nothing further
	});

	// A control is markup inside a row of a keyed list, next to an open `<details>`. Adding it must not rebuild
	// the rows (T46.5 live closed that as L11), and a frame landing mid-control must not close a group or drop
	// the row's own outcome line.
	it("keeps the keyed list, an open group and its own outcome line through a frame", async () => {
		const transport = await mountFleet(available(tree));
		const details = document.querySelector<HTMLDetailsElement>("[data-workflow='wf'] details")!;
		fireEvent.click(document.querySelector("[data-workflow='wf'] summary")!);
		await tick();
		fireEvent.click(openButton("p")!); // and an open transcript on the same row
		await tick();
		const regionNode = region("p")!;
		fireEvent.click(stopButton("p")!);
		await tick();

		await push(transport, available({ early: row({ id: "early", startedAt: 1 }), ...tree }));

		expect(topLevel()).toEqual(["early", "p", "wf:wf"]);
		expect(document.querySelector("[data-workflow='wf'] details")).toBe(details);
		expect(details.open).toBe(true);
		expect(region("p")).toBe(regionNode);
		expect(outcome("p")).toContain("stopping this agent");
	});

	// 390 px has no horizontal scroll and no second pane, so the controls live inside the row they belong to —
	// the element `ui/app.css` wraps rather than scrolls (`.fleet li { overflow-wrap: anywhere }`).
	it("puts the controls inside the row they belong to", async () => {
		await mountFleet(available(tree));
		const box = controls("p")!;
		expect(li("p")!.contains(box)).toBe(true);
		expect(section()!.contains(box)).toBe(true);
		expect(box.closest("[data-agent]")?.getAttribute("data-agent")).toBe("p");
		// The steer box is the flexible one: it gives up width before the row pushes the sheet sideways.
		expect(steerInput("p")!.className).toContain("fleet-steer");
	});

	// The controls act on the agent; the transcript region is the read. One must not leak into the other: the
	// read-only region stays an area with nothing to type in it.
	it("keeps the transcript region read-only with a control outstanding", async () => {
		const transport = await mountFleet(available(tree));
		fireEvent.click(openButton("p")!);
		await tick();
		fireEvent.click(stopButton("p")!);
		await tick();
		await answerControl(transport, sentCommands(transport, "subagentStop").at(-1)!.requestId!, { ok: true, agentId: "p", settled: true });
		const open = region("p")!;
		expect(open.textContent).toContain("reading this agent's transcript");
		expect(open.querySelectorAll("input, textarea, button, [contenteditable], form").length).toBe(0);
		expect(outcome("p")).toContain("stopped — only this agent");
	});
});
