import { useEffect, useState } from "react"
import {
  AGENT_CAPABILITIES,
  WRITING_CAPABILITIES,
  defaultTeam,
  type ExpertAgent,
  type ProviderSummary,
  type TeamConfig,
} from "@orrery/shared"
import { fetchProviders, fetchTeam, restartHarness, saveTeam } from "../../lib/settings"
import type { BootInfo } from "../../lib/boot"

/**
 * The collaboration editor: the switch, the roster, and what each row can do.
 *
 * Three things are deliberate:
 *
 * - **Nothing is disabled while invalid.** The three writes are independent, so
 *   "save the key now, name the model later" is a real workflow. The refusal belongs
 *   to the sidecar on save, and it names the row; disabling the button would only
 *   hide which row is wrong.
 * - **The concurrency class is shown, not entered.** "串行" is derived from the
 *   capability checkboxes every time, because a stored mode is one more thing that
 *   can disagree with the tools the operator just granted.
 * - **A save restarts the sidecar.** `team.json` is read once at start. Saying so on
 *   the button is cheaper than letting a saved team look ignored for a whole session.
 */
export function TeamForm({
  boot,
  team,
  providers,
  onClose,
}: {
  boot: BootInfo
  team: TeamConfig
  providers: ProviderSummary[]
  onClose: () => void
}): React.ReactElement {
  const [draft, setDraft] = useState<TeamConfig>(team)
  const [busy, setBusy] = useState(false)
  const [errors, setErrors] = useState<string[]>([])

  async function submit() {
    setBusy(true)
    setErrors([])
    try {
      const result = await saveTeam(boot, draft)
      if (result.ok) {
        await restartHarness()
        onClose()
        return
      }
      setErrors(result.errors)
    } catch (error) {
      setErrors([error instanceof Error ? error.message : String(error)])
    } finally {
      setBusy(false)
    }
  }

  function patchExpert(index: number, patch: Partial<ExpertAgent>): void {
    setDraft((current) => ({
      ...current,
      experts: current.experts.map((expert, position) => (position === index ? { ...expert, ...patch } : expert)),
    }))
  }

  function addExpert(): void {
    const id = `agent-${Math.random().toString(36).slice(2, 6)}`

    setDraft((current) => ({
      ...current,
      experts: [
        ...current.experts,
        {
          id,
          label: "新专家",
          persona: "",
          model: null,
          capabilities: ["read_file"],
          triggers: { onDemand: true, beforeDelivery: false },
          enabled: true,
        },
      ],
    }))
  }

  return (
    <div className="team-form">
      <label className="check">
        <input
          type="checkbox"
          checked={draft.enabled}
          onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })}
        />
        <span>开启多专家协作</span>
      </label>
      <p className="note">
        关闭时一切照旧：主对话只有一个 agent，没有委派，也不会有人替它核实交付。
      </p>

      <div className="field">
        <label className="field-label" htmlFor="team-lead-model">
          主对话模型（留空 = 用「设置」里选的那个）
        </label>
        <ModelFields
          value={draft.lead.model}
          providers={providers}
          onChange={(model) => setDraft({ ...draft, lead: { ...draft.lead, model } })}
          idPrefix="lead"
        />
      </div>

      {draft.experts.map((expert, index) => (
        <ExpertRow
          key={expert.id + String(index)}
          expert={expert}
          providers={providers}
          onPatch={(patch) => patchExpert(index, patch)}
          onRemove={() =>
            setDraft((current) => ({ ...current, experts: current.experts.filter((_, position) => position !== index) }))
          }
        />
      ))}

      <button type="button" className="btn btn-ghost" onClick={addExpert}>
        新建专家
      </button>

      <p className="note">保存会重启 harness。</p>

      {errors.length > 0 ? (
        <ul className="team-errors">
          {errors.map((line) => (
            <li key={line} className="warn">
              {line}
            </li>
          ))}
        </ul>
      ) : null}

      <div className="actions">
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void submit()}>
          {busy ? "保存中…" : "保存并重启"}
        </button>
        <button type="button" className="btn" data-dialog-close onClick={onClose}>
          取消
        </button>
      </div>
    </div>
  )
}

function ExpertRow({
  expert,
  providers,
  onPatch,
  onRemove,
}: {
  expert: ExpertAgent
  providers: ProviderSummary[]
  onPatch: (patch: Partial<ExpertAgent>) => void
  onRemove: () => void
}): React.ReactElement {
  const serial = expert.capabilities.some((capability) => WRITING_CAPABILITIES.includes(capability))

  return (
    <section className={`team-expert${serial ? " is-serial" : ""}`}>
      <div className="team-expert-head">
        <input
          className="field-input"
          aria-label="代号"
          value={expert.id}
          onChange={(event) => onPatch({ id: event.target.value })}
          spellCheck={false}
        />
        <input
          className="field-input"
          aria-label="显示名"
          value={expert.label}
          onChange={(event) => onPatch({ label: event.target.value })}
        />
        <label className="check">
          <input type="checkbox" checked={expert.enabled} onChange={(event) => onPatch({ enabled: event.target.checked })} />
          <span>启用</span>
        </label>
        <button type="button" className="btn btn-ghost" onClick={onRemove}>
          删除
        </button>
      </div>

      <textarea
        className="field-input team-persona"
        aria-label="职责提示词"
        rows={3}
        value={expert.persona}
        onChange={(event) => onPatch({ persona: event.target.value })}
      />

      <ModelFields value={expert.model} providers={providers} onChange={(model) => onPatch({ model })} idPrefix={expert.id} />

      <div className="team-caps">
        {AGENT_CAPABILITIES.map((capability) => (
          <label key={capability} className="check">
            <input
              type="checkbox"
              checked={expert.capabilities.includes(capability)}
              onChange={(event) =>
                onPatch({
                  capabilities: event.target.checked
                    ? [...expert.capabilities, capability]
                    : expert.capabilities.filter((entry) => entry !== capability),
                })
              }
            />
            <span title={capability === "web_search" ? "联网搜索：仅在搜索服务已启用并配置时可用，每次请求按联网权限审批" : undefined}>{capability}</span>
          </label>
        ))}
      </div>

      <div className="team-triggers">
        <label className="check">
          <input
            type="checkbox"
            checked={expert.triggers.onDemand}
            onChange={(event) => onPatch({ triggers: { ...expert.triggers, onDemand: event.target.checked } })}
          />
          <span>可被派遣</span>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={expert.triggers.beforeDelivery}
            onChange={(event) => onPatch({ triggers: { ...expert.triggers, beforeDelivery: event.target.checked } })}
          />
          <span>交付前审查</span>
        </label>
      </div>

      {/*
        Derived, shown, and never stored: granting a write tool changes how this
        expert runs, and an operator who sees the label change understands why the
        task got slower. A hidden consequence of a checkbox is how a feature starts
        looking broken.
      */}
      <p className="note">{serial ? "会写盘 → 串行执行" : "只读 → 可与其他只读专家并行"}</p>
    </section>
  )
}

function ModelFields({
  value,
  providers,
  onChange,
  idPrefix,
}: {
  value: { provider: string; model: string } | null
  providers: ProviderSummary[]
  onChange: (value: { provider: string; model: string } | null) => void
  idPrefix: string
}): React.ReactElement {
  return (
    <div className="team-model">
      <select
        className="field-input"
        aria-label="供应商"
        value={value?.provider ?? ""}
        onChange={(event) => {
          const provider = event.target.value
          if (provider === "") {
            onChange(null)
            return
          }
          onChange({ provider, model: value?.model ?? "" })
        }}
      >
        <option value="">未指定</option>
        {providers.map((provider) => (
          <option key={provider.id} value={provider.id}>
            {provider.label}
          </option>
        ))}
      </select>
      <input
        id={`team-model-${idPrefix}`}
        className="field-input"
        aria-label="模型 id"
        type="text"
        placeholder="模型 id"
        value={value?.model ?? ""}
        onChange={(event) => {
          if (value === null) return
          onChange({ ...value, model: event.target.value })
        }}
        spellCheck={false}
      />
    </div>
  )
}


/**
 * Loads the sidecar's team document before showing the editor.
 *
 * Read on open rather than cached in the app state: the file is the sidecar's, it
 * changes when someone edits it by hand, and a stale copy in the frontend would show
 * a team that is not the one about to run. A file the build cannot read comes back
 * with an `error` and is shown as such - never silently replaced by defaults.
 */
export function TeamSection({ boot, onClose }: { boot: BootInfo; onClose: () => void }): React.ReactElement {
  const [loaded, setLoaded] = useState<{ team: TeamConfig; error?: string; providers: ProviderSummary[] } | null>(null)

  useEffect(() => {
    let cancelled = false

    void Promise.all([fetchTeam(boot), fetchProviders(boot)])
      .then(([team, providers]) => {
        if (!cancelled) setLoaded({ team: team.team, ...(team.error === undefined ? {} : { error: team.error }), providers: providers.providers })
      })
      .catch((error: unknown) => {
        if (!cancelled) setLoaded({ team: defaultTeam(), error: error instanceof Error ? error.message : String(error), providers: [] })
      })

    return () => {
      cancelled = true
    }
  }, [boot])

  if (loaded === null) return <p className="empty">正在读取团队配置…</p>

  return (
    <>
      {loaded.error !== undefined ? <p className="warn">{loaded.error}</p> : null}
      <TeamForm boot={boot} team={loaded.team} providers={loaded.providers} onClose={onClose} />
    </>
  )
}
