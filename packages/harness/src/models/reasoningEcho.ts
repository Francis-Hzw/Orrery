/**
 * The one field DeepSeek's thinking mode asks for and langchain-openai never sends.
 *
 * Measured, not assumed (2026-11-24, `scripts/probe-p400-capture.mts` plus an offline
 * bisect of the captured request):
 *
 * - a request whose assistant message carries `content` but no `reasoning_content` is
 *   refused with `400 The reasoning_content in the thinking mode must be passed back`;
 * - the same body is accepted as soon as the field is present, and **an empty string is
 *   enough** - so nothing has to be remembered or reconstructed;
 * - an unrelated extra field does not help, which rules out "the endpoint tolerates extra
 *   keys" and pins the requirement to this one field;
 * - `additional_kwargs` is copied by the library for `refusal`, `function_call`,
 *   `tool_calls` and `audio` only, and both serialisation paths drop `reasoning_content`,
 *   so there is no supported message-level hook. The transport is the only place where the
 *   payload and the decision meet.
 *
 * The rewrite is content-independent and additive: a field that is already there is left
 * alone, so if the library learns to echo the real text this becomes a no-op without
 * needing to be removed.
 */
type FetchLike = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => ReturnType<typeof fetch>

function echoAssistant(messages: readonly unknown[]): { changed: number; messages: unknown[] } {
  let changed = 0

  const rewritten = messages.map((raw) => {
    const message = raw as Record<string, unknown>
    if (message?.role !== "assistant" || typeof message.reasoning_content === "string") return raw
    // A tool-call turn is not what the endpoint complains about (measured: those were
    // accepted with the field missing), and leaving it alone keeps the patch to the shape
    // that was actually observed rather than to a theory about thinking mode.
    if (typeof message.content !== "string" || message.content.length === 0) return raw

    changed += 1

    return { ...message, reasoning_content: "" }
  })

  return { changed, messages: rewritten }
}

/** The payload with the missing field added, or the same object when nothing needed it. */
export function echoReasoningFields(parsed: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(parsed.messages)) return parsed

  const { changed, messages } = echoAssistant(parsed.messages)

  return changed === 0 ? parsed : { ...parsed, messages }
}

/**
 * Wraps the client's `fetch` so outgoing chat requests carry the field.
 *
 * Anything that is not a chat-completions body passes through untouched, including a body
 * that is not a string (the files API sends FormData) and one that fails to parse: a
 * transport patch that swallows requests it does not understand would be worse than the
 * bug it fixes.
 */
export function withReasoningEcho(inner: FetchLike): FetchLike {
  return (input, init) => {
    // Cheap gate first: the string search costs nothing and a non-chat body never reaches
    // the parse below.
    if (typeof init?.body !== "string" || !init.body.includes('"messages"')) return inner(input, init)

    let parsed: unknown
    try {
      parsed = JSON.parse(init.body)
    } catch {
      return inner(input, init)
    }

    if (typeof parsed !== "object" || parsed === null) return inner(input, init)

    const rewritten = echoReasoningFields(parsed as Record<string, unknown>)
    if (rewritten === parsed) return inner(input, init)

    return inner(input, { ...init, body: JSON.stringify(rewritten) })
  }
}
