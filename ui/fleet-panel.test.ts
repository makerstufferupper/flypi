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
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import App from "./App.svelte";
import type { ClientCommand, FleetRow, ServerFrame, SubagentsSnapshot } from "../src/server/protocol.ts";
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
function parts(id: string): { title: string; meta: string; noControl: string } {
	const own = (cls: string) =>
		[...(li(id)?.children ?? [])].find((node) => node.classList.contains(cls))?.textContent ?? "";
	return { title: own("fleet-title"), meta: own("fleet-meta"), noControl: own("fleet-nocontrol") };
}
const attr = (id: string, name: string) => li(id)?.getAttribute(name);
/** The ids and workflow groups that sit at the top of the list, in the order they render. */
const topLevel = () =>
	[...document.querySelectorAll<HTMLLIElement>("[data-role='fleet'] > li")].map((li) => li.dataset.agent ?? `wf:${li.dataset.workflow}`);

afterEach(() => {
	cleanup();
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

	// The T46.6 boundary, pinned in the DOM rather than in a comment (decision 6).
	it("offers no control at all on a fleet row", async () => {
		await mountFleet(available(tree));
		const fleet = section()!;
		expect(fleet.querySelectorAll("button, [role='button'], [tabindex], [onclick], a[href]").length).toBe(0);
		expect(fleet.outerHTML).not.toMatch(/tabindex|onclick|role="button"/i);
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
