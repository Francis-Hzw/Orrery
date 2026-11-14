import { useEffect, useState } from "react"
import type { CheckpointState, CheckpointSummary } from "@orrery/shared"
import { fetchCheckpointState, fetchCheckpoints, fetchResumePoint, setResumePoint } from "../../lib/threads"
import { when } from "../../lib/format"
import type { BootInfo } from "../../lib/boot"

/**
 * The thread's recorded steps, and the way back into one of them.
 *
 * Continuing from a step is not a rewind: the next message runs against that
 * checkpoint and the graph writes children of it, so the steps after the chosen
 * one stay in the file and remain reachable. The banner therefore says where
 * the *next message* goes, not where the conversation "is".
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
    Promise.all([fetchCheckpoints(boot, threadId, controller.signal), fetchResumePoint(boot, threadId, controller.signal)])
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

    setRefusal(result.reason ?? "无法从这里继续")
  }

  const clear = async (): Promise<void> => {
    const result = await setResumePoint(boot, threadId, null)
    setArmed(result.accepted ? null : armed)
  }

  const onPath = steps === null ? emptyPath : currentPath(steps)

  return (
    <section className="timeline">
      <div className="thread-panel-head">
        <span className="thread-panel-title">时间线</span>
        <button type="button" onClick={() => setReload((value) => value + 1)}>
          刷新
        </button>
      </div>

      {failure !== null && <p className="thread-error">{failure}</p>}
      {steps === null && failure === null && <p className="thread-note">正在读取检查点…</p>}

      {armed !== null && (
        <p className="timeline-armed">
          下一条消息将从 <strong>#{stepOf(steps, armed)}</strong> 继续，之后的步骤仍保留可回。
          <button type="button" onClick={() => void clear()}>
            取消
          </button>
        </p>
      )}

      {refusal !== null && <p className="thread-error">{refusal}</p>}

      {steps !== null && steps.length === 0 && <p className="thread-note">这个会话还没有记录到检查点。</p>}

      {steps !== null && steps.length > 0 && (
        <ol className="timeline-list">
          {steps.map((step) => (
            <li key={step.checkpointId}>
              <button type="button" className="timeline-row" onClick={() => setOpenId(openId === step.checkpointId ? null : step.checkpointId)}>
                <span className="timeline-row-main">
                  #{step.step} · {step.source} · …{step.checkpointId.slice(-5)}
                </span>
                <span className="timeline-row-meta">
                  {when(step.ts)} {step.ts.length > 0 && "· "}
                  {step.writes > 0 && `${step.writes} 项写入`}
                  {!onPath.has(step.checkpointId) && " · 其他分支"}
                  {step.checkpointId === armed && " · ← 从这里继续"}
                </span>
              </button>

              {openId === step.checkpointId && (
                <div className="timeline-detail">
                  {state === null ? (
                    <p className="thread-note">读取中…</p>
                  ) : (
                    <>
                      <p className="thread-note">
                        {state.messageCount} 条消息 · {when(state.ts)}
                      </p>
                      <ul className="timeline-messages">
                        {state.messages.map((message, index) => (
                          <li key={`${step.checkpointId}-${index}`}>
                            <span className="timeline-msg-kind">{message.kind}</span>
                            <span className="timeline-msg-text">
                              {message.text || "（空）"}
                              {message.toolCalls.length > 0 && ` → ${message.toolCalls.join(", ")}`}
                            </span>
                          </li>
                        ))}
                      </ul>
                      {step.checkpointId !== armed && (
                        <button type="button" className="timeline-fork" onClick={() => void arm(step.checkpointId)}>
                          从这里继续
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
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

function currentPath(steps: CheckpointSummary[]): Set<string> {  const byId = new Map(steps.map((step) => [step.checkpointId, step]))
  const path = new Set<string>()

  let cursor = steps[0]
  while (cursor !== undefined && !path.has(cursor.checkpointId)) {
    path.add(cursor.checkpointId)
    cursor = byId.get(cursor.parentCheckpointId ?? "")
  }

  return path
}

function stepOf(steps: CheckpointSummary[] | null, checkpointId: string): string {
  return String(steps?.find((step) => step.checkpointId === checkpointId)?.step ?? "?")
}
