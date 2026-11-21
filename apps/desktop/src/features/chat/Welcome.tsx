/**
 * The empty state: the instrument's one motion, then the rules.
 *
 * Two lines because they do different jobs. 「拨动星轨」 is the brand voice -
 * an orrery is not a telescope, its whole point is that you turn it and the
 * positions follow, which is what the agent does with a task. It claims
 * nothing, so it can sit in a display heading without needing to be defensible.
 *
 * The second line is the defensible part, and the reason the empty state is
 * worth two lines at all: it is the only moment before the first write to say
 * where the agent acts without asking. It is a claim that can be checked
 * against the gates (read and workspace-write are automatic; outside-write,
 * execute and egress ask), which is the standard this app holds its copy to -
 * a sentence stays if removing it would let someone act on a wrong expectation.
 *
 * Only the `welcomeMessage` slot is replaced, so CopilotKit still renders the
 * input and the suggestion view around it.
 */
export function OrreryWelcome() {
  return (
    <div className="welcome">
      <h1 className="welcome-title">拨动星轨</h1>
      <p className="welcome-note">工作区内直接动手；越出工作区、执行命令或联网，会先问你。</p>
    </div>
  )
}
