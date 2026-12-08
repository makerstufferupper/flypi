/**
 * The subagents treeview in the left sidebar (T52.3).
 *
 * `SidebarFleet` takes `nodes` and nothing else — no `app`, no socket — so its test builds the array instead
 * of driving a transport (the plan's Shape section), and everything asserted here is the component's own half:
 * the window cap, the two levels of collapse, and that a row is a read-only line. The order, the nesting and
 * every string on a row come from `ui/lib/fleet-view.ts` and are covered there.
 *
 * - Decision 2: a row has no control of any kind — no button, no input, no click target. The panel owns the
 *   controls; the sidebar is the index.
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

function mount(nodes: FleetNode[]): void {
	render(SidebarFleet as Parameters<typeof render>[0], { props: { nodes } });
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
	it("renders a top-level row as one read-only line with the detail as its tooltip", async () => {
		mount([agent("p", { description: "plans the work" })]);
		expect(li("p")?.textContent?.trim()).toBe("general-purpose · plans the work");
		// Decision 8: the whole meta line is the tooltip, not a second visible segment.
		expect(attr("p", "title")).toBe("running");
		// Decision 2: no affordance of any kind on the row — the tree is an index, not a control surface.
		expect(document.querySelector("button, input, a[href], [role='button'], [tabindex]")).toBeNull();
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