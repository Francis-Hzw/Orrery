/*
 * Are the vendors' endpoints real, and reachable from the runtime that will
 * actually use them?
 *
 * Run it with an invalid key. A live endpoint answers with **its own**
 * authentication error; a typo'd host gives DNS failure or a generic 404. That
 * difference is the whole test, and it needs no paid key from anyone.
 *
 * Why this is Node and not curl: Git Bash's curl is built on Windows schannel
 * and fails its TLS handshake to api.minimax.cn (exit 35, looping on step 2/3)
 * while TCP 443 connects and Node reaches it in ~270ms and gets a clean 401.
 * `@langchain/openai` runs on Node, so a curl failure there is a fact about the
 * probe, not the service - and reading it as one would have wrongly marked a
 * working vendor as unverified.
 *
 * Usage: node scripts/probe-endpoints.mjs
 */
const ENDPOINTS = [
  ["deepseek", "https://api.deepseek.com", "/chat/completions"],
  ["moonshot", "https://api.moonshot.cn/v1", "/chat/completions"],
  ["zai", "https://api.z.ai/api/paas/v4", "/chat/completions"],
  ["dashscope", "https://dashscope.aliyuncs.com/compatible-mode/v1", "/chat/completions"],
  ["ark", "https://ark.cn-beijing.volces.com/api/v3", "/chat/completions"],
  ["qianfan", "https://qianfan.baidubce.com/v2", "/chat/completions"],
  ["minimax-cn", "https://api.minimax.cn/v1", "/chat/completions"],
  ["minimax-io", "https://api.minimax.io/v1", "/chat/completions"],
]

for (const [vendor, base, path] of ENDPOINTS) {
  const started = Date.now()
  try {
    const response = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer probe-invalid-key" },
      body: JSON.stringify({ model: "probe", messages: [{ role: "user", content: "probe" }] }),
      signal: AbortSignal.timeout(25_000),
    })
    const text = (await response.text()).replace(/\s+/g, " ").slice(0, 120)
    // 401/403 means the service understood the request far enough to reject the
    // credential - which is the proof wanted. 404 means the path is wrong.
    const verdict = response.status === 401 || response.status === 403 ? "活的（回自己的鉴权错误）" : response.status === 404 ? "路径可能不对" : "有响应"
    console.log(`${vendor.padEnd(12)} HTTP ${response.status} ${String(Date.now() - started).padStart(5)}ms  ${verdict}\n${" ".repeat(13)}${text}`)
  } catch (error) {
    console.log(`${vendor.padEnd(12)} FAILED ${String(Date.now() - started).padStart(5)}ms  ${String(error)}`)
    console.log(`${" ".repeat(13)}cause: ${error?.cause?.name ?? "-"} ${error?.cause?.code ?? ""} ${error?.cause?.message ?? ""}`)
  }
}
