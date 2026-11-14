import { useInterrupt } from "@copilotkit/react-core/v2"
import type { ApprovalRequest } from "@orrery/shared"

/**
 * The approval card is only worth clicking if it shows what would actually
 * happen. `metadata` carries the harness `ApprovalRequest`, whose `summary` is
 * the resolved path or command line rather than the model's paraphrase of it,
 * and whose `preview` is the line diff the tool computed before anything ran.
 */
export function ApprovalHost() {
  useInterrupt({
    render: ({ interrupt, resolve }) => {
      const request = interrupt?.metadata as unknown as ApprovalRequest | undefined

      return (
        <div className="approval-card" role="alertdialog" aria-label="需要你的确认">
          <header>
            <span className="approval-tool">{request?.toolName ?? interrupt?.reason ?? "工具调用"}</span>
            <span className={`approval-level approval-level-${request?.level ?? "unknown"}`}>
              {request?.level ?? "unknown"}
            </span>
          </header>

          <p className="approval-effect">{request?.summary ?? interrupt?.message ?? "(no effect described)"}</p>
          <p className="approval-reason">{request?.reason ?? "the gates rated this call as needing a person"}</p>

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

          <footer>
            <button className="approval-deny" onClick={() => void resolve({ outcome: "deny", note: "denied in the app" })}>
              拒绝
            </button>
            <button className="approval-allow" onClick={() => void resolve({ outcome: "allow" })}>
              允许这一次
            </button>
          </footer>
        </div>
      )
    },
  })

  return null
}

/** Keyed off the leading character the diff format already carries. */
function diffLineClass(line: string): string {
  if (line.startsWith("+")) return "approval-diff-line approval-diff-add"
  if (line.startsWith("-")) return "approval-diff-line approval-diff-remove"
  if (line.startsWith("@@") || line.startsWith("…")) return "approval-diff-line approval-diff-hunk"
  return "approval-diff-line"
}
