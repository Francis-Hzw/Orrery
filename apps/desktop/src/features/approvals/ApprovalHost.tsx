import { t, useLocale } from "../../lib/i18n"
import { useAgent, useInterrupt } from "@copilotkit/react-core/v2"
import { useRef, type ReactNode } from "react"
import type { ApprovalRequest } from "@orrery/shared"

/**
 * The approval card is only worth clicking if it shows what would actually
 * happen. `metadata` carries the harness `ApprovalRequest`, whose `summary` is
 * the resolved path or command line rather than the model's paraphrase of it,
 * and whose `preview` is the line diff the tool computed before anything ran.
 *
 * Both buttons are one click and neither is the default: the card is not a
 * dialog that Enter dismisses, because approving a write should take an
 * intention rather than a reflex.
 */
export function ApprovalHost() {
  useLocale()
  useInterrupt({
    render: ({ interrupt, resolve }) => {
      const request = interrupt?.metadata as unknown as ApprovalRequest | undefined

      return (
        <CurrentThreadApproval key={interrupt?.id}>
          <div className="approval" role="alertdialog" aria-label={t("需要你的确认")}>
            <header className="approval-head">
              <span className="approval-tool">{request?.toolName ?? interrupt?.reason ?? t("工具调用")}</span>
              <span className={`approval-level approval-level-${request?.level ?? "unknown"}`}>
                {request?.level ?? "unknown"}
              </span>
            </header>

            {/*
              Which model is asking, shown only when it is not the one you have been
              talking to. The id rather than the panel's label, because this component has
              no team config in hand and inventing a display name from `terra` is how a UI
              starts disagreeing with the settings window.
            */}
            {request?.agent ? <p className="approval-agent">{t("来自专家：")}{request.agent}</p> : null}

            <p className="approval-effect">{request?.summary ?? interrupt?.message ?? t("（未描述影响）")}</p>
            <p className="approval-reason">{request?.reason ?? t("需要人工确认")}</p>

            {request?.preview ? (
              <pre className="approval-diff">
                {request.preview.split("\n").map((line, index) => (
                  <span key={index} className={diffLineClass(line)}>
                    {line.length > 0 ? line : " "}
                  </span>
                ))}
              </pre>
            ) : null}

            {request?.args ? <pre className="approval-args">{JSON.stringify(request.args, null, 2)}</pre> : null}

            <footer className="approval-foot">
              {/*
                The id is passed explicitly rather than left to the library's default:
                with a team, two approvals can be open at the same step, and the resume
                is keyed by id so an answer lands on the question that was shown. A
                missing id here would degrade to "one unkeyed answer", which is only safe
                while a single question is pending.
              */}
              <button
                className="btn"
                onClick={() => void resolve({ outcome: "deny", note: "denied in the app" }, interrupt?.id)}
              >{t("拒绝")}</button>
              <button className="btn btn-primary" onClick={() => void resolve({ outcome: "allow" }, interrupt?.id)}>{t("允许这一次")}</button>
            </footer>
          </div>
        </CurrentThreadApproval>
      )
    },
  })

  return null
}

/** CopilotKit can retain an interrupt element after switching conversations. */
function CurrentThreadApproval({ children }: { children: ReactNode }) {
  useLocale()
  const { agent } = useAgent({ agentId: "lead" })
  const owner = useRef(agent.threadId)
  // Expert tool calls live in the expert's checkpoint, so a lead-message lookup
  // would incorrectly hide their approvals. Scope the card to its thread instead.
  return owner.current === agent.threadId ? <>{children}</> : null
}

/** Keyed off the leading character the diff format already carries. */
function diffLineClass(line: string): string {
  if (line.startsWith("+")) return "approval-diff-line approval-diff-add"
  if (line.startsWith("-")) return "approval-diff-line approval-diff-remove"
  if (line.startsWith("@@") || line.startsWith("…")) return "approval-diff-line approval-diff-hunk"
  return "approval-diff-line"
}
