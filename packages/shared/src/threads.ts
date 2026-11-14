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
}

export interface ThreadListResponse {
  threads: ThreadSummary[]
  /**
   * False when the list is empty because the checkpoint database could not be
   * read, rather than because the user has no conversations. An empty array
   * cannot express that difference and the difference matters to someone
   * checking whether their history is gone.
   */
  durable: boolean
}
