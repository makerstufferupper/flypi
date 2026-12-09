<script lang="ts">
	import { loadTreeOpen, saveTreeOpen } from "./lib/panels.ts";
	import { fleetNodeKey, olderLine, openable, sidebarRowText, sidebarTree, workflowLine, SIDEBAR_FLEET_LIMIT, type FleetNode } from "./lib/fleet-view.ts";
	import type { FleetRow } from "../src/server/protocol.ts";

	// `nodes` and a callback — no `app`, no socket (T52 plan decision 1, T53 keeps it): a pure render of what
	// `fleetGroups` already produced, so this component and its test stay separately coverable.
	let { nodes, onopen }: { nodes: FleetNode[]; onopen: (agentId: string) => void } = $props();

	// The "show older" window (decision 4): five at a time, walking back — pressing widens it by one window
	// and `sidebarTree` recomputes what is left over, so there is no one-shot "show all".
	let shown = $state(SIDEBAR_FLEET_LIMIT);
	const windowed = $derived(sidebarTree(nodes, shown));

	// Read once per mount: the remembered state is the state this conversation's tree starts from.
	let open = $state(loadTreeOpen());

	function onToggle(event: Event): void {
		open = (event.currentTarget as HTMLDetailsElement).open;
		saveTreeOpen(open);
	}
</script>

<!-- Decision 6: nothing renders when the tree is empty — no header, no paragraph. -->
{#if nodes.length}
	<details class="fleet-tree" data-role="sidebar-fleet" {open} ontoggle={onToggle}>
		<summary>Subagents · {nodes.length}</summary>
		<!-- Decision 7: plain nested `<ul>`s, not `role="tree"` — the rows are not activatable, so the ARIA tree
		     machinery would be a promise this list cannot keep. One `aria-label` says what the list is. -->
		<ul class="agents" aria-label="Subagents">
			<!-- Keyed on the node's own identity: a later frame can sort a new node in front of an opened
			     group and by index that closes it. -->
			{#each windowed.nodes as node (fleetNodeKey(node))}
				{@render nodeItem(node)}
			{/each}
		</ul>
		{#if windowed.older > 0}
			<button type="button" data-role="show-older" onclick={() => (shown += SIDEBAR_FLEET_LIMIT)}>{olderLine(windowed.older)}</button>
		{/if}
	</details>
{/if}

{#snippet nodeItem(node: FleetNode)}
	{#if node.kind === "workflow"}
		<!-- Decision 5: a workflow group keeps its own `<details>`, collapsed by default — up to sixteen rows
		     inside a list already capped at five. Its line is `workflowLine`, `ui/lib/fleet-view.ts`'s. -->
		<li class="workflow" data-workflow={node.workflowId}>
			<details>
				<summary>{workflowLine(node)}</summary>
				<ul class="agents">
					{#each node.rows as member}
						{@render row(member, [])}
					{/each}
				</ul>
			</details>
		</li>
	{:else}
		{@render row(node.row, node.children)}
	{/if}
{/snippet}

{#snippet row(r: FleetRow, children: FleetNode[])}
	{@const text = sidebarRowText(r)}
	<!-- T53 decision 8: the label is a button — the keyboard route and the accessible name come free, and
	     pressing it opens the agent's chat. Still no controls here (T52 decision 2): no input, no steer or
	     stop. The button sits inside the `<li>` and never wraps the children, so the tree's own `<details>`
	     headers and "show older" stay outside it. The gate is `openable(row)`, the old panel's rule
	     (T46.6.2 decision 5): a nested or workflow-owned child keeps no session of its own, so its row stays
	     the plain line it always was — no button, no `onopen`. -->
	<li data-agent={r.id} data-status={r.status} title={text.hint}>
		{#if openable(r)}
			<button type="button" onclick={() => onopen(r.id)}>{text.label}</button>
		{:else}
			{text.label}
		{/if}
		{#if children.length}
			<!-- The cap counts top-level nodes only: a shown node brings all its children, nested one list down. -->
			<ul class="agents">
				{#each children as child (fleetNodeKey(child))}
					{@render nodeItem(child)}
				{/each}
			</ul>
		{/if}
	</li>
{/snippet}