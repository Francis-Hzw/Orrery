/*
 * Drives the packaged app's window over WebView2 CDP and reports what the
 * settings dialog actually does.
 *
 * It has to be the packaged app rather than `pnpm dev`: outside the Tauri shell
 * there is no IPC, so the settings panel is read-only and the two nav items are
 * disabled - the dialog cannot be opened at all in the browser.
 *
 * Nothing here saves. Every interaction ends in Escape, 取消 or a click on the
 * backdrop, because `set_settings` restarts the sidecar and rewrites the user's
 * settings file.
 *
 * Usage: node scripts/probe-dialog.mjs
 */
const list = await fetch("http://127.0.0.1:9222/json").then((r) => r.json())
const page = list.find((t) => t.type === "page" && t.url.startsWith("http://tauri.localhost"))
if (!page) {
  console.log("no tauri page on 9222")
  process.exit(1)
}

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((resolve, reject) => {
  ws.onopen = resolve
  ws.onerror = () => reject(new Error("ws failed"))
})

let id = 0
const pending = new Map()
ws.onmessage = (event) => {
  const msg = JSON.parse(event.data)
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg)
    pending.delete(msg.id)
  }
}

function send(method, params = {}) {
  const myId = ++id
  ws.send(JSON.stringify({ id: myId, method, params }))
  return new Promise((resolve) => pending.set(myId, resolve))
}

async function evaluate(expression) {
  const response = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
  if (response.result?.exceptionDetails) return { error: response.result.exceptionDetails.text }
  return { value: response.result?.result?.value }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const PROBE = `(() => {
  const d = document.querySelector('.dialog')
  const bd = document.querySelector('.backdrop')
  const root = document.getElementById('root')
  const items = Array.from(document.querySelectorAll('.nav-item'))
  const input = document.querySelector('#workspace-path')
  const r = d ? d.getBoundingClientRect() : null
  const b = bd ? bd.getBoundingClientRect() : null
  return {
    navEnabled: { workspace: !items[0].disabled, model: !items[1].disabled },
    rootInert: root ? root.hasAttribute('inert') : null,
    expandedAttrs: items.map((i) => i.getAttribute('aria-expanded')),
    activeNow: document.activeElement === document.body ? "body" : (document.activeElement.textContent || document.activeElement.className || document.activeElement.tagName).trim().slice(0, 16),
    dialog: d ? {
      role: d.getAttribute('role'), modal: d.getAttribute('aria-modal'), label: d.getAttribute('aria-label'),
      w: Math.round(r.width), h: Math.round(r.height),
      centeredX: Math.abs(r.left + r.width / 2 - window.innerWidth / 2) < 2,
      centeredY: Math.abs(r.top + r.height / 2 - window.innerHeight / 2) < 2,
      inViewport: r.top >= 0 && r.bottom <= window.innerHeight + 0.5,
      focusedInside: d.contains(document.activeElement),
      scrollable: d.scrollHeight > d.clientHeight,
      closeBtn: Boolean(d.querySelector('.dialog-close')),
      cancelBtn: Array.from(d.querySelectorAll('.btn')).some((x) => x.textContent.trim() === '取消'),
    } : null,
    backdrop: bd ? { coversViewport: Math.round(b.width) === window.innerWidth && Math.round(b.height) === window.innerHeight, bg: getComputedStyle(bd).backgroundColor } : null,
    draft: input ? input.value : null,
  }
})()`

const CLICK = `(() => { const b = Array.from(document.querySelectorAll('.nav-item'))[%I%]; b.click(); return b.textContent.trim(); })()`
const ESCAPE = `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`
const BACKDROP_CLICK = `document.querySelector('.backdrop').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`
const TYPE_DRAFT = `(() => { const i = document.querySelector('#workspace-path'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'D:/tmp/草稿不该留下'); i.dispatchEvent(new Event('input', { bubbles: true })); return i.value; })()`
const CLICK_CANCEL = `(() => { const b = Array.from(document.querySelectorAll('.dialog .btn')).find((x) => x.textContent.trim() === '取消'); b.click(); return true; })()`
const CLICK_X = `(() => { document.querySelector('.dialog-close').click(); return true; })()`
const CLICK_BEHIND = `(() => { const t = document.querySelector('.rail-left .panel-title'); const r = t.getBoundingClientRect(); return document.elementFromPoint(r.left + 4, r.top + 4)?.className; })()`
const MODEL_FIELDS = `(() => {
  const d = document.querySelector('.dialog')
  if (!d) return null
  return {
    label: d.getAttribute('aria-label'),
    providerOptions: Array.from(d.querySelectorAll('#provider option')).map((o) => o.textContent),
    keyField: (() => { const k = d.querySelector('#api-key'); return k ? { type: k.type, placeholder: k.placeholder } : null })(),
    modelField: (() => { const m = d.querySelector('#model-id'); return m ? { value: m.value, placeholder: m.placeholder } : null })(),
    note: d.querySelector('.note')?.textContent ?? null,
  }
})()`

console.log("基线:", JSON.stringify((await evaluate(PROBE)).value))

/*
 * A fresh page cannot already have a dialog open. If it does, this is not a
 * fresh page - an earlier instance is answering, and every number after it
 * would describe that one. It happened once: the baseline showed the 设置
 * dialog open with focus on its ×, and the run looked like a pass.
 */
const baseline = (await evaluate(PROBE)).value
if (baseline.dialog !== null) {
  console.log("\n基线不干净：已有对话框开着，说明连到的是残留实例的页面。先关掉所有 orrery-desktop 再跑。")
  ws.close()
  process.exit(1)
}

await evaluate(CLICK.replace("%I%", "0"))
await sleep(400)
console.log("\n1) 点「新建工作区」→", JSON.stringify((await evaluate(PROBE)).value))

console.log("\n2) 输入草稿:", (await evaluate(TYPE_DRAFT)).value, "→ 点「取消」:", (await evaluate(CLICK_CANCEL)).value)
await sleep(300)
const afterCancel = (await evaluate(PROBE)).value
console.log("   取消后:", afterCancel.dialog === null ? "已关闭 ✓" : "仍在 ✗", "| root inert:", afterCancel.rootInert)

await sleep(200)
await evaluate(CLICK.replace("%I%", "0"))
await sleep(400)
const reopened = (await evaluate(PROBE)).value
console.log("\n3) 重开后输入框 =", JSON.stringify(reopened.draft), String(reopened.draft ?? "").includes("草稿") ? "（草稿残留 ✗）" : "（草稿已丢弃 ✓）")

console.log("\n4) 遮罩下能不能点到背后的元素:", JSON.stringify((await evaluate(CLICK_BEHIND)).value))

await evaluate(ESCAPE)
await sleep(300)
const afterEsc = (await evaluate(PROBE)).value
console.log("5) Escape →", afterEsc.dialog === null ? "已关闭 ✓" : "仍在 ✗", "| root inert 已解除:", afterEsc.rootInert === false, "| 焦点回到:", JSON.stringify(afterEsc.activeNow))

await sleep(200)
await evaluate(CLICK.replace("%I%", "0"))
await sleep(400)
console.log("\n6) 点遮罩 →", (await evaluate(BACKDROP_CLICK)).value ?? "")
await sleep(300)
console.log("   结果:", (await evaluate(PROBE)).value.dialog === null ? "已关闭 ✓" : "仍在 ✗")

await sleep(200)
await evaluate(CLICK.replace("%I%", "0"))
await sleep(400)
console.log("\n7) 点 × →", (await evaluate(CLICK_X)).value)
await sleep(300)
console.log("   结果:", (await evaluate(PROBE)).value.dialog === null ? "已关闭 ✓" : "仍在 ✗")

await sleep(200)
console.log("\n8) 点「设置」→", (await evaluate(CLICK.replace("%I%", "1"))).value)
await sleep(400)
console.log("   字段:", JSON.stringify((await evaluate(MODEL_FIELDS)).value))
console.log("   几何:", JSON.stringify((await evaluate(PROBE)).value.dialog), JSON.stringify((await evaluate(PROBE)).value.backdrop))
await evaluate(ESCAPE)
await sleep(250)
console.log("   Escape 后:", (await evaluate(PROBE)).value.dialog === null ? "已关闭 ✓" : "仍在 ✗")

ws.close()
