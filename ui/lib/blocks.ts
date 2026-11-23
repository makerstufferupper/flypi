/**
 * Which blocks the conversation lays out (T46.6.2).
 *
 * The chat is what a transcript says; the activity panel is what it thought and which tools it called
 * (`ui/ActivityPanel.svelte`). So the message renderer takes the blocks that sentence is made of, and this is
 * the one place that decides which those are: thinking and tool blocks are filtered here rather than in each
 * caller, because the chat, the sidebar's peek and — since T46.6.2 — a subagent's own transcript
 * (`ui/ActivityPanel.svelte`'s fleet detail region) all have to agree about what "what it said" means.
 *
 * Pure, so a test can pin the rule without mounting a component.
 */
import type { RenderedBlock } from "../../src/shared/transcript.ts";

/** The blocks the conversation shows: what was spoken, and the images that came with it. */
export function spoken(blocks: RenderedBlock[]): RenderedBlock[] {
	return blocks.filter((block) => block.kind === "text" || block.kind === "image");
}
