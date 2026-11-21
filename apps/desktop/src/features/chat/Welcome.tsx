/**
 * The empty state: one line of voice, and its translation under it.
 *
 * 「让我们联结群星」 says what the instrument is for - separate bodies read as
 * one system, which is what several models, a file tree and one conversation
 * are here to become. The line under it is the same sentence in English, set in
 * a script face so it reads as voice rather than as information: it is not a
 * second thing to know, and the type carries that distinction so the copy does
 * not have to.
 *
 * This is the app's one deliberate exception to "no English on screen". The
 * rule exists because the English that used to be here was library chrome
 * nobody chose - a disclaimer and a welcome line that shipped with CopilotKit.
 * A translation the design asked for is a different thing; §7 of the docs says
 * so explicitly, so the next agent does not "fix" this back.
 *
 * Earlier versions of this screen carried the gate contract as the second line
 * (「工作区内直接动手；越出工作区、执行命令或联网，会先问你。」). That is delivered by
 * the approval card now, at the moment it bites, with the resolved path, the
 * risk level and the diff - a promise on an empty screen is weaker than a
 * question at the decision.
 *
 * Only the `welcomeMessage` slot is replaced, so CopilotKit still renders the
 * input and the suggestion view around it.
 */
export function OrreryWelcome() {
  return (
    <div className="welcome">
      <h1 className="welcome-title">让我们联结群星</h1>
      <p className="welcome-note">Let us connect the stars</p>
    </div>
  )
}
