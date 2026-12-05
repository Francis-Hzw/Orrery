import { t, useLocale } from "../../lib/i18n"
import { useEffect, useState } from "react"
import type { CheckpointState, CheckpointSummary } from "@orrery/shared"
import { fetchCheckpointState, fetchCheckpoints, fetchResumePoint, setResumePoint } from "../../lib/threads"
import { when } from "../../lib/format"
import { Disclosure } from "../shell/Disclosure"
import type { BootInfo } from "../../lib/boot"

/**
 * The thread's recorded steps, and the way back into one of them.
 *
 * Continuing from a step is not a rewind: the next message runs against that
 * checkpoint and the graph writes children of it, so the steps after the chosen
 * one stay in the file and remain reachable. The banner therefore says where
 * the *next message* goes, not where the conversation "is" - and 取消 next to
 * it is the escape hatch, because an armed fork that cannot be un-armed is a
 * trap the user set by clicking once.
 */
export function CheckpointTimeline({
  boot,
  threadId,
  runNonce,
}: {
  boot: BootInfo
  threadId: string
  /** A run writes checkpoints, and this is the only way to hear about it. */
  runNonce: number
}) {
  useLocale()
  const [steps, setSteps] = useState<CheckpointSummary[] | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [armed, setArmed] = useState<string | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [state, setState] = useState<CheckpointState | null>(null)
  const [refusal, setRefusal] = useState<string | null>(null)
  const [reload, setReload] = useState(0)

  // A different conversation is a different set of steps, so everything derived
  // from the old one has to go with it. A refresh of the *same* conversation does
  // not: the checkpoint that is expanded is still there, and blanking the list
  // each time a run ends is a flicker, not information.
  useEffect(() => {
    setSteps(null)
    setOpenId(null)
    setState(null)
    setRefusal(null)
  }, [threadId])

  useEffect(() => {
    const controller = new AbortController()
    setFailure(null)

    // Both in one shot: the list without the armed point would render a banner
    // that disagrees with the button states next to it.
    Promise.all([
      fetchCheckpoints(boot, threadId, controller.signal),
      fetchResumePoint(boot, threadId, controller.signal),
    ])
      .then(([list, point]) => {
        setSteps(list.checkpoints)
        setArmed(point)
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return
        setFailure(reason instanceof Error ? reason.message : String(reason))
      })

    return () => controller.abort()
  }, [boot, threadId, runNonce, reload])

  useEffect(() => {
    if (openId === null) {
      setState(null)
      return
    }

    const controller = new AbortController()
    setState(null)

    fetchCheckpointState(boot, threadId, openId, controller.signal).then(
      (value) => setState(value ?? null),
      (reason: unknown) => {
        if (controller.signal.aborted) return
        setFailure(reason instanceof Error ? reason.message : String(reason))
      },
    )

    return () => controller.abort()
  }, [boot, threadId, openId])

  const arm = async (checkpointId: string): Promise<void> => {
    setRefusal(null)
    const result = await setResumePoint(boot, threadId, checkpointId)
    if (result.accepted) {
      setArmed(result.checkpointId)
      // No re-read: arming creates no new step. The step appears when the next
      // message runs, and reloading here would collapse the panel the user is
      // still looking at.
      return
    }

    setRefusal(result.reason ?? t("无法从这里继续"))
  }

  const clear = async (): Promise<void> => {
    const result = await setResumePoint(boot, threadId, null)
    setArmed(result.accepted ? null : armed)
  }

  const onPath = steps === null ? emptyPath : currentPath(steps)

  return (
    <Disclosure
      title={t("时间线")}
      count={steps?.length ?? null}
      onRefresh={() => setReload((value) => value + 1)}
    >
      {failure !== null ? <p className="warn">{failure}</p> : null}
      {steps === null && failure === null ? <p className="empty">{t("读取中…")}</p> : null}

        {armed !== null ? (
          <p className="note">{t("下一条消息从 ")}<strong>#{stepOf(steps, armed)}</strong>{t(" 继续")}<button type="button" className="btn btn-ghost" onClick={() => void clear()}>{t("取消")}</button>
          </p>
        ) : null}

        {refusal !== null ? <p className="warn">{refusal}</p> : null}

        {steps !== null && steps.length === 0 ? <p className="empty">{t("暂无检查点")}</p> : null}

        {steps !== null && steps.length > 0 ? (
          <ol className="steps">
            {steps.map((step) => (
              <li key={step.checkpointId}>
                <button
                  type="button"
                  className={stepClasses(step, onPath, armed)}
                  onClick={() => setOpenId(openId === step.checkpointId ? null : step.checkpointId)}
                >
                  <span className="step-main">
                    #{step.step} · {step.source} · …{step.checkpointId.slice(-5)}
                  </span>
                  <span className="step-meta">
                    {when(step.ts)}
                    {step.ts.length > 0 ? " · " : ""}
                    {step.writes > 0 ? t("{0} 项写入", step.writes) : ""}
                    {!onPath.has(step.checkpointId) ? t(" · 其他分支") : ""}
                    {step.checkpointId === armed ? t(" · ← 从这里继续") : ""}
                  </span>
                </button>

                {openId === step.checkpointId ? (
                  <div className="step-detail">
                    {state === null ? (
                      <p className="empty">{t("读取中…")}</p>
                    ) : (
                      <>
                        <p className="note">
                          {state.messageCount}{t(" 条消息 · ")}{when(state.ts)}
                        </p>
                        <ul className="step-messages">
                          {state.messages.map((message, index) => (
                            <li className="step-msg" key={`${step.checkpointId}-${index}`}>
                              <span className="step-msg-kind">{message.kind}</span>
                              <span className="step-msg-text">
                                {message.text || t("（空）")}
                                {message.toolCalls.length > 0 ? ` → ${message.toolCalls.join(", ")}` : ""}
                              </span>
                            </li>
                          ))}
                        </ul>
                        {step.checkpointId !== armed ? (
                          <div className="actions">
                            <button type="button" className="btn btn-primary" onClick={() => void arm(step.checkpointId)}>{t("从这里继续")}</button>
                          </div>
                        ) : null}
                      </>
                    )}
                  </div>
                ) : null}
              </li>
            ))}
          </ol>
        ) : null}
    </Disclosure>
  )
}

/**
 * Which steps are on the thread's current line.
 *
 * A fork makes step numbers repeat - two "#3", two "#4" - because `step` counts
 * supersteps within a run, not positions in a tree. Listing them flat would
 * leave the user choosing between two rows that look identical, so the ancestry
 * of the newest checkpoint is marked and the rest read as other branches.
 */
const emptyPath = new Set<string>()

function currentPath(steps: CheckpointSummary[]): Set<string> {
  const byId = new Map(steps.map((step) => [step.checkpointId, step]))
  const path = new Set<string>()

  let cursor = steps[0]
  while (cursor !== undefined && !path.has(cursor.checkpointId)) {
    path.add(cursor.checkpointId)
    cursor = byId.get(cursor.parentCheckpointId ?? "")
  }

  return path
}

/** Off-path and armed are carried by class as well as text, never by colour. */
function stepClasses(step: CheckpointSummary, onPath: Set<string>, armed: string | null): string {
  const classes = ["step-row"]
  if (!onPath.has(step.checkpointId)) classes.push("step-offpath")
  if (step.checkpointId === armed) classes.push("step-armed")
  return classes.join(" ")
}

function stepOf(steps: CheckpointSummary[] | null, checkpointId: string): string {
  return String(steps?.find((step) => step.checkpointId === checkpointId)?.step ?? "?")
}
