/**
 * The subagents treeview in the left sidebar (T52.3).
 *
 * `SidebarFleet` takes `nodes` and nothing else — no `app`, no socket — so its test builds the array instead
 * of driving a transport (the plan's Shape section), and everything asserted here is the component's own half:
 * the window cap, the two levels of collapse, and that a row is a read-only line. The order, the nesting and
 * every string on a row come from `ui/lib/fleet-view.ts` and are covered there.
 *
 * - Decision 2 (T53 shape): an openable row's label is a `<button>` that opens the agent's chat (`onopen`),
 *   and nothing else — no input, no steer or stop. The controls live in the agent view; the sidebar is the
 *   index. Owned rows (the old panel's gate, `openable`) stay plain lines with no button.
 * - Decision 8: the row's visible line is `sidebarRowText().label`, and the six-segment detail is the row's
 *   `title` attribute.
 * - Decision 5: the tree has its own `<details>` header (open by default, remembered through
 *   `loadTreeOpen`/`saveTreeOpen`), and a workflow group inside it keeps its own `<details>`, shut.
 * - Decision 6: an empty `nodes` array renders nothing at all — not even the header.
 * - Decision 4: six nodes show five plus "show older · 1 more", and pressing it walks the window back five
 *   and recomputes, revealing the sixth.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { tick } from "svelte";
import SidebarFleet from "./SidebarFleet.svelte";
import { SIDEBAR_FLEET_LIMIT, type FleetNode } from "./lib/fleet-view.ts";
import type { FleetRow } from "../src/server/protocol.ts";

const row = (over: Partial<FleetRow> = {}): FleetRow => ({
	id: "a1",
	type: "general-purpose",
	description: "",
	status: "running",
	depth: 1,
	...over,
});

const agent = (id: string, over: Partial<FleetRow> = {}, children: FleetNode[] = []): FleetNode => ({
	kind: "agent",
	row: row({ id, ...over }),
	children,
});

function mount(nodes: FleetNode[], onopen: (agentId: string) => void = () => {}): void {
	render(SidebarFleet as Parameters<typeof render>[0], { props: { nodes, onopen } });
}

const tree = () => document.querySelector<HTMLDetailsElement>("[data-role='sidebar-fleet']");
const li = (id: string) => document.querySelector(`[data-agent='${id}']`);
/** Every rendered row, top level and nested alike. */
const rows = () => [...document.querySelectorAll("[data-agent]")];
const older = () => document.querySelector<HTMLButtonElement>("[data-role='show-older']");
const attr = (id: string, name: string) => li(id)?.getAttribute(name);

afterEach(() => {
	cleanup();
	localStorage.removeItem("flypi.treeOpen");
});

describe("the sidebar fleet tree", () => {
	it("renders a top-level row as a button that opens the agent, with the detail as its tooltip", async () => {
		const opened: string[] = [];
		mount([agent("p", { description: "plans the work" })], (id) => opened.push(id));
		expect(li("p")?.textContent?.trim()).toBe("general-purpose · plans the work");
		// Decision 8 (T52, unchanged): the whole meta line is the tooltip, not a second visible segment.
		expect(attr("p", "title")).toBe("running");
		// Decision 8 (T53): the row's label is a button — keyboard route and accessible name come free — and
		// pressing it opens the agent it names.
		const button = li("p")!.querySelector("button")!;
		expect(button.tagName).toBe("BUTTON");
		fireEvent.click(button);
		await tick();
		expect(opened).toEqual(["p"]);
		// Decision 2 still holds for *controls*: no input, steer or stop anywhere in the tree.
		expect(document.querySelector("input, select, [data-role*='steer'], [data-role*='stop']")).toBeNull();
		expect(document.querySelectorAll("button")).toHaveLength(1);
	});

	// The tree's own furniture is not the agent's: opening a group or widening the window must never open an
	// agent — the only way `onopen` fires is a press on a row's own button.
	it("never calls onopen from the header, a workflow group's summary, or 'show older'", async () => {
		const opened: string[] = [];
		mount(
			[
				...[1, 2, 3, 4, 5, 6].map((n) => agent(`a${n}`)),
				{ kind: "workflow", workflowId: "wf", rows: [row({ id: "m1", workflowId: "wf" })] },
			],
			(id) => opened.push(id),
		);
		const details = tree()!;
		fireEvent.click(details.querySelector("summary")!); // the tree's own header
		await tick();
		fireEvent.click(details.querySelector("summary")!); // …and back
		fireEvent.click(older()!); // widen the window
		const group = document.querySelector("[data-workflow='wf']")!;
		fireEvent.click(group.querySelector("summary")!); // the workflow group's own header
		await tick();
		expect(opened).toEqual([]);

		// A workflow member is never openable — the group owns it — so its row renders plain, the way the old
		// panel left owned rows: no button to press, and nothing to open.
		expect(group.querySelector("[data-agent='m1'] button")).toBeNull();
		expect(opened).toEqual([]);
	});

	// The press belongs to the row's own button, not to the `<li>` around it: a handler on the list item would
	// take the click as it bubbles and open the child and its parent together.
	it("opens the row whose button was pressed, and nothing of its ancestors", async () => {
		const opened: string[] = [];
		// Nesting is the node tree's own contract; this child's row names no parent, so — like any openable row —
		// it carries the button.
		mount([agent("parent", {}, [agent("child")])], (id) => opened.push(id));
		fireEvent.click(li("child")!.querySelector("button")!);
		await tick();
		expect(opened).toEqual(["child"]);
	});

	// The cap counts top-level nodes only, and a shown node brings its children: the child sits inside its
	// parent's own list, not inline with it and not at the top.
	it("indents a nested child inside its parent's list", async () => {
		mount([agent("p", { description: "plans the work" }, [agent("c", { parentAgentId: "p", depth: 2 })])]);
		expect(document.querySelector("[data-agent='p'] > [data-agent='c']")).toBeNull(); // nested in a <ul>, not inline
		expect(document.querySelector("[data-agent='p'] > ul > [data-agent='c']")).toBeTruthy();
	});

	// Decision 5: a workflow group is up to sixteen rows inside a list already capped at five, so it renders
	// shut until asked for — and its own line is `workflowLine`, not a second wording.
	it("renders a workflow group collapsed, behind its own details", async () => {
		mount([{ kind: "workflow", workflowId: "wf", rows: [row({ id: "m1", workflowId: "wf" }), row({ id: "m2", workflowId: "wf" })] }]);
		const group = document.querySelector("[data-workflow='wf']");
		expect(group).toBeTruthy();
		expect(group!.querySelector("details")?.hasAttribute("open")).toBe(false);
		expect(group!.querySelector("summary")?.textContent).toBe("workflow wf · 2 members");
		expect(group!.querySelector("[data-agent='m1']")).toBeTruthy();
		expect(group!.querySelector("[data-agent='m2']")).toBeTruthy();
		// The members exist in the DOM but the group is shut: opening it is the operator's act, not the render's.
		fireEvent.click(group!.querySelector("summary")!);
		await tick();
		expect(group!.querySelector("details")!.open).toBe(true);
	});

	// Row states are a closed set of six (`src/server/protocol.ts:502-509`); each row carries its own, and the
	// tooltip's first segment is the same word. Nothing here repaints a status — the row says what the data says.
	it("renders running and each of the other five statuses", async () => {
		const statuses = ["running", "completed", "error", "stopped", "aborted", "interrupted"] as const;
		mount(statuses.map((status, i) => agent(`a${i}`, { status })));
		// Six nodes hit the component's own cap of five: the window walks back before the set is whole.
		fireEvent.click(older()!);
		await tick();
		for (const status of statuses) {
			expect(document.querySelector(`[data-status='${status}']`), status).toBeTruthy();
			expect(attr(`a${statuses.indexOf(status)}`, "title")).toBe(status);
		}
	});

	// Decision 6: a sidebar that grows a paragraph to say "nothing" is the opposite of a glanceable index —
	// the empty array renders nothing at all, not even the header.
	it("renders nothing at all for an empty array", async () => {
		mount([]);
		expect(tree()).toBeNull();
		expect(document.querySelector("ul.agents")).toBeNull();
		// Comments aside, the mount renders no element and no text — no header, no paragraph.
		expect(document.body.textContent).toBe("");
	});

	// Decision 5, half one: the tree collapses as a whole and the choice survives the tab — `saveTreeOpen`
	// writes it, `loadTreeOpen` reads it back on the next mount.
	it("collapses the whole tree at the header, back again, and remembers it", async () => {
		mount([agent("p")]);
		const details = tree()!;
		expect(details.tagName).toBe("DETAILS");		expect(details.open).toBe(true); // open by default
		expect(li("p")).toBeTruthy();

		fireEvent.click(details.querySelector("summary")!);
		await tick();
		expect(details.open).toBe(false);
		expect(localStorage.getItem("flypi.treeOpen")).toBe("0");

		fireEvent.click(details.querySelector("summary")!);
		await tick();
		expect(details.open).toBe(true);
		expect(localStorage.getItem("flypi.treeOpen")).toBe("1");

		// The remembered state is the state the next mount starts from.
		cleanup();
		localStorage.setItem("flypi.treeOpen", "0");
		mount([agent("p")]);
		expect(tree()!.open).toBe(false);
	});

	// Decision 4: the newest five, newest first — the sixth (oldest) node is what "show older" is for.
	it("shows five of six nodes plus 'show older · 1 more', newest first", async () => {
		mount([1, 2, 3, 4, 5, 6].map((n) => agent(`a${n}`)));
		expect(rows()).toHaveLength(SIDEBAR_FLEET_LIMIT);
		expect(li("a6")).toBeTruthy(); // the newest is on screen…
		expect(li("a1")).toBeNull(); // …and the oldest is what the button owes.
		expect(older()?.textContent).toBe("show older · 1 more");
	});

	// Eleven nodes are the walk-back's proof: a one-shot "show all" (`shown = nodes.length`) would reveal all
	// eleven on the first press, so the intermediate state — ten shown, one still owed — is what pins decision 4.
	it("walks the window back five at a time, recomputing 'show older' each press", async () => {
		mount([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((n) => agent(`a${n}`)));
		expect(rows()).toHaveLength(SIDEBAR_FLEET_LIMIT);
		expect(older()?.textContent).toBe("show older · 6 more");

		fireEvent.click(older()!);
		await tick();
		// First press: ten rows, and the button is still there owing exactly one more — not "show all".
		expect(rows()).toHaveLength(10);
		expect(older()?.textContent).toBe("show older · 1 more");

		fireEvent.click(older()!);
		await tick();
		expect(rows()).toHaveLength(11);
		expect(li("a1")).toBeTruthy();
		// Nothing older remains, so nothing to press.
		expect(older()).toBeNull();
	});

	// The header counts the whole fleet, not the window: six nodes read "Subagents · 6" while five are shown.
	it("counts every node in the header while the window shows five", async () => {
		mount([1, 2, 3, 4, 5, 6].map((n) => agent(`a${n}`)));
		expect(tree()!.querySelector("summary")?.textContent).toBe("Subagents · 6");
	});
});