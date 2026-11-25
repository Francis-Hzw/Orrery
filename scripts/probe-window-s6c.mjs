/*
 * S6c: look at the packaged app in its own window, over CDP.
 *
 * Unit tests can prove a row's payload; nothing here in this repo can prove the webview
 * renders it. The dev build cannot answer the question either - the team editor, the
 * approval card and the board rows are all disabled without the Tauri IPC - so the only
 * honest check is the packaged exe with `--remote-debugging-port`, which is what §12/§16
 * have been saying about S6c all along.
 *
 * Three phases, because the expensive one should only run once the DOM queries are known to
 * work against the real page:
 *
 *   node scripts/probe-window-s6c.mjs          phase 1: window, settings, team editor
 *   node scripts/probe-window-s6c.mjs --run    phase 2: also drive a real run and look for
 *                                               the board row, the approval card and the
 *                                               re-check row (spends model calls)
 *                                   phase 3: reload the window, reopen the conversation and
 *                                               check the two rows come back from storage
 *   node scripts/probe-window-s6c.mjs --run --direct
 *                                              phase 2 with the short prompt that does not
 *                                              delegate - reaches the gate but never an
 *                                              expert-side card
 *   node scripts/probe-window-s6c.mjs --run --no-replay
 *                                              stop after the live run
 *
 * The default prompt delegates on purpose: one run then produces both observations the
 * packaged window had not given yet - a card raised *inside* an expert (the `来自专家`
 * line) and the re-check row that follows the gate. The approval card's own text is
 * captured before clicking 允许, because answering it is what makes it disappear.
 *
 * What it writes: screenshots and a JSON report under `%TEMP%/orrery-s6c/`. Nothing in the
 * repository. Keys are read from the repo's `.env` and never printed; the app's settings
 * file is created pointing at a scratch workspace, and deleted again at the end, so the run
 * cannot touch a real project.
 */
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const ROOT = "D:/Program/Orrery"
const OUT = path.join(fs.realpathSync(os.tmpdir()), "orrery-s6c")
const PORT = 9333
const withRun = process.argv.includes("--run")
// `--direct` keeps the short prompt that does not delegate. The default prompt delegates,
// because one delegation run is what produces BOTH observations still missing from the
// window: the approval card raised inside an expert (the `来自专家` line) and the re-check
// row that follows the gate.
const direct = process.argv.includes("--direct")
// `--no-replay` stops after the live run. Reopening costs no model calls, so it runs by
// default; switching it off is for when the live half is what changed.
const skipReplay = process.argv.includes("--no-replay")
// `--replay-only` spends no model calls: it drives phase 3 against the newest conversation
// already in the store. Replay needs no fresh run to be judged, and paying for one to find
// a bug in a wait loop is how this phase burned three runs.
const replayOnly = process.argv.includes("--replay-only")

fs.rmSync(OUT, { recursive: true, force: true })
fs.mkdirSync(OUT, { recursive: true })

const workspace = path.join(OUT, "ws")
fs.mkdirSync(path.join(workspace, "src"), { recursive: true })
fs.writeFileSync(path.join(workspace, "src", "a.ts"), "第 1 行：模块说明\nconst re = /a.b/\n第 3 行：使用处\n", "utf8")

const report = { steps: [], found: {}, errors: [] }
const note = (label, detail = "") => {
  report.steps.push(`${label}${detail ? `: ${detail}` : ""}`)
  console.log(`${label}${detail ? `: ${detail}` : ""}`)
}

function findExe() {
  const dir = path.join(ROOT, "apps/desktop/src-tauri/target/release")
  const candidates = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".exe")) : []
  const wanted = candidates.find((name) => /orrery/i.test(name) && !/uninst/i.test(name))
  if (wanted === undefined) throw new Error(`找不到打包 exe（release 目录里有: ${candidates.join(", ") || "无"}）`)

  return path.join(dir, wanted)
}

/**
 * The app's own data directory.
 *
 * The first draft preferred LOCALAPPDATA because it existed (it holds `EBWebView`), and
 * the app then read Roaming and reported its default workspace - so the scratch pointer
 * silently did nothing. Decided by which directory holds the app's own state instead.
 */
function appDataDir() {
  const roaming = path.join(process.env.APPDATA ?? "", "app.orrery.desktop")
  const local = path.join(process.env.LOCALAPPDATA ?? "", "app.orrery.desktop")
  const holdsState = (dir) => dir.length > 0 && fs.existsSync(path.join(dir, "workspace"))

  if (holdsState(roaming)) return roaming
  if (holdsState(local)) return local

  return roaming
}

/** Point the app at a scratch workspace and give it the keys, without echoing them. */
function writeSettings() {
  const env = Object.fromEntries(
    fs
      .readFileSync(path.join(ROOT, ".env"), "utf8")
      .split(/\r?\n/)
      .filter((line) => /^[A-Z0-9_]+=/.test(line))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1).trim()]),
  )
  const dir = appDataDir()
  fs.mkdirSync(dir, { recursive: true })
  /*
   * `team.json` lives in the sidecar's data directory, which the shell sets to
   * `<app data>/harness` - not next to settings.json. The first draft wrote it beside
   * settings and the panel then showed the built-in defaults with collaboration off, so
   * the lead had no `delegate` at all and the run measured nothing.
   */
  const dataDir = path.join(dir, "harness")
  fs.mkdirSync(dataDir, { recursive: true })
  const file = path.join(dir, "settings.json")
  const teamFile = path.join(dataDir, "team.json")
  const existed = fs.existsSync(file) && fs.existsSync(teamFile)

  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        workspace: workspace.replace(/\\/g, "/"),
        env: {
          DEEPSEEK_API_KEY: env.DEEPSEEK_API_KEY,
          ORRERY_PROVIDER: "deepseek",
          ORRERY_MODEL: "deepseek-v4-flash",
          ORRERY_MOA: "0",
          ORRERY_MODEL_TOOL_CALLING: "1",
        },
      },
      null,
      2,
    ),
    "utf8",
  )
  // A team with the reviewer enabled: without `beforeDelivery` there is no gate to look at.
  fs.writeFileSync(
    teamFile,
    JSON.stringify(
      {
        version: 1,
        enabled: true,
        lead: { id: "helios", label: "Helios", model: null },
        experts: [
          {
            // Shell-capable, so a gated tool call comes from an expert and the approval
            // card has to show `来自专家：terra` - the field the unit tests can only see.
            id: "terra",
            label: "Terra",
            persona: "你是实现者。按简报执行，改完报告改了什么。",
            model: { provider: "deepseek", model: "deepseek-v4-flash" },
            capabilities: ["read_file", "write_file", "shell"],
            triggers: { onDemand: true, beforeDelivery: false },
            enabled: true,
          },
          {
            id: "saturn",
            label: "Saturn",
            persona: "你是交付前审查者。只读文件并指出具体行的具体问题。",
            model: { provider: "deepseek", model: "deepseek-v4-flash" },
            capabilities: ["read_file", "report_findings"],
            triggers: { onDemand: false, beforeDelivery: true },
            enabled: true,
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  )

  return { file, existed, dir }
}

const settings = writeSettings()
note("设置已指向临时工作区", workspace.replace(/\\/g, "/"))

const exe = findExe()
note("exe", exe)

const child = spawn(exe, [], {
  detached: false,
  stdio: "ignore",
  env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` },
})

let ws = null
let cdpId = 0
const pending = new Map()

/** One handler, one dispatcher: it was written twice in an earlier draft, and the second
 *  assignment silently replaced the first - which is the same class of bug the gate had
 *  with the shell's backslash eating a comparison. */
function attachMessageHandler() {
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data)
    if (message.id === undefined || !pending.has(message.id)) return
    const waiter = pending.get(message.id)
    pending.delete(message.id)
    if (message.error !== undefined) waiter.reject(new Error(JSON.stringify(message.error).slice(0, 200)))
    else waiter.resolve(message.result)
  }
}

async function cdp(method, params = {}) {
  const id = (cdpId += 1)
  ws.send(JSON.stringify({ id, method, params }))

  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id)
        reject(new Error(`${method} 超时`))
      }
    }, 30000)
  })
}

let evaluateSeq = 0
async function evaluate(expression) {
  // Every expression that goes to the page is kept, so a page-side SyntaxError can be
  // diffed against what this file *meant* to send - they diverged more than once.
  evaluateSeq += 1
  try { fs.writeFileSync(path.join(OUT, `expr-${evaluateSeq}.js`), expression, "utf8") } catch { /* best effort */ }
  const result = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
  if (result.exceptionDetails !== undefined) {
    console.error("EVAL-FAIL expression: " + expression.slice(0, 600))
    console.error("EVAL-FAIL details: " + JSON.stringify(result.exceptionDetails).slice(0, 900))
    throw new Error("页面脚本异常（详见上方 EVAL-FAIL）")
  }

  return result.result?.value
}

async function shot(name) {
  const image = await cdp("Page.captureScreenshot", { format: "png" })
  fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(image.data, "base64"))
  note("截图", `${name}.png`)
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForDebugger() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/list`)
      const pages = await response.json()
      const page = pages.find((entry) => entry.type === "page" && /tauri|localhost|file:/.test(entry.url ?? ""))
      if (page?.webSocketDebuggerUrl !== undefined) return page
    } catch {
      /* the port is not up yet */
    }
    await wait(1000)
  }

  throw new Error("9222/9333 上没有等到页面：CDP 没起来")
}

async function main() {
  const page = await waitForDebugger()
  note("页面", page.url)

  ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = () => reject(new Error("WebSocket 连接失败"))
  })
  attachMessageHandler()

  await cdp("Runtime.enable")
  await cdp("Page.enable")
  await wait(2500)

  // Phase 1: is the window actually alive, and did the sidecar handshake complete?
  const shell = await evaluate(`(() => {
    const text = document.body.innerText.slice(0, 400)
    const buttons = [...document.querySelectorAll("button")].map((b) => (b.innerText || b.getAttribute("aria-label") || "").trim()).filter(Boolean)
    return { title: document.title, text, buttons }
  })()`)
  report.found.shell = shell
  note("外壳文案", JSON.stringify(shell.text).slice(0, 160))
  note("按钮", (shell.buttons ?? []).slice(0, 12).join(" | "))
  await shot("01-shell")

  // Open the settings / team editor the same way a person would: click the button.
  const opened = await evaluate(`(() => {
    const target = [...document.querySelectorAll("button")].find((b) => /设置|团队|协作|Settings/.test((b.innerText || b.getAttribute("aria-label") || "")))
    if (!target) return "没有设置入口"
    target.click()
    return "clicked"
  })()`)
  note("打开设置", String(opened))
  await wait(1500)
  const teamView = await evaluate(`(() => {
    const text = document.body.innerText
    return {
      hasCollab: text.includes("协作"),
      hasExpert: text.includes("专家") || text.includes("Saturn"),
      switches: document.querySelectorAll("[role=switch]").length,
      selects: document.querySelectorAll("select").length,
      inputs: document.querySelectorAll("input").length,
      sample: text.slice(0, 600),
    }
  })()`)
  report.found.teamView = teamView
  note("团队编辑器", JSON.stringify({ hasCollab: teamView.hasCollab, hasExpert: teamView.hasExpert, switches: teamView.switches, selects: teamView.selects }))
  await shot("02-team-editor")

  fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2), "utf8")

  if (!withRun) {
    note("第一期结束", "没跑真实对话；加 --run 进第二期")
    return
  }

  // Phase 2: drive a run that must produce a delegation, a write, a gate round and a
  // re-check, then look for the three rows the unit tests can only assert as payloads.
  const prompt = direct
    ? "直接调用 write_file 把 src/a.ts 整文件写成三行：第一行 const re = /a.b/，第二行和第三行是中文占位说明（不带注释符）。不要 delegate，不要 shell。写完收尾。"
    : "必须先调用 delegate 把任务交给 terra：让 terra 用 read_file 读 src/a.ts，用 write_file 把第 2 行的正则里的点转义成 \\.，" +
      "再用 shell 执行一次 node -v（这条命令是无害的，闸门会弹审批卡，不要绕开它）。拿到 terra 的结果后你自己确认一遍再收尾，报告第 2 行现在是什么。"
  const typed = replayOnly ? "跳过（--replay-only）" : await evaluate(`(() => {
    const box = document.querySelector("textarea")
    if (!box) return "没有输入框"
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set
    setter.call(box, ${JSON.stringify(prompt)})
    box.dispatchEvent(new Event("input", { bubbles: true }))
    return "filled"
  })()`)
  note("输入", String(typed))
  await wait(600)
  const sent = replayOnly ? "跳过" : await evaluate(`(() => {
    const box = document.querySelector("textarea")
    const form = box?.closest("form")
    const send = [...document.querySelectorAll("button")].find((b) => /发送|Run|run/.test(b.innerText || b.getAttribute("aria-label") || ""))
    if (send) { send.click(); return "clicked-send" }
    if (form) { form.requestSubmit?.(); return "submitted" }
    return "没找到发送入口"
  })()`)
  note("发送", String(sent))

  let answered = 0
  let sawAgentLine = false
  let sawExpertCardWithoutAgent = false
  let liveBoardRows = []
  let liveReviewRows = []

  for (let tick = 0; tick < (replayOnly ? 0 : 70); tick += 1) {
    await wait(4000)

    /*
     * Click the card the way a person would. The previous phase-2 run produced 39
     * identical screenshots of an unanswered approval and called that a timeout - the
     * pause was correct, the instrument was not. Answering is also the only way to reach
     * the rows that come after an approval.
     */
    const clicked = await evaluate(`(() => {
      const card = document.querySelector(".approval")
      if (!card) return null
      const allow = [...card.querySelectorAll("button")].find((b) => /允许/.test(b.innerText))
      if (!allow) return { text: card.innerText.replace(/\\s+/g, " ").slice(0, 200), clicked: false }
      const text = card.innerText.replace(/\\s+/g, " ").slice(0, 200)
      allow.click()
      return { text, clicked: true }
    })()`)
    if (clicked?.clicked === true) {
      answered += 1
      /*
       * Latched from the card's own text, read before the click: answering a card is what
       * removes it, and the previous version only looked at the page *after* clicking, so a
       * run in which `来自专家：terra` was on screen and clicked still reported the
       * observation as never having happened. The instrument must not be able to lose the
       * thing it is there to catch.
       */
      if (String(clicked.text).includes("来自专家")) sawAgentLine = true
      report.found[`approval${answered}`] = clicked.text
      note(`批准了第 ${answered} 张卡`, clicked.text)
      await shot(`04-approved-${answered}`)
    }

    const state = await evaluate(`(() => {
      const text = document.body.innerText
      const rows = (sel) => [...document.querySelectorAll(sel)].map((n) => n.innerText.replace(/\\s+/g, " ").slice(0, 120))
      return {
        board: document.querySelectorAll(".agent-task").length,
        review: document.querySelectorAll(".review-row").length,
        approval: document.querySelectorAll(".approval").length,
        agentLine: text.includes("来自专家"),
        verdicts: /采纳 \\d+ 条 · 驳回/.test(text),
        // The durable gate blocks, counted separately from the rows: the re-check's
        // SystemMessage is written for the *model*, and if the page never shows system
        // messages then a false "verdicts" says nothing about the gate. Measured rather
        // than assumed, because the previous phase-2 run had to be diagnosed from the
        // sqlite transcript precisely because the page could not answer this.
        gateText: text.includes("交付闸门"),
        recheckText: text.includes("复核"),
        boardRows: rows(".agent-task"),
        reviewRows: rows(".review-row"),
        tail: text.slice(-500),
      }
    })()`)
    report.found[`t${tick}`] = state
    // Latched, not read at the end: the card is gone once it is answered, and the two
    // observations this phase exists to make happen at different moments in the run.
    if (state.agentLine === true) sawAgentLine = true
    if (state.approval > 0 && state.agentLine !== true) sawExpertCardWithoutAgent = true
    if (state.board > 0 || state.review > 0 || state.approval > 0) {
      note("页面出现", JSON.stringify({ board: state.board, review: state.review, approval: state.approval, agentLine: state.agentLine, gateText: state.gateText, verdicts: state.verdicts }))
      await shot(`03-run-${tick}`)
      if (state.review > 0) {
        note("复核行内容", JSON.stringify(state.reviewRows))
        note("看板行内容", JSON.stringify(state.boardRows))
        liveBoardRows = state.boardRows
        liveReviewRows = state.reviewRows
        if (sawAgentLine) break
      }
    }
    if (tick === 69) {
      note("超时", `70×4s 内没等到全部目标（复核行=${state.review} 专家审批=${sawAgentLine}）；末段页面文本: ` + state.tail.slice(0, 200))
      await shot("03-timeout")
    }
  }

  note("判定", JSON.stringify({
    复核行出现过: Object.values(report.found).some((row) => (row?.review ?? 0) > 0),
    专家审批卡出现过: sawAgentLine,
    // If a card appeared without the line, the `agent` field never reached the request:
    // that is a harness gap, not a renderer gap, and the two need saying apart.
    有卡但没带专家字段: sawExpertCardWithoutAgent,
    审批轮数: answered,
  }))

  if (skipReplay) {
    note("回放阶段跳过", "--no-replay")
    return
  }

  /*
   * Phase 3: the rows must come back with nothing streaming. This is a separate
   * observation from the live run on purpose: a green live row only proves the emitter,
   * while a row that survives a reload and a thread switch proves the graph left its
   * numbers on its own messages - the only thing a replay can read. Reloading is also what
   * makes the check non-vacuous: if the app merely kept the DOM it painted, the counters
   * here would still be there without anything being stored.
   */
  let idle = false
  for (let tick = 0; tick < 30 && !idle; tick += 1) {
    await wait(3000)
    idle = (await evaluate(`document.body.innerText.includes("空闲")`)) === true
  }
  note("等 run 收尾", idle ? "空闲" : "仍在运行，仍继续回放（结论按回放看，不按这一跑看）")

  await cdp("Page.navigate", { url: await evaluate(`location.href`) })

  /*
   * Waited for a condition, not a duration. The previous version slept 6s + 9s and read
   * back a blank screen the second time it ran - the shell shows `正在启动 harness…` until
   * the sidecar answers, and on a cold start that is longer than any fixed wait here. A
   * timeout on the instrument is not a result about the product, and it is the third time
   * this file has had to be told that.
   */
  const pageCounts = () =>
    evaluate(`(() => ({
      ready: !!document.querySelector("textarea"),
      turns: document.querySelectorAll(".conv-row").length,
      board: document.querySelectorAll(".agent-task").length,
      review: document.querySelectorAll(".review-row").length,
      rows: document.querySelectorAll(".thread-row").length,
      // Told apart on purpose: a collapsed group and an empty list both report zero thread
      // rows, and the second run of this phase said "the rows did not come back" while the
      // cause may well have been that nothing was expanded. The sidebar's own note
      // distinguishes a third case - the history database refusing to open.
      groups: [...document.querySelectorAll(".workspace-row")].map((b) => b.getAttribute("aria-expanded")),
      note: [...document.querySelectorAll(".empty, .warn")].map((n) => n.innerText.slice(0, 40)),
    }))()`)

  // The group is collapsed after a cold start, so the threads exist but are not in the
  // DOM until the row is opened - and the list arrives *after* the shell does, so this is
  // re-applied on every pass. The first version clicked once immediately after navigating,
  // read zero rows for 90 seconds, and reported the product's replay as broken when the
  // instrument had simply looked before the data was there.
  const expand = () =>
    evaluate(`(() => {
    [...document.querySelectorAll(".workspace-row")].forEach((b) => {
      if (b.getAttribute("aria-expanded") !== "true") b.click()
    })
    return true
  })()`)

  let seen = await pageCounts()
  for (let tick = 0; tick < 30; tick += 1) {
    await expand()
    if (seen.ready && (seen.turns > 0 || seen.rows > 0)) break
    await wait(3000)
    seen = await pageCounts()
  }
  await expand()
  seen = await pageCounts()
  note("重开后（未点会话）", JSON.stringify(seen))

  /*
   * Picked by title, not by position. The store holds conversations from every workspace
   * this probe has pointed at, and "the first row in the first group" turned out to be a
   * three-message one with no delegation in it - so a zero here would have been reported as
   * "the rows did not come back" while the instrument was reading somebody else's
   * transcript. The titles are printed too, because the last two failures of this phase were
   * both the instrument looking at the wrong thing, and guessing is not cheaper than reading.
   */
  let switched = false
  let picked = { total: 0, titles: [], hit: "" }
  if (seen.turns === 0) {
    for (let tick = 0; tick < 12; tick += 1) {
      picked = await evaluate(`(() => {
        [...document.querySelectorAll(".workspace-row")].forEach((b) => {
          if (b.getAttribute("aria-expanded") !== "true") b.click()
        })
        const rows = [...document.querySelectorAll(".thread-row")]
        const hit = rows.find((b) => b.innerText.includes("delegate")) ?? null
        if (hit) hit.click()

        return { total: rows.length, titles: rows.slice(0, 6).map((b) => b.innerText.replace(/\\s+/g, " ").slice(0, 44)), hit: hit ? (hit.title ?? "") : "" }
      })()`)
      if (picked.hit.length > 0) break
      await wait(3000)
    }
    switched = picked.hit.length > 0
    note("会话列表", JSON.stringify(picked))
    for (let tick = 0; tick < 20 && (await pageCounts()).turns === 0; tick += 1) await wait(3000)
  }

  const replay = await evaluate(`(() => {
    const rows = (sel) => [...document.querySelectorAll(sel)].map((n) => n.innerText.replace(/\\s+/g, " ").slice(0, 120))

    const text = document.body.innerText

    return {
      turns: document.querySelectorAll(".conv-row").length,
      board: document.querySelectorAll(".agent-task").length,
      review: document.querySelectorAll(".review-row").length,
      boardRows: rows(".agent-task"),
      reviewRows: rows(".review-row"),
      // The context panel's bill, if this conversation's store has distillation events.
      // Searched in the page text rather than by class: the line renders as a plain note,
      // and reading the words is what a person does to verify it. (No backticks may appear
      // in this comment - this code is inside a template literal.)
      distillBill: (() => {
        const at = text.indexOf("蒸馏 ")
        if (at < 0) return ""
        const line = text.slice(at, at + 120)
        // Use fromCharCode(10): a newline escape inside this template would become a
        // real newline and cut this script in half (third escape bug in this file).
        const end = line.indexOf(String.fromCharCode(10))
        return end < 0 ? line : line.slice(0, end)
      })(),
      // The per-agent split lines, present only when both sides of a team spent.
      distillSplit: [text.includes("主系统"), text.includes("专家 terra")],
      // Whether the context panel itself is on screen at all - the bill cannot render if
      // the rail is collapsed or the panel never loaded, and that must not read as
      // "the product does not show it".
      panelVisible: text.includes("上下文"),
      tail: text.slice(-200),
    }
  })()`)
  report.found.replay = replay
  await shot("05-replay")
  note("回放结果", JSON.stringify({ turns: replay.turns, board: replay.board, review: replay.review }))
  note("回放的看板行", JSON.stringify(replay.boardRows))
  note("回放的复核行", JSON.stringify(replay.reviewRows))
  note("面板蒸馏账单", replay.distillBill === "" ? `（页面上没有；面板可见=${String(replay.panelVisible)}）` : replay.distillBill)
  note("面板账单分行", JSON.stringify(replay.distillSplit))
  note("回放判定", JSON.stringify({
    转录读得通: replay.turns > 0,
    板子行回来了: replay.board > 0,
    复核行回来了: replay.review > 0,
    蒸馏账单在面板上: replay.distillBill !== "",
    // Same text, not just the same count: a row that returns with different numbers is a
    // replay contradicting what the user watched. Only comparable when this invocation
    // actually watched a live run - reporting "false" for a --replay-only pass would be a
    // verdict on a comparison that was never made.
    板子行与直播一致: liveBoardRows.length === 0 ? "无直播基线" : replay.boardRows.length > 0 && replay.boardRows.every((line) => liveBoardRows.includes(line)),
    复核行与直播一致: liveReviewRows.length === 0 ? "无直播基线" : replay.reviewRows.length > 0 && replay.reviewRows.every((line) => liveReviewRows.includes(line)),
    靠点列表才回来: switched,
    列表行数: seen.rows,
  }))
}

main()
  .catch((error) => {
    report.errors.push(String(error))
    console.error("失败:", String(error))
    try {
      fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2), "utf8")
    } catch {
      /* nothing else to do */
    }
  })
  .finally(() => {
    // On the success path the report was never written - only the phase-1 snapshot at its
    // own step survived - which is how a run that had clicked four approval cards produced
    // a report.json with no trace of them, and the evidence had to be dug out of stdout.
    try {
      fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2), "utf8")
    } catch {
      /* nothing else to do */
    }
    try {
      ws?.close()
    } catch {
      /* already gone */
    }
    // Kill the whole tree: the sidecar outlives the window otherwise, and a leftover
    // listener on a port makes the next run's failure look like a code bug. argv array,
    // not a command string - a pid is a number we minted, but string-built shell commands
    // are the habit to avoid.
    try {
      if (child.pid !== undefined) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" })
    } catch {
      child.kill()
    }
    if (!settings.existed) {
      try {
        fs.rmSync(settings.file, { force: true })
        fs.rmSync(path.join(settings.dir, "harness", "team.json"), { force: true })
        note("已还原应用设置目录", "删掉本次写入的 settings.json / team.json")
      } catch (error) {
        console.error("还原设置失败（请手工检查）:", String(error))
      }
    }
    note("产物目录", OUT)
  })
