import { CopilotChat, CopilotKit } from "@copilotkit/react-core/v2"
import "@copilotkit/react-core/v2/styles.css"
import { COPILOT_BASE_PATH } from "@orrery/shared"
import { ApprovalHost } from "../approvals/ApprovalHost"
import { OrreryChatView } from "./Conversation"
import { toolRowRenderer } from "./ToolRow"
import { LeftRail } from "../shell/LeftRail"
import { RightRail } from "../shell/RightRail"
import { moaBranchRenderer } from "../moa/BranchActivityRow"
import { agentTaskRenderer } from "../team/AgentTaskRow"
import { reviewRenderer } from "../team/ReviewRow"
import type { BootInfo } from "../../lib/boot"

/**
 * Three columns: what to do and where, the conversation, and what is running.
 *
 * The header used to claim "DeepSeek lead agent". That was a string, not a
 * state - after the provider registry it could sit there saying DeepSeek while
 * a gateway answered. What is in effect is now read from the harness and shown
 * where it is configured, and the header keeps only what is always true.
 */
export function ChatShell({ boot }: { boot: BootInfo }) {
  return (
    <CopilotKit
      runtimeUrl={`${boot.url}${COPILOT_BASE_PATH}`}
      headers={{ Authorization: `Bearer ${boot.token}` }}
      // `agent`, not `agentId`: CopilotKitProps extends the provider's props, so
      // agentId typechecks and is then ignored, leaving the UI silently bound to
      // the `default` agent.
      agent="lead"
      // Registered on the provider, whose props CopilotKitProps extends. That is
      // also exactly how `agentId` typechecked and did nothing, so this is
      // verified by looking at the chat rather than by looking at the types.
      renderActivityMessages={[moaBranchRenderer, agentTaskRenderer, reviewRenderer]}
      renderToolCalls={[toolRowRenderer]}
      showDevConsole={false}
    >
      {/* `dark` selects CopilotKit's dark variable sheet; app.css re-tints
          those variables to the solar-system palette. */}
      <div className="app-shell dark">
        <header className="app-header">
          <span className="app-title">Orrery</span>
        </header>
        <div className="app-body">
          <LeftRail boot={boot} />
          <main className="stage">
            {/*
              The conversation area is the newchat_and_chat.html prototype,
              landed as the `chatView` slot: our header (thread title + live
              status) and our composer, with CopilotKit still owning the
              transcript, streaming, tool calls, activity rows and the
              reasoning fold.
            */}
            <CopilotChat chatView={OrreryChatView} />
            <ApprovalHost />
          </main>
          <RightRail boot={boot} />
        </div>
      </div>
    </CopilotKit>
  )
}
