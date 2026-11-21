import { CopilotChat, CopilotKit } from "@copilotkit/react-core/v2"
import "@copilotkit/react-core/v2/styles.css"
import { COPILOT_BASE_PATH } from "@orrery/shared"
import { ApprovalHost } from "../approvals/ApprovalHost"
import { ReasoningHeader } from "./ReasoningHeader"
import { LeftRail } from "../shell/LeftRail"
import { RightRail } from "../shell/RightRail"
import { moaBranchRenderer } from "../moa/BranchActivityRow"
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
      renderActivityMessages={[moaBranchRenderer]}
      showDevConsole={false}
    >
      <div className="app-shell">
        <header className="app-header">
          <span className="app-title">Orrery</span>
        </header>
        <div className="app-body">
          <LeftRail boot={boot} />
          <main className="stage">
            {/*
              Two slots deep, and only the innermost part of it: `CopilotChat`
              takes a `chatView`, that view takes a `messageView`, and the
              message view is what renders a reasoning block. The block itself
              is CopilotKit's - it opens while the model thinks and folds when
              the answer arrives - and only its header is replaced, because the
              default one is hardcoded English and times the thinking from when
              it mounts, which would print "Thought for 0s" on a conversation
              replayed from the checkpoint. See ReasoningHeader.
            */}
            <CopilotChat
              chatView={(props) => (
                <CopilotChat.View {...props} messageView={{ reasoningMessage: { header: ReasoningHeader } }} />
              )}
            />
            <ApprovalHost />
          </main>
          <RightRail boot={boot} />
        </div>
      </div>
    </CopilotKit>
  )
}
