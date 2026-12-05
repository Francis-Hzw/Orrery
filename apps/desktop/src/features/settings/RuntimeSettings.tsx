import { t, useLocale } from "../../lib/i18n"
import { useEffect, useState } from "react"
import { api } from "../../lib/api"
import type { BootInfo } from "../../lib/boot"
import type { SettingsState } from "../../lib/useSettings"

interface RuntimeConfig { limits: { calls: number; tokens: number; output: number }; proxyConfigured: boolean }
export function RuntimeSettings({ boot, settings, onClose }: { boot: BootInfo; settings: SettingsState; onClose: () => void }) {
  useLocale()
  const [config, setConfig] = useState<RuntimeConfig | null>(null)
  const [failure, setFailure] = useState("")
  const [result, setResult] = useState("")
  const [testing, setTesting] = useState(false)
  const [proxy, setProxy] = useState("")
  const [clear, setClear] = useState(false)
  const [calls, setCalls] = useState("")
  const [tokens, setTokens] = useState("")
  const [output, setOutput] = useState("")
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    void api<RuntimeConfig>(boot, "/runtime-config", undefined, controller.signal).then(data => { if (!controller.signal.aborted) { setConfig(data); setFailure("") } }, () => { if (!controller.signal.aborted) setFailure(t("读取运行配置失败")) })
    return () => controller.abort()
  }, [boot, tick])
  function validProxy() { try { const u = new URL(proxy.trim()); return ["http:", "https:"].includes(u.protocol) && !u.username && !u.password && u.pathname === "/" && !u.search && !u.hash } catch { return false } }
  const invalid = (!!proxy.trim() && !clear && !validProxy()) || [[calls, 10000], [tokens, 100000000], [output, 65536]].some(([v, max]) => v !== "" && (!/^[0-9]+$/.test(String(v)) || Number(v) < 1 || Number(v) > Number(max)))
  async function test(target: "model" | "search") {
    setTesting(true); setResult(""); setFailure("")
    try { const data = await api<{ message: string; code: string; ms?: number }>(boot, "/diagnostics/" + target, {}); setResult((target === "model" ? t("模型：") : t("搜索：")) + data.message + " [" + data.code + "]" + (data.ms === undefined ? "" : " · " + data.ms + " ms")) }
    catch (error) { setFailure(error instanceof Error ? error.message : t("测试失败")) } finally { setTesting(false) }
  }
  async function save() {
    const envSet: Record<string, string> = {}
    if (proxy.trim() && !clear) envSet.ORRERY_PROXY_URL = proxy.trim()
    if (calls) envSet.ORRERY_TASK_MAX_CALLS = calls
    if (tokens) envSet.ORRERY_TASK_MAX_TOKENS = tokens
    if (output) envSet.ORRERY_TASK_MAX_OUTPUT = output
    if (await settings.save({ envSet, envClear: clear ? ["ORRERY_PROXY_URL"] : [] })) onClose()
  }
  return <form className="dialog-body runtime-settings" onSubmit={event => { event.preventDefault(); if (!invalid) void save() }}>
    <h3>{t("连接与网络")}</h3>
    <p className="note">{t("使用已保存配置发送测试请求，可能产生费用，不含会话内容。")}</p>
    <div className="actions"><button className="btn" type="button" disabled={testing || settings.busy} onClick={() => void test("model")}>{t("测试模型连接")}</button><button className="btn" type="button" disabled={testing || settings.busy} onClick={() => void test("search")}>{t("测试搜索连接")}</button></div>
    {testing ? <p role="status" className="note">{t("正在测试连接…")}</p> : null}
    {result ? <p className="note" role="status">{result}</p> : null}
    <div className="field"><label htmlFor="runtime-proxy" className="field-label">{t("HTTP/HTTPS 代理")}</label><input id="runtime-proxy" type="text" className="field-input" value={proxy} disabled={clear || settings.busy} autoComplete="off" placeholder={config?.proxyConfigured ? t("已配置，留空保留") : "http://127.0.0.1:7890"} onChange={e => setProxy(e.target.value)} />
      <p className="note">{t("用于模型与搜索，不含网页正文读取；地址不能带认证信息或路径。")}</p>
      <label className="check"><input type="checkbox" checked={clear} onChange={e => setClear(e.target.checked)} /><span>{t("清除已保存代理")}</span></label>
    </div>
    <h3>{t("每个任务的额度")}</h3>
    <p className="note">{t("模型与工具共享额度，达到上限会停止任务。修改仅对新任务生效。")}</p>
    <div className="field"><label htmlFor="task-calls" className="field-label">{t("总调用次数（1–10000）")}</label><input id="task-calls" className="field-input" type="number" min="1" max="10000" value={calls} placeholder={String(config?.limits.calls ?? 80)} onChange={e => setCalls(e.target.value)} /></div>
    <div className="field"><label htmlFor="task-tokens" className="field-label">{t("模型 token 预留总额（1–100000000）")}</label><input id="task-tokens" className="field-input" type="number" min="1" max="100000000" value={tokens} placeholder={String(config?.limits.tokens ?? 1000000)} onChange={e => setTokens(e.target.value)} /></div>
    <div className="field"><label htmlFor="task-output" className="field-label">{t("单次模型最大输出（1–65536）")}</label><input id="task-output" className="field-input" type="number" min="1" max="65536" value={output} placeholder={String(config?.limits.output ?? 4096)} onChange={e => setOutput(e.target.value)} /></div>
    <p className="note">{t("额度为本地预留估算，非实际用量。留空保留当前设置。")}</p>
    <details className="help-details"><summary>{t("额度计算方式")}</summary><p className="note">{t("输入按请求 UTF-8 字节数预留，输出按最大输出量预留，失败调用不退额度。搜索、网页读取及重试均计入调用次数，审批续跑沿用原额度。实际用量见仪表盘，费用以服务账单为准。")}</p></details>
    {invalid ? <p className="warn" role="alert">{t("请检查代理地址和额度范围。")}</p> : null}
    {failure || settings.failure ? <p className="warn" role="alert">{failure || settings.failure}</p> : null}
    {!config ? <button className="btn" type="button" onClick={() => setTick(n => n + 1)}>{t("重新读取")}</button> : null}
    <div className="actions"><button type="submit" className="btn btn-primary" disabled={invalid || testing || settings.busy}>{t("保存并重启")}</button><button type="button" className="btn" data-dialog-close onClick={onClose}>{t("取消")}</button></div>
  </form>
}
