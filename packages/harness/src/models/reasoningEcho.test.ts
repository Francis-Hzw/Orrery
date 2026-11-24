import { describe, expect, it } from "vitest"
import { echoReasoningFields, withReasoningEcho } from "./reasoningEcho"

/**
 * The transport patch for DeepSeek's `reasoning_content` requirement.
 *
 * The behaviour being pinned was measured against the live endpoint (see
 * `scripts/probe-p400-capture.mts` and the bisect note in `reasoningEcho.ts`); what is
 * tested here is that the patch does exactly that and nothing more, because a wrapper on
 * the network path can break every provider if it is loose.
 */

const body = (messages: unknown[]) => JSON.stringify({ model: "deepseek-v4-flash", messages, max_tokens: 8 })

function captured(bodyOf: string | undefined) {
  const seen: Array<{ input: unknown; init?: RequestInit }> = []
  const fake = ((input: unknown, init?: RequestInit) => {
    seen.push({ input, init })

    return Promise.resolve(new Response("{}", { status: 200 }))
  }) as unknown as typeof fetch

  return { seen, wrapped: withReasoningEcho(fake), bodyOf }
}

describe("echoReasoningFields", () => {
  it("adds the field to an assistant answer that lacks it", () => {
    const result = echoReasoningFields({
      messages: [
        { role: "system", content: "提示" },
        { role: "user", content: "问题" },
        { role: "assistant", content: "回答" },
      ],
    }) as { messages: Array<Record<string, unknown>> }

    expect(result.messages[2]).toMatchObject({ role: "assistant", content: "回答", reasoning_content: "" })
  })

  it("leaves a turn that already carries one alone", () => {
    const original = { role: "assistant", content: "回答", reasoning_content: "真思考内容" }
    const result = echoReasoningFields({ messages: [original] }) as { messages: unknown[] }

    expect(result.messages[0]).toBe(original)
  })

  it("does not touch a tool-call turn, a tool result, or the user and system roles", () => {
    const result = echoReasoningFields({
      messages: [
        { role: "system", content: "提示" },
        { role: "assistant", content: "", tool_calls: [{ id: "c1" }] },
        { role: "tool", tool_call_id: "c1", content: "结果" },
        { role: "user", content: "问题" },
      ],
    })

    // Identity is the assertion: nothing was rebuilt, so nothing could have changed.
    expect(result).not.toBe(undefined)
    expect((result as { messages: unknown[] }).messages).toEqual([
      { role: "system", content: "提示" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1" }] },
      { role: "tool", tool_call_id: "c1", content: "结果" },
      { role: "user", content: "问题" },
    ])
  })

  it("returns the same object when there is nothing to add", () => {
    const parsed = { messages: [{ role: "user", content: "x" }] }

    expect(echoReasoningFields(parsed)).toBe(parsed)
  })

  it("survives a payload without a messages array", () => {
    const parsed = { model: "m" }

    expect(echoReasoningFields(parsed)).toBe(parsed)
  })
})

describe("withReasoningEcho", () => {
  it("rewrites only the chat body, and keeps the rest of the request intact", async () => {
    const { seen, wrapped } = captured(undefined)

    await wrapped("https://api.deepseek.com/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer x" },
      body: body([
        { role: "user", content: "问题" },
        { role: "assistant", content: "回答" },
        { role: "user", content: "再来" },
      ]),
    })

    expect(seen).toHaveLength(1)
    const sent = JSON.parse(seen[0]!.init!.body as string) as {
      model?: string
      messages: Array<Record<string, unknown>>
    }
    expect(sent.messages[1]).toMatchObject({ reasoning_content: "" })
    // The model and the trailing user turn are unchanged - the patch is additive only.
    expect(sent.model).toBe("deepseek-v4-flash")
    expect(sent.messages[2]).toEqual({ role: "user", content: "再来" })
    expect(seen[0]!.init!.headers).toEqual({ authorization: "Bearer x" })
  })

  it("passes a body it cannot read straight through", async () => {
    const { seen, wrapped } = captured(undefined)
    const notJson = '{"messages": [ broken'

    await wrapped("https://api.deepseek.com/chat/completions", { method: "POST", body: notJson })

    expect(seen[0]!.init!.body).toBe(notJson)
  })

  it("passes a non-string body through, which is what the files API sends", async () => {
    const { seen, wrapped } = captured(undefined)
    const form = new FormData()
    form.append("purpose", "classify")

    await wrapped("https://api.deepseek.com/v1/files", { method: "POST", body: form })

    expect(seen[0]!.init!.body).toBe(form)
  })

  it("leaves a request with nothing to add byte-identical", async () => {
    const { seen, wrapped } = captured(undefined)
    const original = body([{ role: "user", content: "问题" }])

    await wrapped("https://api.deepseek.com/chat/completions", { method: "POST", body: original })

    expect(seen[0]!.init!.body).toBe(original)
  })

  it("returns whatever the inner fetch returned, unchanged", async () => {
    const marker = new Response("payload", { status: 418 })
    const wrapped = withReasoningEcho((() => Promise.resolve(marker)) as unknown as typeof fetch)

    const response = await wrapped("https://api.deepseek.com/chat/completions", { method: "POST", body: body([{ role: "assistant", content: "x" }]) })

    expect(response).toBe(marker)
    expect(response.status).toBe(418)
  })
})
