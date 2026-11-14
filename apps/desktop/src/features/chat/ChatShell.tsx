import { CopilotChat, CopilotKit } from "@copilotkit/react-core/v2"
import "@copilotkit/react-core/v2/styles.css"
import { COPILOT_BASE_PATH } from "@orrery/shared"
import { ApprovalHost } from "../approvals/ApprovalHost"
import { ThreadSidebar } from "../threads/ThreadSidebar"
import type { BootInfo } from "../../lib/boot"

export function ChatShell({ boot }: { boot: BootInfo }) {
  return (
    <CopilotKit
      runtimeUrl={`${boot.url}${COPILOT_BASE_PATH}`}
      headers={{ Authorization: `Bearer ${boot.token}` }}
      // `agent`, not `agentId`: CopilotKitProps extends the provider's props, so
      // agentId typechecks and is then ignored, leaving the UI silently bound to
      // the `default` agent.
      agent="lead"
      showDevConsole={false}
    >
      <div className="app-shell">
        <header className="app-header">
          <span className="app-title">Orrery</span>
          <span className="app-note">DeepSeek lead agent · 会话已持久化 · 左侧时间线可回溯到任一步</span>
        </header>
        <div className="app-body">
          <ThreadSidebar boot={boot} />
          <main className="app-chat">
            <CopilotChat />
            <ApprovalHost />
          </main>
        </div>
      </div>
    </CopilotKit>
  )
}
