<script lang="ts">
	/**
	 * One transcript message, as the conversation lays it out: who spoke, what the answer cost, and the blocks
	 * the chat shows (`ui/lib/blocks.ts`).
	 *
	 * This is the page's only message layout. It was the markup inside `ui/Chat.svelte` until T46.6.2 needed it
	 * a second time — a subagent's own transcript, which `subagentTranscript` hands back as `RenderedMessage[]`
	 * (`src/server/protocol.ts:631`, the mapper's own output) precisely so the drilldown could reuse this rather
	 * than invent a second set of rules about what a message renders as. It draws no `<li>`: the caller owns the
	 * list item, because only the caller knows whether the message is a live turn or one read off a file.
	 */
	import type { RenderedMessage } from "../src/shared/transcript.ts";
	import { formatUsage } from "../src/shared/transcript.ts";
	import { renderMarkdown } from "../src/shared/markdown.ts";
	import { spoken } from "./lib/blocks.ts";

	/**
	 * `usageText` overrides the price line, and nothing else. There for one caller: the fleet's transcript, which
	 * prices a zero the way the row above it does — no `$` at all (`transcriptUsageText`,
	 * `ui/lib/fleet-view.ts`) — while the conversation keeps `formatUsage`'s always-priced line. The default is
	 * `formatUsage`, so every other message on the page is unaffected.
	 */
	let { message, usageText }: { message: RenderedMessage; usageText?: string } = $props();
</script>

<span class="role">{message.role}</span>
{#if message.usage}
	<span class="usage" data-role="usage">{usageText ?? formatUsage(message.usage)}</span>
{/if}
{#each spoken(message.blocks) as block}
	{#if block.kind === "text"}
		<div class="markdown">{@html renderMarkdown(block.text)}</div>
	{:else if block.kind === "image"}
		<img class="attachment-image" src={`data:${block.mimeType};base64,${block.data}`} alt="attachment" loading="lazy" />
	{/if}
{/each}
