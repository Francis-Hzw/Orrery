/**
 * Reading a message `content` value that is not a plain string.
 *
 * A model that speaks the Anthropic dialect puts both halves of its answer in
 * the content, as blocks: `[{type:"thinking",...}, {type:"text",...}]`. The
 * OpenAI-compatible vendors put the working-out in `additional_kwargs` instead
 * and leave the content a string. Both are true of the same *question*, so every
 * consumer that reads one shape has to read the other or quietly lose half a
 * turn - and "lost half a turn" here means an answer that is not on screen while
 * the model says it answered.
 *
 * Measured rather than inferred, on this machine, through the real lead with its
 * tools bound (`scripts/probe-custom.mts`): **with tools bound the text arrives
 * as `type:"text"` blocks, not as string chunks** - 29 text blocks and 36
 * characters on the string channel: 0. A bare `model.stream()` without tools
 * tells you the opposite (there the answer does come through as strings), which
 * is why this file exists and why the claim above is written where someone will
 * read it before choosing a shape to match on.
 */

/** Which kind of content block to collect. */
export type ContentBlockKind = "text" | "thinking"

/**
 * The given kind's text, joined from a message content value.
 *
 * A plain string is text and nothing else - so a chunk cannot be handed to both
 * channels, which is the property the lead's ordering depends on. `redacted_thinking`
 * is not collected under any kind: its payload is opaque base64 in `data`, and
 * putting that beneath a 「思考过程」 header would look like reasoning while being
 * a signature nobody can read.
 */
export function blocksText(content: unknown, kind: ContentBlockKind): string {
  if (typeof content === "string") return kind === "text" ? content : ""
  if (!Array.isArray(content)) return ""

  return content
    .map((part) => {
      if (typeof part === "string") return kind === "text" ? part : ""

      const block = part as { type?: unknown; text?: unknown; thinking?: unknown } | null
      if (block?.type !== kind) return ""

      return typeof block[kind] === "string" ? (block[kind] as string) : ""
    })
    .join("")
}
