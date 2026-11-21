/**
 * The empty state: two lines of voice, no fine print.
 *
 * 「拨动星轨」 is the instrument's one motion - an orrery is not a telescope,
 * its whole point is that you turn it and the positions follow - and
 * 「让我们联结群星」 is what the turning is for: separate bodies read as one
 * system, which is what several models, a file tree and a conversation are
 * here to become.
 *
 * This used to carry the gate rules as its second line, on the argument that
 * the empty state is the last moment before a write when someone could still be
 * told. That argument is gone: the second line is now voice like the first, and
 * the contract is delivered where it actually bites - the approval card, which
 * names the resolved path, the risk level and the diff before anything runs. A
 * promise on an empty screen is weaker than a question at the moment it matters.
 *
 * Only the `welcomeMessage` slot is replaced, so CopilotKit still renders the
 * input and the suggestion view around it.
 */
export function OrreryWelcome() {
  return (
    <div className="welcome">
      <h1 className="welcome-title">拨动星轨</h1>
      <p className="welcome-note">让我们联结群星</p>
    </div>
  )
}
