/*
 * S6c: look at the packaged app in its own window, over CDP.
 *
 * Unit tests can prove a row's payload; nothing here in this repo can prove the webview
 * renders it. The dev build cannot answer the question either - the team editor, the
 * approval card and the board rows are all disabled without the Tauri IPC - so the only
 * honest check is the packaged exe with `--remote-debugging-port`, which is what §12/§16
 * have been saying about S6c all along.
 *
 * Two phases, because the expensive one should only run once the DOM queries are known to
 * work against the real page:
 *
 *   node scripts/probe-window-s6c.mjs          phase 1: window, settings, team editor
 *   node scripts/probe-window-s6c.mjs --run    phase 2: also drive a real run and look for
 *                                               the board row, the approval card and the
 *                                               re-check row (spends model calls)
 *   node scripts/probe-window-s6c.mjs --run --direct
 *                                              phase 2 with the short prompt that does not
 *                                              delegate - reaches the gate but never an
 *                                              expert-side card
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

async function evaluate(expression) {
  const result = await cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
  if (result.exceptionDetails !== undefined) throw new Error(`页面脚本异常: ${JSON.stringify(result.exceptionDetails).slice(0, 200)}`)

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
  const typed = await evaluate(`(() => {
    const box = document.querySelector("textarea")
    if (!box) return "没有输入框"
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set
    setter.call(box, ${JSON.stringify(prompt)})
    box.dispatchEvent(new Event("input", { bubbles: true }))
    return "filled"
  })()`)
  note("输入", String(typed))
  await wait(600)
  const sent = await evaluate(`(() => {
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

  for (let tick = 0; tick < 70; tick += 1) {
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
