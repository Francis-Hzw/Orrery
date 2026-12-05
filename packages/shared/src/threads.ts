/**
 * What the sidecar reports about stored conversations, for the sidebar.
 *
 * Shared because both ends speak it: the harness builds these from checkpoint
 * blobs and the webview renders them. Declaring the shape twice in a localhost
 * app is how a packaged build ends up reading `undefined` off a renamed field.
 */

export interface ThreadSummary {
  threadId: string
  /** The checkpoint's own timestamp: when the thread last did something. */
  updatedAt: string
  /** Graph steps recorded, a rough "how far did this get". */
  step: number
  /** The user's first message, collapsed and truncated. Empty if there was none. */
  title: string
  messages: number
  /**
   * The workspace root this conversation was born in, recorded at its first
   * checkpoint. Absent for conversations that predate the record - the sidebar
   * groups them apart rather than guessing a folder they never named.
   */
  workspace?: string
}

/** All executing conversations, independent of the selected workspace. */
export interface RunningTask {
  threadId: string
  title: string
  workspace?: string
  startedAt: string
  runs: number
  stopping: boolean
}
export interface RunningTasksResponse { tasks: RunningTask[] }

export interface ThreadListResponse {
  threads: ThreadSummary[]
  /**
   * False when the list is empty because the checkpoint database could not be
   * read, rather than because the user has no conversations. An empty array
   * cannot express that difference and the difference matters to someone
   * checking whether their history is gone.
   */
  durable: boolean
  /**
   * The workspace the harness is serving now. The sidebar groups conversations
   * by the workspace each was born in and puts this one first, so switching
   * projects never buries the active one under older work.
   */
  workspace: string
}

/**
 * One recorded step of a thread's history, cheap enough to list many of.
 *
 * Deliberately excludes message content: every checkpoint blob holds the whole
 * message list up to that point, so a list that deserialised them would read
 * O(steps x messages) bytes to fill a sidebar. The metadata blob is small, so
 * this reads metadata only and leaves the state for the detail call.
 */
export interface CheckpointSummary {
  checkpointId: string
  parentCheckpointId: string | null
  step: number
  /** How the checkpoint was created: input, loop, update or fork. */
  source: string
  ts: string
  /** Pending task writes recorded against it - a rough sign of what happened. */
  writes: number
}

export interface CheckpointMessagePreview {
  kind: string
  text: string
  /** Tool names the assistant asked to call at this point. */
  toolCalls: string[]
}

/** The state at one checkpoint, for the detail pane. One deserialisation. */
export interface CheckpointState {
  checkpointId: string
  step: number
  source: string
  ts: string
  messageCount: number
  messages: CheckpointMessagePreview[]
}

export interface CheckpointListResponse {
  checkpoints: CheckpointSummary[]
}

export interface CheckpointStateResponse {
  state?: CheckpointState
}

/**
 * What a delete reports back.
 *
 * `removed` decides the status code, and it is why the response is not a bare
 * ok: "I deleted nothing" and "there was nothing there to delete" look identical
 * otherwise, and only one of them means a wrong id was sent. `conclusions` is
 * the part the user cannot see in the sidebar - the file bodies the context
 * manager had taken out of the window - and reporting it is how the sweep
 * proves it covered both databases.
 */
export interface ThreadDeleteResponse {
  threadId: string
  removed: boolean
  /** Offloaded index entries cleared along with the conversation. */
  conclusions: number
  /** Turns that were streaming when the delete arrived, and were stopped first. */
  runsAborted: number
  /**
   * How many of those did not confirm they stopped within the grace period, so
   * they may still write a checkpoint and bring the conversation back. Named
   * rather than swallowed: a ghost row the UI never warned about reads as a new
   * bug, and this one is a known limit of an abort that a stuck request ignores.
   */
  runsUnsettled: number
}

/**
 * Setting one says "the next message continues from this step". It is consumed
 * by the next run rather than remembered, because a thread silently anchored to
 * the past is far worse than one that has to be pointed there again.
 */
export interface ResumePointRequest {
  checkpointId: string | null
}

export interface ResumePointResponse {
  /** The thread that will be resumed, or null when the point was cleared. */
  threadId: string
  checkpointId: string | null
  /** False when the checkpoint does not belong to this thread - which is refused, not ignored. */
  accepted: boolean
  reason?: string
}

