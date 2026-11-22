/*
 * Drives the packaged app's window over WebView2 CDP and reports what the
 * popover actually does.
 *
 * It has to be the packaged app rather than `pnpm dev`: outside the Tauri shell
 * there is no IPC, so the settings panel is read-only and the two nav items are
 * disabled - the popover cannot be opened at all in the browser.
 *
 * Nothing here saves. Every interaction ends in Escape, 取消 or an outside
 * click, because `set_settings` restarts the sidecar and rewrites the user's
 * settings file.
 *
 * Usage: node scripts/probe-popover.mjs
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

// One expression, one snapshot of everything worth knowing about the popover.
const PROBE = `(() => {
  const p = document.querySelector('.popover')
  const items = Array.from(document.querySelectorAll('.nav-item'))
  const ws = items[0], ms = items[1]
  const r = p ? p.getBoundingClientRect() : null
  const wr = ws.getBoundingClientRect()
  const input = document.querySelector('#workspace-path')
  return {
    navEnabled: { workspace: !ws.disabled, model: !ms.disabled },
    wsExpandedAttr: ws.getAttribute('aria-expanded'),
    activeNow: document.activeElement === document.body ? "body" : (document.activeElement.textContent || document.activeElement.className || document.activeElement.tagName).trim().slice(0, 18),
    popover: p ? {
      role: p.getAttribute('role'),
      label: p.getAttribute('aria-label'),
      left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width),
      belowButton: Math.round(r.top) >= Math.round(wr.bottom),
      overlapsButtonHorizontally: r.left < wr.right && r.right > wr.left,
      inViewport: r.left >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight,
      focusedInside: p.contains(document.activeElement),
      activeTag: document.activeElement ? document.activeElement.className.slice(0, 24) : null,
      shadow: getComputedStyle(p).boxShadow.slice(0, 40),
      bodyOverflow: getComputedStyle(p).overflowY,
    } : null,
    draft: input ? input.value : null,
    closeBtn: Boolean(document.querySelector('.popover-close')),
    cancelBtn: Array.from(document.querySelectorAll('.popover .btn')).some((b) => b.textContent.trim() === '取消'),
    summariesInRail: Array.from(document.querySelectorAll('.rail-left .panel-title')).map((n) => n.textContent),
  }
})()`

const CLICK = `(() => { const b = Array.from(document.querySelectorAll('.nav-item'))[%I%]; b.click(); return b.textContent.trim(); })()`
const ESCAPE = `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`
const OUTSIDE = `document.querySelector('main').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`
const TYPE_DRAFT = `(() => { const i = document.querySelector('#workspace-path'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'D:/tmp/草稿不该留下'); i.dispatchEvent(new Event('input', { bubbles: true })); return i.value; })()`
const CLICK_CANCEL = `(() => { const b = Array.from(document.querySelectorAll('.popover .btn')).find((x) => x.textContent.trim() === '取消'); b.click(); return true; })()`
const MODEL_FIELDS = `(() => {
  const p = document.querySelector('.popover')
  if (!p) return null
  return {
    label: p.getAttribute('aria-label'),
    providerOptions: Array.from(p.querySelectorAll('#provider option')).map((o) => o.textContent),
    keyField: (() => { const k = p.querySelector('#api-key'); return k ? { type: k.type, placeholder: k.placeholder } : null })(),
    modelField: (() => { const m = p.querySelector('#model-id'); return m ? { value: m.value, placeholder: m.placeholder } : null })(),
    checkbox: (() => { const c = p.querySelector('.check input'); return c ? c.checked : null })(),
    note: p.querySelector('.note')?.textContent ?? null,
    height: Math.round(p.getBoundingClientRect().height),
    scrollable: p.scrollHeight > p.clientHeight,
  }
})()`

console.log("基线（未打开）:", JSON.stringify((await evaluate(PROBE)).value))

console.log("\n1) 点「新建工作区」→", (await evaluate(CLICK.replace("%I%", "0"))).value, JSON.stringify((await evaluate(PROBE)).value))

console.log("\n2) 输入草稿:", (await evaluate(TYPE_DRAFT)).value)
console.log("   点「取消」→", (await evaluate(CLICK_CANCEL)).value)
await sleep(200)
const afterCancel = (await evaluate(PROBE)).value
console.log("   取消后 popover:", afterCancel.popover === null ? "已关闭 ✓" : "仍在 ✗")

await sleep(150)
console.log("\n3) 再开一次，草稿是否残留 →", JSON.stringify((await evaluate(PROBE)).value).slice(0, 160))
await evaluate(CLICK.replace("%I%", "0"))
await sleep(250)
const reopened = (await evaluate(PROBE)).value
console.log("   重开后输入框 =", JSON.stringify(reopened.draft), reopened.draft === afterCancel.draft || !String(reopened.draft ?? "").includes("草稿") ? "（草稿已丢弃 ✓）" : "（草稿残留 ✗）")

console.log("\n4) Escape 关闭 →", JSON.stringify(await evaluate(ESCAPE)))
await sleep(200)
const afterEsc = (await evaluate(PROBE)).value
console.log("   popover:", afterEsc.popover === null ? "已关闭 ✓" : "仍在 ✗", "| 焦点回到:", afterEsc.wsExpandedAttr === "false" ? "aria-expanded=false ✓" : "?")

await sleep(150)
await evaluate(CLICK.replace("%I%", "0"))
await sleep(250)
console.log("\n5) 开着时再点同一个按钮（不该关了又开）→")
await evaluate(CLICK.replace("%I%", "0"))
await sleep(300)
const double = (await evaluate(PROBE)).value
console.log("   结果 popover:", double.popover === null ? "已关闭 ✓（没有被重新打开）" : "仍在 ✗（说明关又开了一次）")

await sleep(150)
await evaluate(CLICK.replace("%I%", "0"))
await sleep(250)
console.log("\n6) 点外部（main 上 pointerdown）→", JSON.stringify(await evaluate(OUTSIDE)))
await sleep(250)
console.log("   popover:", (await evaluate(PROBE)).value.popover === null ? "已关闭 ✓" : "仍在 ✗")

await sleep(150)
console.log("\n7) 点「设置」→", (await evaluate(CLICK.replace("%I%", "1"))).value)
await sleep(300)
console.log("   字段:", JSON.stringify((await evaluate(MODEL_FIELDS)).value))
console.log("   定位:", JSON.stringify((await evaluate(PROBE)).value.popover))
await evaluate(ESCAPE)
await sleep(200)
console.log("   Escape 后:", (await evaluate(PROBE)).value.popover === null ? "已关闭 ✓" : "仍在 ✗")

ws.close()
