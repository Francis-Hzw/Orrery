import { CopilotKit } from "@copilotkit/react-core/v2"
import "@copilotkit/react-core/v2/styles.css"
import { COPILOT_BASE_PATH } from "@orrery/shared"
import { toolRowRenderer } from "./ToolRow"
import { WorkspaceShell } from "../shell/WorkspaceShell"
import { moaBranchRenderer } from "../moa/BranchActivityRow"
import { agentTaskRenderer } from "../team/AgentTaskRow"
import { reviewRenderer } from "../team/ReviewRow"
import type { BootInfo } from "../../lib/boot"
import { PluginProvider } from '../plugins/PluginProvider'
import { ComposerDraftProvider } from './ComposerDraft'

/** Keep the transport and message renderers independent of workspace layout. */
export function ChatShell({ boot, onBootChanged }: { boot: BootInfo; onBootChanged: (boot: BootInfo) => void }) {
  return (
    <CopilotKit runtimeUrl={boot.url + COPILOT_BASE_PATH} headers={{ Authorization: "Bearer " + boot.token }}
      agent="lead" renderActivityMessages={[moaBranchRenderer, agentTaskRenderer, reviewRenderer]}
      renderToolCalls={[toolRowRenderer]} showDevConsole={false}>
      <ComposerDraftProvider><PluginProvider boot={boot}><WorkspaceShell boot={boot} onBootChanged={onBootChanged} /></PluginProvider></ComposerDraftProvider>
    </CopilotKit>
  )
}
