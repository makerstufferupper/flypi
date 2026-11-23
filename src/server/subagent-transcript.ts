/**
 * T46.6.1 — read **one subagent's own transcript** for the drilldown
 * (`.scratch/plans/t46-6-plan.md` decisions 2, 3, 4).
 *
 * One function, and it does the last two steps of the read: open a session file the *server* resolved, and
 * return its messages in the shape the page already renders, with this process's vault values replaced. Which
 * file, and whether there is one at all, is `src/server/session-registry.ts`'s decision (agent id → fleet row →
 * `sessionFile`); this module never sees a conversation, an agent id or a request, so it cannot act on a path
 * somebody sent.
 *
 * Three things about this module are load-bearing, and each has a test in
 * `tests/server/subagent-transcript.test.ts`.
 *
 * **The shape is the page's.** `renderMessage()` (`src/shared/transcript.ts`) is the one message mapper — the
 * live stream, the reopened conversation (`seedHistory` seeds `message_end` events, and the page folds them
 * through `applyEvent` → `renderMessage`) and `scripts/smoke.mjs` all go through it. So this returns
 * `RenderedMessage[]` and the drilldown needs no second renderer. What the fold does that a flat read cannot is
 * attach tool results to tool cards; here each result is its own entry, which a read-only list renders as it
 * already renders a replay gap (`applyEvent`'s own comment: a tool result with no card "stays a message of its
 * own").
 *
 * **The two roles the page hides stay hidden.** A persisted child transcript carries the child's
 * `role: "system"` prompt as a message entry (verified against a real 0.26.2 child session file), and
 * `applyEvent` refuses both that and `role: "custom"` — the system prompt is not something anyone said and a
 * custom message is context the model was handed, not an answer it gave. Returning them here would put text on
 * the drilldown that the chat itself never shows.
 *
 * **Redaction happens here, not on ingest.** `redactSecrets` normally runs at `src/agent/turn.ts:81`, on the way
 * *in*, on events of a turn flypi drove. A child run is driven by `@tintinweb/pi-subagents` in its own session:
 * nothing here drove it, so its `.jsonl` is plaintext that never met the redactor — which is why the fleet's own
 * read redacts at the exit too (`redactedRow`, `src/agent/fleet.ts`). Like that function, this one is only as
 * strong as the vault: `redactSecrets` is the identity in a process that never opened one
 * (`src/secrets/redact.ts:121-125`), and `openSecretVault` is the only wiring site in this tree.
 */
import { readFileSync } from "node:fs";
import { parseSessionEntries, type SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { redactSecrets } from "../secrets/redact.ts";
import { renderMessage, type FlypiMessage, type RenderedMessage } from "../shared/transcript.ts";

/**
 * The roles `applyEvent` keeps out of a transcript (`src/shared/transcript.ts`), and so the page out of the
 * chat: the system prompt and the recalled-memory block.
 */
const HIDDEN_ROLES: ReadonlySet<string> = new Set(["system", "custom"]);

/**
 * Every string inside a JSON-shaped value through `redactSecrets`, structure and keys left alone.
 *
 * Walked rather than done to the serialised entry because `redactSecrets` matches literal substrings
 * (`src/secrets/redact.ts:113` builds a regex of the values): a value containing `"` or `\` or a newline is
 * escaped inside JSON, so one redaction pass over the whole line would miss exactly the credentials whose
 * alphabet needs escaping. Walked rather than done per rendered block because the text a child wrote is not
 * only in the blocks the mapper keeps: tool-call `arguments` are arbitrary nested JSON, and
 * `renderMessage`'s own error path renders `errorMessage`, which is a field of the message rather than a block.
 *
 * Keys are not redacted — a credential used as a *key name* stays, which is the same boundary `redactedRow`
 * draws for the row fields that are identifiers (`src/agent/fleet.ts`: "a vault value that lands in one of
 * those fields goes out verbatim"), and here it is rarer still: model-authored JSON keys are argument names.
 */
function redactStrings(value: unknown): unknown {
	if (typeof value === "string") return redactSecrets(value);
	if (Array.isArray(value)) return value.map(redactStrings);
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, nested]) => [key, redactStrings(nested)]));
	}
	return value;
}

/**
 * The child's persisted messages, redacted and rendered — in file order, which is the branch it ran.
 *
 * `parseSessionEntries` is pi's own line reader (it skips a malformed line rather than throwing, which is how
 * pi reads its own sessions), and `SessionManager.open` is deliberately **not** used: opening a session can
 * rewrite the file to migrate it to the current session version, and reading a transcript must not touch it.
 *
 * Throws for anything that is not an openable pi session — no file, no permission, no `session` header — and
 * `src/server/session-registry.ts` turns that into the `unreadable` reason. The read is bounded before it gets
 * here: the caller has already refused a path outside flypi's own tree.
 */
export function readSubagentTranscript(sessionFile: string): RenderedMessage[] {
	const entries = parseSessionEntries(readFileSync(sessionFile, "utf8"));
	// Every pi session starts with its header line. Its absence is "this is not a transcript", which the page
	// has to be able to tell apart from a transcript that says nothing.
	if (entries[0]?.type !== "session") throw new Error(`${sessionFile} is not a pi session file`);
	return entries
		.filter((entry): entry is SessionMessageEntry => entry.type === "message")
		.map((entry) => renderMessage(redactStrings(entry.message) as FlypiMessage))
		.filter((message) => !HIDDEN_ROLES.has(message.role));
}
