import { useEffect, useState } from "react"
import { useAgent } from "@copilotkit/react-core/v2"

/**
 * A number that changes every time a run on this conversation's agent ends.
 *
 * The sidebar's panels read state the run itself writes - offloaded bodies, new
 * checkpoints - and none of them can tell from the client side that the figure
 * on screen is one turn old. So the run says so, and they re-read.
 *
 * `onRunFinalized` rather than the finished event, because it is the lifecycle's
 * own end: it fires for a run that paused on an approval and for one that
 * failed, and in both cases the graph has written something worth re-reading.
 *
 * `isReady` is the guard this hook's own documentation asks for: until the
 * runtime handshake resolves, `agent` is a placeholder that will be swapped for
 * the real instance, and a subscription laid on the placeholder would silently
 * belong to nothing.
 */
export function useRunNonce(): number {
  // Bound to the lead agent by name. With no `agentId` the shared instance is
  // resolved from the surrounding configuration, and this app registers a
  // `default` transport probe as well - subscribing to that would fire on runs
  // that touch no conversation at all.
  const { agent, isReady } = useAgent({ agentId: "lead" })
  const [nonce, setNonce] = useState(0)

  useEffect(() => {
    if (!isReady) return

    const subscription = agent.subscribe({
      onRunFinalized: () => {
        setNonce((value) => value + 1)
      },
    })

    return () => subscription.unsubscribe()
  }, [agent, isReady])

  return nonce
}
