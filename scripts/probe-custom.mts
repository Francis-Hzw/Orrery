/*
 * Does the `custom` provider actually reach a live endpoint, in both dialects?
 *
 * The registry tests prove the config is read and the right adapter is
 * constructed. They cannot prove the constructed adapter speaks to a real
 * service, which is the part that only shows up at 21:00 on a Tuesday: the
 * Anthropic client appends `/v1/messages` to the base, the OpenAI client appends
 * `/chat/completions`, and a mistake in either looks like the vendor being down.
 *
 * It runs the app's own code path - `readModelConfig` then the model factory - so
 * what is measured is what ships, not a hand-written fetch.
 *
 * Nothing here prints a key. The one variable it needs is the credential that is
 * already in `.env`.
 *
 * Usage: pnpm --filter @orrery/harness exec tsx ../../scripts/probe-custom.mts
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { readConfig } from "../packages/harness/src/config"
import { tryCreateHarness } from "../packages/harness/src/graph/bootstrap"
import { createAnswerModel, readModelConfig } from "../packages/harness/src/models/registry"
import { answerApproval } from "./probe-approval.mts"

// The dev harness loads .env itself; a bare script has to, and silently probing
// with no credential is how you end up "verifying" a 401.
for (const line of fs.readFileSync(path.join(import.meta.dirname, "..", ".env"), "utf8").split(/\r?\n/)) {
  const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim())
  if (match && process.env[match[1]] === undefined) process.env[match[1]] = match[2].trim()
}

const KEY = process.env.DEEPSEEK_API_KEY ?? ""
if (KEY.length === 0) {
  console.log("no DEEPSEEK_API_KEY in .env - nothing to probe")
  process.exit(1)
}

interface Case {
  name: string
  base: string
  protocol: string
  model: string
}

const cases: Case[] = [
  { name: "openai dialect", base: "https://api.deepseek.com/v1", protocol: "openai", model: "deepseek-v4-flash" },
  { name: "anthropic dialect", base: "https://api.deepseek.com/anthropic", protocol: "anthropic", model: "deepseek-v4-flash" },
  // The address shape the startup refusal exists for: the client appends
  // /v1/messages, so this asks for /v1/v1/messages.
  { name: "anthropic with a /v1 base", base: "https://api.deepseek.com/v1", protocol: "anthropic", model: "deepseek-v4-flash" },
]

for (const testCase of cases) {
  const env = {
    ORRERY_PROVIDER: "custom",
    ORRERY_CUSTOM_API_KEY: KEY,
    ORRERY_CUSTOM_BASE_URL: testCase.base,
    ORRERY_CUSTOM_PROTOCOL: testCase.protocol,
    ORRERY_MODEL: testCase.model,
    ORRERY_MODEL_TIMEOUT_MS: "20000",
    ORRERY_MODEL_MAX_RETRIES: "0",
  } as unknown as NodeJS.ProcessEnv

  let config
  try {
    config = readModelConfig(env)
  } catch (error) {
    console.log(`${testCase.name}: refused at startup => ${String(error).slice(0, 150)}`)
    continue
  }

  const built = config.protocol === "anthropic" ? "ChatAnthropic" : "ChatOpenAI"
  const started = Date.now()
  try {
    const answer = await createAnswerModel(config).invoke("Reply with exactly: OK")
    const text = typeof answer.content === "string" ? answer.content : JSON.stringify(answer.content)
    console.log(
      `${testCase.name}: ${built} ok in ${Date.now() - started}ms, reply=${JSON.stringify(text.slice(0, 24))} ` +
        `toolCalls=${((answer as { tool_calls?: unknown[] }).tool_calls ?? []).length}`,
    )
  } catch (error) {
    console.log(`${testCase.name}: ${built} FAILED after ${Date.now() - started}ms => ${String(error).slice(0, 200)}`)
  }
}

/*
 * Streaming is the other thing a constructed adapter can get wrong: the lead
 * subscribes to message chunks, so a dialect that answers but does not stream
 * would show an empty assistant bubble that fills in only at the end.
 */
const streamEnv = {
  ORRERY_PROVIDER: "custom",
  ORRERY_CUSTOM_API_KEY: KEY,
  ORRERY_CUSTOM_BASE_URL: "https://api.deepseek.com/anthropic",
  ORRERY_CUSTOM_PROTOCOL: "anthropic",
  ORRERY_MODEL: "deepseek-v4-flash",
} as unknown as NodeJS.ProcessEnv

try {
  const stream = await createAnswerModel(readModelConfig(streamEnv)).stream("Count from 1 to 5, separated by spaces.")
  let chunks = 0
  let chars = 0
  for await (const part of stream) {
    chunks += 1
    chars += typeof part.content === "string" ? part.content.length : 0
  }
  console.log(`anthropic streaming: ${chunks} chunks, ${chars} chars of string content`)
} catch (error) {
  console.log(`anthropic streaming FAILED => ${String(error).slice(0, 200)}`)
}

/*
 * The part above proves the adapter speaks to the gateway. It cannot prove the
 * lead turns those chunks into events, which is where the Anthropic dialect
 * differs: its working-out arrives as `content` blocks rather than as
 * `additional_kwargs.reasoning_content`, so the reasoning panel would sit empty
 * under a model that plainly did reason.
 *
 * So this boots the real runtime - the same `tryCreateHarness` the sidecar calls
 * - against a throwaway workspace and data directory, so no real history,
 * setting or repository is touched. `bootstrap` reads the model environment from
 * `process.env` and not from the object handed to `readConfig`, which is why the
 * fixture writes `process.env` the way the shell would.
 */
const fixtureWorkspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-custom-")))
process.env.ORRERY_PROVIDER = "custom"
process.env.ORRERY_CUSTOM_API_KEY = KEY
process.env.ORRERY_CUSTOM_BASE_URL = "https://api.deepseek.com/anthropic"
process.env.ORRERY_CUSTOM_PROTOCOL = "anthropic"
process.env.ORRERY_MODEL = "deepseek-v4-flash"
/*
 * Needed, and for the reason the flag exists: reached through the `custom`
 * profile the adapter has no published capability profile for this id, so the
 * lead is refused by name at startup. That refusal is correct behaviour and
 * `bootstrap` logs it - it is just not what this section is measuring, which is
 * whether the *chunks* become events. The flag says "this endpoint does take
 * tools"; it cannot promote a model the adapter measured as unable.
 */
process.env.ORRERY_MODEL_TOOL_CALLING = "1"
process.env.ORRERY_WORKSPACE = fixtureWorkspace
process.env.ORRERY_DATA_DIR = path.join(fixtureWorkspace, "data")
// The lead's tools are irrelevant to what is being measured, and a panel would
// add seats that say nothing about the dialect.
process.env.ORRERY_MOA = "0"

const { lead: runtime, messageLog } = tryCreateHarness(readConfig())

if (!runtime) {
  console.log("lead runtime unavailable - nothing to measure on the event path")
} else {
  const leadThreadId = `custom-anthropic-${Date.now()}`
  let reasoning = ""
  let answer = ""
  let reasoningAfterText = 0
  let toolCalls = 0

  for await (const event of runtime({
    threadId: leadThreadId,
    // Asked not to use tools because the thing under test is the answer stream,
    // and a run that wanders off editing fixture files would tell us nothing
    // more about it. Approvals are still answered by the shared probe policy.
    prompt: "9.11 和 9.9 哪个大？直接回答，不要使用任何工具。",
  })) {
    if (event.kind === "reasoning") {
      if (answer.length > 0) reasoningAfterText += 1
      reasoning += event.delta
    } else if (event.kind === "text") {
      answer += event.delta
    } else if (event.kind === "tool-call") {
      toolCalls += 1
    } else {
      const decision = answerApproval({ metadata: event.interrupt.metadata })
      console.log(`  [approval ${decision.outcome}]`)
    }
  }

  console.log(
    `lead events (anthropic): reasoning=${reasoning.length} chars, answer=${JSON.stringify(answer.trim().slice(0, 40))}, ` +
      `tool-calls=${toolCalls}, reasoning-after-text=${reasoningAfterText}`,
  )
  console.log(answer.length > 0 ? "  正文非空" : "  FAIL: 正文为空 - content block 里的 text 没被读出来")
  console.log(
    reasoning.length > 0
      ? `  思考头部: ${JSON.stringify(reasoning.slice(0, 48))}`
      : "  FAIL: 没有 thinking 块进 reasoning 通道 - 面板会是空的",
  )
  console.log(reasoningAfterText === 0 ? "  顺序正确: 思考全部在正文之前" : "  FAIL: 思考出现在正文之后")

  /*
   * The same turn read back off disk, because the live view and the replay are
   * two different readers of one stored value and they have to agree - which is
   * the property that made the block shapes worth handling in
   * `checkpointer.ts` and not only in the stream.
   */
  const stored = await messageLog(leadThreadId)
  const assistant = stored.find((entry) => entry.kind === "ai" && entry.text.length > 0)

  console.log(
    `replay from the checkpoint: text=${JSON.stringify((assistant?.text ?? "").slice(0, 40))}, ` +
      `reasoning=${assistant?.reasoning === undefined ? "ABSENT" : `${assistant.reasoning.length} chars`}`,
  )
  console.log(
    assistant === undefined
      ? "  FAIL: 回放里没有正文"
      : assistant.reasoning === undefined
        ? "  FAIL: 直播有思考、回放没有 - 两个读数不一致"
        : "  回放与直播一致",
  )
}
