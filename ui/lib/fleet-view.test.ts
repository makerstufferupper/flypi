/**
 * What the fleet list would show, decided without a page (T46.5.2).
 *
 * No component and no DOM here, because every fact this module owns is a pure-data question, and two of
 * them are only true because of what T46.4 measured live on a real daemon: a workflow fan-out arrives
 * **atomically in one frame**, so the render order has to come from `startedAt` and never from key or
 * arrival order; and a nested child can land **5.9 s** after its parent, so a row whose parent is absent
 * has to render at top level instead of vanishing. The third reason this is a module rather than markup is
 * the `ui/**` branch floor — the row text and the group's line are composed here, where a test can reach
 * them without rendering
 * (`ui/ActivityPanel.svelte`'s own comment on interpolated multi-branch text says the same).
 */
import { describe, expect, it } from "vitest";
import {
	fleetGroups,
	fleetNodeKey,
	fleetRowText,
	controlLine,
	openable,
	transcriptLine,
	transcriptUsageText,
	workflowLine,
	sidebarRowText,
	sidebarTree,
	fleetRowById,
	olderLine,
	SIDEBAR_FLEET_LIMIT,
	type FleetNode,
	type FleetTranscriptRead,
} from "./fleet-view.ts";
import type { FleetRow, SubagentsSnapshot } from "../../src/server/protocol.ts";
import { formatUsage, type RenderedMessage, type RenderedUsage } from "../../src/shared/transcript.ts";

const noControl = "a nested or workflow agent cannot be steered or stopped by the host";
const noTranscript = "a nested or workflow agent keeps no transcript of its own";

const row = (over: Partial<FleetRow> = {}): FleetRow => ({
	id: "a1",
	type: "general-purpose",
	description: "",
	status: "running",
	depth: 1,
	...over,
});

const snapshot = (agents: Record<string, FleetRow>): SubagentsSnapshot => ({ availability: "available", agents });

/** What one rendered node is called: its agent id, or the workflow it groups. */
const label = (node: FleetNode): string => (node.kind === "agent" ? node.row.id : `workflow:${node.workflowId}`);

const labels = (nodes: FleetNode[]): string[] => nodes.map(label);

type AgentNode = Extract<FleetNode, { kind: "agent" }>;
type WorkflowNode = Extract<FleetNode, { kind: "workflow" }>;

/** A cycle the wire could hand the page: every member's parent is another member. */
const cycle = {
	a: row({ id: "a", parentAgentId: "b", depth: 2, startedAt: 2 }),
	b: row({ id: "b", parentAgentId: "c", depth: 2, startedAt: 3 }),
	c: row({ id: "c", parentAgentId: "a", depth: 2, startedAt: 4 }),
};

describe("fleetGroups", () => {
	it("has nothing to show before a snapshot arrives", () => {
		expect(fleetGroups(undefined)).toEqual([]);
		expect(fleetGroups(snapshot({}))).toEqual([]);
	});

	// Carried fact 1: the whole fan-out arrives in one frame, keyed by agent id, with no order field.
	it("renders a one-frame fan-out in startedAt order, not key order", () => {
		const nodes = fleetGroups(
			snapshot({
				b: row({ id: "b", startedAt: 4000 }),
				d: row({ id: "d", startedAt: 1000 }),
				a: row({ id: "a", startedAt: 3000 }),
				c: row({ id: "c", startedAt: 2000 }),
			}),
		);
		// Key order is b,d,a,c and id order is a,b,c,d; only one of the three is when they started.
		expect(labels(nodes)).toEqual(["d", "c", "a", "b"]);
	});

	it("keeps a row that never reported startedAt, at the front", () => {
		const nodes = fleetGroups(snapshot({ b: row({ id: "b", startedAt: 1000 }), noStart: row({ id: "noStart" }) }));
		expect(labels(nodes)).toEqual(["noStart", "b"]);
	});

	it("nests a child under its parent, two deep", () => {
		const nodes = fleetGroups(
			snapshot({
				g: row({ id: "g", parentAgentId: "c", depth: 3, startedAt: 3000 }),
				c: row({ id: "c", parentAgentId: "p", depth: 2, startedAt: 2000 }),
				p: row({ id: "p", startedAt: 1000 }),
			}),
		);
		expect(labels(nodes)).toEqual(["p"]);
		const parent = nodes[0] as AgentNode;
		expect(labels(parent.children)).toEqual(["c"]);
		const child = parent.children[0] as AgentNode;
		expect(labels(child.children)).toEqual(["g"]);
	});

	// Carried fact 2: the child can arrive long after the parent — or with no parent row at all.
	it("renders an orphan whose parentAgentId names nobody at top level", () => {
		const nodes = fleetGroups(
			snapshot({
				orphan: row({ id: "orphan", parentAgentId: "gone", depth: 2, startedAt: 5000 }),
				other: row({ id: "other", startedAt: 1000 }),
			}),
		);
		expect(labels(nodes)).toEqual(["other", "orphan"]);
		expect((nodes[0] as AgentNode).children).toEqual([]);
	});

	it("collects a workflow's members into one node, and never makes one a parent's child", () => {
		const nodes = fleetGroups(
			snapshot({
				m3: row({ id: "m3", workflowId: "wf", parentAgentId: "p", depth: 1, startedAt: 3000 }),
				m1: row({ id: "m1", workflowId: "wf", depth: 1, startedAt: 1000 }),
				p: row({ id: "p", startedAt: 500 }),
				m2: row({ id: "m2", workflowId: "wf", depth: 1, startedAt: 2000 }),
				// Starts after the group's earliest member, so only startedAt order can put it last.
				p2: row({ id: "p2", startedAt: 4000 }),
			}),
		);
		// The group takes the place of its earliest member, so it interleaves with the agents by startedAt.
		expect(labels(nodes)).toEqual(["p", "workflow:wf", "p2"]);
		const group = nodes[1] as WorkflowNode;
		expect(group.rows.map((member) => member.id)).toEqual(["m1", "m2", "m3"]);
		expect((nodes[0] as AgentNode).children).toEqual([]); // m3 named p, and stayed in the group
	});

	// Same silent drop the orphan rule prevents, arriving by another route: a row that names itself.
	it("renders a row whose parentAgentId is its own id at top level", () => {
		const nodes = fleetGroups(
			snapshot({
				self: row({ id: "self", parentAgentId: "self", depth: 2, startedAt: 2000 }),
				other: row({ id: "other", startedAt: 1000 }),
			}),
		);
		expect(labels(nodes)).toEqual(["other", "self"]);
	});

	it("adds a member that arrives later to the same workflow node", () => {
		const nodes = fleetGroups(
			snapshot({
				m2: row({ id: "m2", workflowId: "wf", depth: 1, startedAt: 2000 }),
				m1: row({ id: "m1", workflowId: "wf", depth: 1, startedAt: 1000 }),
				m3: row({ id: "m3", workflowId: "wf", depth: 1, startedAt: 3000 }),
				m4: row({ id: "m4", workflowId: "wf", depth: 1, startedAt: 9000 }),
			}),
		);
		expect(labels(nodes)).toEqual(["workflow:wf"]);
		expect((nodes[0] as WorkflowNode).rows.map((member) => member.id)).toEqual(["m1", "m2", "m3", "m4"]);
	});

	// `parentAgentId` is an unvalidated wire string (`src/server/protocol.ts:539`), so a cycle is constructible.
	// Every node gets exactly one parent slot, so in a cycle every member's parent sits inside the cycle, no
	// member reaches the top level, and the render walk is never handed the cycle at all — it is dropped whole.
	// Pinned because the alternative failure mode is a browser hang, and because the "upgrade to a visited-set
	// walk up the chain" that `fleetGroups`' shortcut comment names would change this answer on purpose.
	it("drops a 2-cycle rather than walking it", () => {
		expect(
			fleetGroups(
				snapshot({ a: row({ id: "a", parentAgentId: "b", depth: 2 }), b: row({ id: "b", parentAgentId: "a", depth: 2 }) }),
			),
		).toEqual([]);
	});

	it("drops a 3-cycle rather than walking it, and drops nobody else with it", () => {
		expect(fleetGroups(snapshot(cycle))).toEqual([]);
		// A root outside the cycle still renders, and the cycle still contributes nothing to it.
		expect(labels(fleetGroups(snapshot({ ...cycle, p: row({ id: "p", startedAt: 1 }) })))).toEqual(["p"]);
	});
});

describe("fleetRowById", () => {
	// The agent chat's header names the agent it is showing (T53.1), so it needs one row out of a snapshot.
	it("finds a row by id wherever it sits in the tree", () => {
		const snap = snapshot({
			p: row({ id: "p", startedAt: 1000 }),
			child: row({ id: "child", parentAgentId: "p", depth: 2, startedAt: 2000 }),
		});
		expect(fleetRowById(snap, "p")?.id).toBe("p");
		expect(fleetRowById(snap, "child")?.id).toBe("child");
	});

	// The same truth `fleetGroups` walks by: the row's own `id`, not the record's key.
	it("reads the row's own id, not the record's key", () => {
		const snap: SubagentsSnapshot = { availability: "available", agents: { wrongKey: row({ id: "real" }) } };
		expect(fleetRowById(snap, "real")?.id).toBe("real");
		expect(fleetRowById(snap, "wrongKey")).toBeUndefined();
	});

	it("has nothing for an unknown id, or before a snapshot arrives", () => {
		expect(fleetRowById(snapshot({ a1: row() }), "nobody")).toBeUndefined();
		expect(fleetRowById(undefined, "a1")).toBeUndefined();
	});
});

describe("fleetRowText", () => {
	it("titles the row by its type, or subagent until an event names one", () => {
		expect(fleetRowText(row({ type: "researcher", description: "reads the repo" })).title).toBe("researcher · reads the repo");
		expect(fleetRowText(row({ type: "", description: "" })).title).toBe("subagent");
	});

	it("shows status and the elapsed time the row measured", () => {
		expect(fleetRowText(row({ status: "completed", durationMs: 2500 })).meta).toBe("completed · 2.5s");
		expect(fleetRowText(row({ status: "completed", startedAt: 1000, completedAt: 3500 })).meta).toBe("completed · 2.5s");
		// Real completed rows carry all three, and the stamps are when flypi noticed, not how long it ran
		// (`src/agent/fleet.ts:241` stamps `completedAt … ?? now`): the row's own measurement wins.
		expect(fleetRowText(row({ status: "completed", durationMs: 600, startedAt: 1000, completedAt: 9000 })).meta).toBe(
			"completed · 0.6s",
		);
	});

	it("prints interrupted, and no elapsed when the row timed neither way", () => {
		expect(fleetRowText(row({ status: "interrupted", startedAt: 1000 })).meta).toBe("interrupted");
		expect(fleetRowText(row({ status: "interrupted", completedAt: 3500 })).meta).toBe("interrupted");
	});

	it("shows model, thinking, tool uses and cost when the row carries them", () => {
		const text = fleetRowText(
			row({
				status: "completed",
				model: "lmstudio/qwen",
				thinking: "off",
				requestedThinking: "low",
				toolUses: 3,
				// pi's `Cost` object, which is what the wire actually carries (`protocol.ts:556` keeps `Usage`
				// verbatim; T46.5 live read `"cost":{"input":0,…,"total":0}` on all 12 rows).
				usage: { totalTokens: 8333, cost: { input: 0.007, output: 0.003, total: 0.01 } },
			}),
		);
		expect(text.meta).toBe("completed · lmstudio/qwen · low → off · 3 tool uses · $0.0100");
	});

	it("shows one thinking level when nothing was clamped, and none when either is absent", () => {
		expect(fleetRowText(row({ model: "a/b", thinking: "medium", requestedThinking: "medium" })).meta).toBe("running · a/b · medium");
		expect(fleetRowText(row({ model: "a/b", thinking: "medium" })).meta).toBe("running · a/b");
		expect(fleetRowText(row({ model: "a/b", requestedThinking: "medium" })).meta).toBe("running · a/b");
	});

	// T46.4 live row 3: a real completed child carried `cost: null`. T46.5 live: pi's `cost` is a **`Cost`
	// object** and every one of 12 rows reported `total: 0`. Both shapes mean "this route priced nothing"
	// (LM Studio, the free LAN model), and a column that printed either would say "$0.00" on every row.
	it("omits the cost unless the provider priced it", () => {
		expect(fleetRowText(row({ usage: { totalTokens: 8333, cost: null } })).meta).toBe("running");
		expect(fleetRowText(row()).meta).toBe("running");
		expect(fleetRowText(row({ usage: { totalTokens: 8000, cost: null } })).meta).toBe("running");
		// An unpriced `Cost` object is the shape this server sends: no segment, not `$0.0000`.
		expect(fleetRowText(row({ usage: { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } })).meta).toBe(
			"running",
		);
		// A price that is not a finite number is unpriced too: `costOf` passes a bare number straight through.
		expect(fleetRowText(row({ usage: { cost: Number.NaN } })).meta).toBe("running");
		expect(fleetRowText(row({ usage: { cost: Number.POSITIVE_INFINITY } })).meta).toBe("running");
		// The legacy form `src/shared/transcript.ts:211-214 costOf` also accepts: a bare number.
		expect(fleetRowText(row({ usage: { cost: 0.01 } })).meta).toBe("running · $0.0100");
	});

	// A priced `Cost` object is the case the wire sends and T46.5 live proved unreachable: the price lives at
	// `usage.cost.total`, and reading `usage.cost` as a number made every real row "unpriced".
	it("prices a completed row from the Cost object the wire carries", () => {
		expect(fleetRowText(row({ status: "completed", usage: { totalTokens: 8310, cost: { input: 0.002, output: 0.0011, total: 0.0031 } } })).meta).toBe(
			"completed · $0.0031",
		);
	});

	// T46.5 live refuted the `handle` discriminator: **0 of 12** real rows carried one, top-level included, so
	// keying this on `handle` told the operator that a plain top-level agent "cannot be steered or stopped".
	// What decides it is what the extension refuses: `rpc:steer`/`rpc:stop` work on a top-level agent and
	// reject an owned one (`$SA/docs/rpc.md:102` `assertOwned`; `$SA/src/agent-manager.ts:141-145`).
	it("names the unavailable controls exactly when a parent or a workflow owns the row", () => {
		// A top-level agent with no handle — the shape every real row had — is steerable and stoppable.
		expect(fleetRowText(row({ depth: 1 })).noControlReason).toBe("");
		expect(fleetRowText(row({ handle: "handle-1", depth: 1 })).noControlReason).toBe("");
		expect(fleetRowText(row({ parentAgentId: "p", depth: 2 })).noControlReason).toBe(noControl);
		// A workflow member runs at depth 1 and still answers to no host-side control.
		expect(fleetRowText(row({ workflowId: "wf", depth: 1 })).noControlReason).toBe(noControl);
	});

	// Plan decision 5: the same rows that cannot be steered are the rows that never persist a session
	// (`$SA/src/index.ts:521` is top-level-only), so the row says that instead of offering a click that leads
	// nowhere. It is the same tree rule, and `handle` is refuted above for the same reason.
	it("names the missing transcript exactly when a parent or a workflow owns the row", () => {
		expect(fleetRowText(row({ depth: 1 })).noTranscriptReason).toBe("");
		expect(fleetRowText(row({ handle: "general-purpose", depth: 1 })).noTranscriptReason).toBe("");
		expect(fleetRowText(row({ parentAgentId: "p", depth: 2 })).noTranscriptReason).toBe(noTranscript);
		expect(fleetRowText(row({ workflowId: "wf", depth: 1 })).noTranscriptReason).toBe(noTranscript);
	});
});

// What the panel may offer a click to. This is the one predicate that decides whether a row gets a button, so
// it is decided here, where every arm is a row of a table, rather than in markup.
describe("openable", () => {
	it("is true for a top-level agent and false for every row a parent or a workflow owns", () => {
		const table: [string, Partial<FleetRow>, boolean][] = [
			["top level, nothing else", { depth: 1 }, true],
			["top level with a handle", { depth: 1, handle: "general-purpose" }, true],
			["top level, completed", { depth: 1, status: "completed" }, true],
			["a nested child", { parentAgentId: "p", depth: 2 }, false],
			["a workflow member", { workflowId: "wf", depth: 1 }, false],
			// The wire declares the two as independent Optionals, so a row carrying both is constructible.
			["both at once", { parentAgentId: "p", workflowId: "wf", depth: 2 }, false],
		];
		for (const [what, over, expected] of table) expect(openable(row(over)), what).toBe(expected);
	});

	// The two refusals are the same fact about the tree — an owned child persists nothing and is reachable by
	// no host control — so they cannot be allowed to disagree about which row they describe.
	it("is the exact opposite of the row's no-control reason", () => {
		for (const over of [{ depth: 1 }, { handle: "h", depth: 1 }, { parentAgentId: "p", depth: 2 }, { workflowId: "wf" }, { parentAgentId: "p", workflowId: "wf" }]) {
			const r = row(over);
			expect(openable(r)).toBe(fleetRowText(r).noControlReason === "");
			expect(openable(r)).toBe(fleetRowText(r).noTranscriptReason === "");
		}
	});
});

// The one line the open transcript region says when it holds no entries: the wait, or which of four things
// went wrong. Composed here so the panel renders one string and the four arms are a table.
describe("transcriptLine", () => {
	const said = (text: string): RenderedMessage[] => [{ role: "assistant", blocks: [{ kind: "text", text }] }];
	const read = (over: Partial<FleetTranscriptRead> = {}): FleetTranscriptRead => ({
		open: true,
		loading: false,
		entries: [],
		...over,
	});

	it("says it is reading while the read is on its way", () => {
		expect(transcriptLine(read({ loading: true }))).toBe("reading this agent's transcript…");
		// The wait outranks a stale half-answer: an open row shows one line, not a transcript and a spinner.
		expect(transcriptLine(read({ loading: true, entries: said("older"), failure: "unreadable" }))).toBe(
			"reading this agent's transcript…",
		);
	});

	// Four outcomes, four sentences: "could not read it" and "there was nothing to read" are different facts
	// about the agent, and an operator who is told the wrong one looks in the wrong place.
	it("says each reason in its own words", () => {
		expect(transcriptLine(read({ failure: "unknown-agent" }))).toBe(
			"that agent is gone from this conversation — there is nothing left to read.",
		);
		expect(transcriptLine(read({ failure: "no-transcript" }))).toBe("this agent kept no transcript of its own.");
		expect(transcriptLine(read({ failure: "unreadable" }))).toBe("its transcript was kept but cannot be read.");
		expect(transcriptLine(read({ failure: "no-answer" }))).toBe("flypi did not answer — nothing is waiting for it any more.");
		// Distinct, so a test that asserts one cannot be satisfied by another.
		const lines = ["unknown-agent", "no-transcript", "unreadable", "no-answer"].map((reason) =>
			transcriptLine(read({ failure: reason as never })),
		);
		expect(new Set(lines).size).toBe(4);
		expect(new Set(lines.map((line) => line.length)).size).toBe(4);
	});

	it("says nothing when there are entries to show, and says so when there are none", () => {
		expect(transcriptLine(read({ entries: said("listed the files") }))).toBe("");
		expect(transcriptLine(read())).toBe("this transcript holds nothing.");
	});
});

/**
 * What one row's control says, in the order the operator needs it (T46.6.3).
 *
 * The five refusals are five sentences because they are five different facts about the host, and the pair the
 * operator cannot tell apart is the dangerous one: `no-answer` must never read as "it stopped" or as "it failed",
 * because a stop whose reply never arrived may have stopped the agent anyway. `owned` says the same thing the
 * row's own `NO_CONTROL` sentence says — a parent or a workflow owns it — so a row that offered a control and
 * then refused with a different story cannot exist.
 */
describe("controlLine", () => {
	const stopped = (settled: boolean) => controlLine({ phase: "done", verb: "stop", outcome: { ok: true, agentId: "a", settled } });
	const refused = (code: string, message = "") =>
		controlLine({ phase: "done", verb: "stop", outcome: { ok: false, agentId: "a", code: code as never, message } });

	it("says what it is doing while it is doing it, per verb", () => {
		expect(controlLine({ phase: "pending", verb: "stop" })).toBe("stopping this agent…");
		expect(controlLine({ phase: "pending", verb: "steer" })).toBe("sending to this agent…");
	});

	// `settled` is not a success flag: the stop was requested either way, and the bound passing first is its own
	// state — the agent is still unwinding, which is what the row's `settling` looks like from here.
	it("says a stop settled, and says one that has not as still unwinding", () => {
		expect(stopped(true)).toBe("stopped — only this agent; anything it spawned is still running.");
		expect(stopped(false)).toBe("stop requested — this agent is still unwinding; anything it spawned is still running.");
		expect(stopped(true)).not.toBe(stopped(false));
	});

	// A steer's success always carries `settled: false` (there is nothing to settle), so a message written off
	// `settled` alone would tell the operator their message is still unwinding.
	it("says a steer arrived, whatever its settle flag says", () => {
		expect(controlLine({ phase: "done", verb: "steer", outcome: { ok: true, agentId: "a", settled: false } })).toBe(
			"sent — this agent has your message.",
		);
	});

	// Five codes, five outcomes, and no two sentences interchangeable.
	it("says each refusal in its own words", () => {
		expect(refused("owned", "Agent is owned by another agent or workflow")).toBe(
			"the host will not touch it — a parent agent or a workflow owns this agent.",
		);
		expect(refused("not-found", "Agent not found")).toBe("that agent is gone from this conversation.");
		expect(refused("not-running", "Agent is not running")).toBe("that agent already finished.");
		expect(refused("bad-request", "Steer message must be a non-empty string")).toBe(
			"the host refused the request: Steer message must be a non-empty string",
		);
		expect(refused("no-answer")).toBe("the host answered nothing — the outcome is unknown, and this agent may have stopped anyway.");
		const lines = ["owned", "not-found", "not-running", "bad-request", "no-answer"].map((code) => refused(code, "x"));
		expect(new Set(lines).size).toBe(5);
	});

	// The `owned` refusal and the sentence on a row that offers no control are the same claim; if they drift, the
	// panel says one thing about a row and the host says another.
	it("tells an owned refusal the way the row's own sentence does", () => {
		const refusal = refused("owned");
		expect(refusal).toContain("workflow");
		expect(refusal).toContain("parent");
		expect(fleetRowText(row({ parentAgentId: "p" })).noControlReason).toContain("workflow");
	});

	// `bad-request` is the one refusal that quotes the host, and it is the only place its words appear; a mapped
	// refusal the page has no sentence for lands here, so the operator reads the reason rather than a guess.
	it("passes the host's own reason through on a bad request", () => {
		expect(refused("bad-request", "settleTimeoutMs must be a number of milliseconds")).toContain(
			"settleTimeoutMs must be a number of milliseconds",
		);
		// And an unmapped sentence is still shown, not swallowed.
		expect(refused("bad-request", "Agent not found or still running")).toContain("Agent not found or still running");
	});

	// The one sentence `no-answer` must never produce: a claim about the agent.
	it("never claims an outcome for a control that answered nothing", () => {
		const line = refused("no-answer");
		for (const claim of ["stopped.", "it failed", "could not stop", "did not stop"]) expect(line.toLowerCase()).not.toContain(claim);
		expect(line).toContain("unknown");
	});
});

describe("workflowLine", () => {
	// The group's line is the only place the member count is spelled out, and the panel asserts it whole
	// (`ui/fleet-panel.test.ts`): a plural that collapsed to always-`members` would say nothing on screen.
	it("counts the members it collected, one or many", () => {
		const group = (n: number): Extract<FleetNode, { kind: "workflow" }> => ({
			kind: "workflow",
			workflowId: "wf",
			rows: Array.from({ length: n }, (_, i) => row({ id: `m${i}` })),
		});
		expect(workflowLine(group(1))).toBe("workflow wf · 1 member");
		expect(workflowLine(group(2))).toBe("workflow wf · 2 members");
	});
});

describe("fleetNodeKey", () => {
	// The key the page keys a node by, so a frame that adds a row cannot rebuild it mid-read. An agent id and
	// a workflow id come from different namespaces, so a group is prefixed rather than trusted to differ: a
	// workflow whose id is `a` must not claim the row of the agent whose id is `a`.
	it("keys an agent by its id and keeps a workflow group out of its slot", () => {
		const nodes = fleetGroups(
			snapshot({ m1: row({ id: "m1", workflowId: "a", startedAt: 1 }), a: row({ id: "a", startedAt: 2 }) }),
		);
		nodes.map(fleetNodeKey);
		nodes.map(fleetNodeKey);
		expect(nodes.map(fleetNodeKey)).toEqual(["wf:a", "a"]);
	});
});

/**
 * The sidebar treeview (T52.1): the newest-first, capped window over what `fleetGroups` returned, and the two
 * strings a sidebar row carries. `fleetGroups` hands the list oldest-first, so "the latest five" is the tail
 * read from the other end — no new ordering rule, just the existing one reversed (T52 plan decision 4).
 */
describe("sidebarTree", () => {
	const agent = (id: string, children: FleetNode[] = []): AgentNode => ({
		kind: "agent",
		row: row({ id }),
		children,
	});

	it("is newest-first: the reversal of fleetGroups' oldest-first order", () => {
		const input = [agent("a"), agent("b"), agent("c")];
		const { nodes, older } = sidebarTree(input, SIDEBAR_FLEET_LIMIT);
		expect(labels(nodes)).toEqual(["c", "b", "a"]);
		expect(older).toBe(0);
		// The caller's array must survive untouched: sidebarTree reverses a copy, not the input in place.
		expect(labels(input)).toEqual(["a", "b", "c"]);
	});

	it("takes the limit from the front and counts the dropped tail as older", () => {
		const { nodes, older } = sidebarTree([agent("a"), agent("b"), agent("c"), agent("d")], 2);
		expect(labels(nodes)).toEqual(["d", "c"]);
		expect(older).toBe(2);
	});

	// The cap is on top-level nodes only: cutting a child from its parent is the one thing `fleetGroups`
	// went to some trouble to prevent, so a shown node brings ALL its children with it (decision 4).
	it("counts older in top-level nodes only, and a capped node's children all survive", () => {
		const parent = agent("p", [agent("c1"), agent("c2")]);
		const { nodes, older } = sidebarTree([parent, agent("x"), agent("y"), agent("z")], 2);
		expect(labels(nodes)).toEqual(["z", "y"]);
		expect(older).toBe(2);
		const shown = sidebarTree([agent("a"), parent], 1);
		expect(labels(shown.nodes)).toEqual(["p"]);
		const withParent = sidebarTree([agent("a"), parent], 2);
		expect(labels((withParent.nodes[0] as AgentNode).children)).toEqual(["c1", "c2"]);
	});

	it("drops nobody when the limit is larger than the list", () => {
		const { nodes, older } = sidebarTree([agent("a"), agent("b")], SIDEBAR_FLEET_LIMIT);
		expect(labels(nodes)).toEqual(["b", "a"]);
		expect(older).toBe(0);
	});

	it("has nothing to show for an empty list", () => {
		expect(sidebarTree([], SIDEBAR_FLEET_LIMIT)).toEqual({ nodes: [], older: 0 });
	});

	it("is capped at five, and that number belongs to the module, not a prop", () => {
		expect(SIDEBAR_FLEET_LIMIT).toBe(5);
	});
});

describe("sidebarRowText", () => {
	// The pairing exists so the two segments that fit 11 rem are covered once, in the module, instead of as
	// two branches in markup: the label is the row's title and the whole detail line is the row's tooltip.
	it("pairs the row's title with its full detail line", () => {
		const r = row({ type: "researcher", description: "reads the repo", status: "completed", durationMs: 2500 });
		const text = fleetRowText(r);
		expect(sidebarRowText(r)).toEqual({ label: text.title, hint: text.meta });
		expect(sidebarRowText(r).label).toBe("researcher · reads the repo");
		expect(sidebarRowText(r).hint).toBe("completed · 2.5s");
	});
});

describe("olderLine", () => {
	it("names the number of hidden nodes, one or many", () => {
		expect(olderLine(7)).toBe("show older · 7 more");
		expect(olderLine(1)).toBe("show older · 1 more");
	});
});

/**
 * The price line of one transcript entry (T46.6.5): the row's `priced()` rule and no other.
 *
 * The row above an open transcript prints no `$` for a zero (T46.5.5) while the entry under it printed
 * `$0.0000` (live L4), so the detail contradicted its own row one line apart. The two arms here are a price —
 * byte for byte what `formatUsage` says, which is the assertion that keeps the two from drifting — and no price,
 * the token segments with nothing dangling after them. `formatUsage` itself is **not** changed: a conversation
 * message that says `$0.0000` is that view's own decision.
 */
describe("transcriptUsageText", () => {
	const usage = (over: Partial<RenderedUsage> = {}): RenderedUsage => ({
		input: 1200,
		output: 34,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 1234,
		cost: 0,
		...over,
	});

	it("says nothing about money for a run the provider did not price", () => {
		expect(transcriptUsageText(usage())).toBe("1.2k in / 34 out");
		expect(transcriptUsageText(usage({ cacheRead: 4400 }))).toBe("1.2k in / 34 out / 4.4k cached");
		// A provider that reported no usage at all has no line, and an entry has no `usage` field to build one from.
		expect(transcriptUsageText(undefined)).toBeUndefined();
		// The same three "unpriced" shapes the row refuses, and for the same reason: a number that is not a
		// measurement is not a price the operator can act on.
		for (const cost of [0, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(transcriptUsageText(usage({ cost })), String(cost)).toBe("1.2k in / 34 out");
		}
	});

	it("says what a priced run cost, in the conversation's own words", () => {
		const priced = usage({ cost: 0.0234, cacheRead: 4400 });
		expect(transcriptUsageText(priced)).toBe(formatUsage(priced));
		expect(transcriptUsageText(priced)).toBe("1.2k in / 34 out / 4.4k cached · $0.0234");
	});
});
