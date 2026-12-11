import process from "node:process"
import { Workspaces } from "../workspaces"
import { join } from "node:path"
import { MemorySaver, interrupt, type BaseCheckpointSaver } from "@langchain/langgraph"
import type { Interrupt as AguiInterrupt } from "@ag-ui/core"
import type {
  ApprovalDecision,
  ApprovalRequest,
  CheckpointState,
  CheckpointSummary,
  ContextModelUsage,
  ContextStats,
  ThreadSummary,
} from "@orrery/shared"
import { ContextStore } from "../context/store"
import { CoverageLedger } from "../context/coverage"
import { resolveContextPolicy } from "../context/policy"
import { createDistiller, type ManagedDistiller } from "../context/distiller"
import { log } from "../logger"
import { resolveDataDir, readOffloadConfig, type HarnessConfig } from "../config"
import { NodeSqliteSaver, type CheckpointedMessage } from "../persistence/checkpointer"
import { defaultPolicy } from "../permissions/defaults"
import {
  createChatModel,
  MissingProviderKey,
  ModelCannotDriveTools,
  ProviderNeedsConfiguration,
  providerIds,
  readModelConfig,
  readMoaLineup,
  UnknownProvider,
  type ModelConfig,
} from "../models/registry"
import { createMoaPanel } from "../moa/panel"
import { adaptTools, defaultToolRegistry, FindingsLedger, type CallScope } from "../tools"
import { loadTeam, teamFilePath } from "../team/config"
import { readSearchConfig } from "../search/config"
import type { Extensions } from '../extensions/manager'
import { extensionTools } from '../extensions/tools'
import type { ChangeJournal } from "../tasks/changes"
import { expertModel } from "../team/models"
import { writesToDisk } from "@orrery/shared"
import { createLeadRuntime, toAguiInterrupt, type LeadRuntime } from "./lead"

/**
 * Anything that is not an explicit allow is a denial. A malformed, missing or
 * unexpected resume answer must not become permission to write outside the
 * workspace - the whole point of asking is that silence means no.
 */
export function resumeToDecision(resumed: unknown): ApprovalDecision {
  const record = (resumed ?? null) as { outcome?: unknown; note?: unknown } | null
  const outcome = record?.outcome

  if (outcome === "allow") return { outcome: "allow" }

  // An explicit denial is a usable answer. Describing it as unusable makes the
  // agent tell the user their own "no" was malformed.
  if (outcome === "deny") {
    return typeof record?.note === "string" && record.note.length > 0
      ? { outcome: "deny", note: record.note }
      : { outcome: "deny", note: "denied by the user" }
  }

  if (typeof outcome === "string") {
    return { outcome: "deny", note: `unrecognised approval answer "${outcome}"` }
  }

  return { outcome: "deny", note: "no usable approval answer" }
}

/**
 * Pauses the graph and shows the human what would actually happen.
 *
 * `interrupt()` propagates by throwing, and the LangGraph docs warn against
 * catching it - so this sits outside any try block, and the adapter calls it
 * between two `invokeTool` passes rather than inside one.
 */
function askHuman(request: ApprovalRequest): ApprovalDecision {
  return resumeToDecision(
    interrupt({
      reason: "tool-approval",
      message: `${request.toolName}: ${request.summary}`,
      metadata: { ...request },
    }),
  )
}

/**
 * Everything the server needs from the graph layer, without handing it a
 * database handle.
 *
 * `lead` is null instead of throwing when no provider key is configured. The
 * sidecar has to start without a key: that is how the transport is tested, and a
 * missing key is a configuration state, not a crash. The echo agent stays
 * registered either way.
 */
/**
 * Why the lead agent could not be built, as a code rather than a sentence.
 *
 * The server turns this into what the user reads, so the wording lives in one
 * place and the cause stays comparable across logs, tests and languages.
 */
export type LeadUnavailability =
  | "no-provider-key"
  | "unknown-provider"
  | "provider-needs-configuration"
  | "model-cannot-drive-tools"
  | "no-context-store"
  | "startup-failed"

export interface HarnessServices {
  workspaces: Workspaces
  dispose?: () => Promise<void>
  lead: LeadRuntime | null
  /**
   * Why the lead agent is absent, or null when it exists.
   *
   * The server needs this and the log line does not: a webview bound to an agent
   * that was never registered throws on mount and shows a blank window, so the
   * absence has to be answered with something the user can read and act on.
   */
  leadUnavailable: LeadUnavailability | null
  /**
   * Reads what is already stored, which needs no permission to call a model - so
   * this works with no key at all. Empty when the checkpoint database would not
   * open, because then there is genuinely nothing durable to show.
   */
  listThreads: () => Promise<ThreadSummary[]>
  /**
   * False when the sidebar is empty because nothing durable could be read, as
   * opposed to empty because the user has no conversations yet. Those two states
   * look identical in the list and mean very different things to the person
   * watching for their history.
   */
  durable: boolean
  /**
   * The timeline behind the time-travel UI. Same availability rule as
   * `listThreads`: with no checkpoint database there is no history to inspect,
   * and these answer accordingly rather than throwing at the first click.
   */
  checkpoints: {
    list: (threadId: string, limit?: number) => Promise<CheckpointSummary[]>
    read: (threadId: string, checkpointId: string) => Promise<CheckpointState | undefined>
    /** False for another thread's id, which is what makes forking safe to expose. */
    owns: (threadId: string, checkpointId: string) => boolean
  }
  /**
   * The whole message list of a conversation's newest checkpoint, for putting the
   * transcript back on screen when CopilotKit's own in-memory store no longer has
   * it. `checkpoints.read` previews each message at 120 characters because it
   * labels a timeline row; this does not, because a replay that ends mid-sentence
   * is a corrupted transcript that looks intact.
   */
  messageLog: (threadId: string) => Promise<CheckpointedMessage[]>
  /**
   * The approval a conversation is still sitting on, in the shape the client is
   * shown. Empty when nothing is paused, and also when the checkpoint database
   * would not open - the two are answered the same way because the card is not
   * the thing that decides whether the write happens: the gate re-checks the
   * answer against the policy either way.
   */
  pendingInterrupts: (threadId: string) => Promise<AguiInterrupt[]>
  /**
   * Deletes a conversation out of both databases. Null when either one could not
   * be opened, because a delete that swept the checkpoints and left the cached
   * file bodies behind would take the conversation off the list while keeping on
   * disk the content the user meant to remove. "Cannot delete" is the honest
   * answer to that; a partial one is not.
   *
   * Like `listThreads`, it needs no provider key: deleting stored bytes is not a
   * question about the permission to call a model.
   */
  removeThread: ((threadId: string) => Promise<ConversationDeletion>) | null
  /**
   * What the external context manager did for one conversation. Null when the
   * store would not open, and the panel says so: an all-zero report would read
   * as "this conversation wasted nothing", which is a different claim.
   */
  contextStats: ((threadId: string) => ContextStats) | null
  /** Provider-reported usage from checkpoints, unavailable without durable storage. */
  modelUsage: ((threadId: string) => Promise<ContextModelUsage>) | null
}

/**
 * What the sweep did. The endpoint adds what it had to stop first: the graph
 * layer has no view of live runs, and giving it one would mean the checkpointer
 * knowing about HTTP.
 */
export interface ConversationDeletion {
  threadId: string
  removed: boolean
  conclusions: number
}

/**
 * A context store that will not open must not take the sidecar down with it. The
 * caller turns it into two honest degraded states - no lead agent, and no delete
 * rather than a half sweep - and neither one is a crash at boot.
 *
 * Its own file, separate from the checkpoints on purpose: one holds execution
 * state that must replay exactly, the other holds content the model chose not to
 * look at, and sharing a file means one migration can break the other.
 */
function tryOpenContextStore(database: string): ContextStore | undefined {
  try {
    const store = ContextStore.fromFilePath(database)
    log.info("context store open", { database })
    return store
  } catch (error) {
    log.error("context store unavailable", { database, detail: String(error) })
    return undefined
  }
}

/**
 * The identities a tool call arrives with, copied out of the run's config.
 *
 * Kept separate and exported because losing one of them fails silently in two
 * different directions. Without `conversationId` an expert opens no handle - the store is
 * keyed by conversation while its own checkpoint thread carries the `#<agent>` suffix, so
 * the tool answers "nothing stored here" and the expert falls back to guessing. Without
 * `agentId` the write guard asks the wrong question: "has anyone in this conversation seen
 * the file" instead of "has this writer seen it", which lets the lead's reading license an
 * expert's overwrite.
 */
export function scopeIdentity(scope: CallScope): { threadId?: string; conversationId?: string; agentId?: string } {
  return {
    ...(scope.threadId === undefined ? {} : { threadId: scope.threadId }),
    ...(scope.conversationId === undefined ? {} : { conversationId: scope.conversationId }),
    ...(scope.agentId === undefined ? {} : { agentId: scope.agentId }),
  }
}

export function tryCreateHarness(config: HarnessConfig, extras: { changes?: ChangeJournal; extensions?: Extensions } = {}): HarnessServices {
  const dataDir = resolveDataDir(config)
  const cwd = config.workspaceRoots[0] ?? process.cwd()

  // First, and outside the key check below: interrupts need a checkpointer to
  // exist at all, so losing durability is survivable while losing the agent is
  // not - and the sidebar has to keep answering when the agent cannot.
  let checkpointer: BaseCheckpointSaver
  const database = join(dataDir, "checkpoints.sqlite")
  try {
    checkpointer = NodeSqliteSaver.fromFilePath(database, cwd)
    log.info("checkpoints durable", { database })
  } catch (error) {
    checkpointer = new MemorySaver()
    log.error("checkpoint database unavailable, using in-memory saver", {
      database,
      detail: String(error),
    })
  }

  // Same file the lead agent offloads into, opened here rather than inside the
  // agent's own construction so that deleting a conversation works with no key
  // configured - a half-built harness can still be cleaned up.
  const contextDatabase = join(dataDir, "context.sqlite")
  const store = tryOpenContextStore(contextDatabase)

  // Narrowed once, so `durable`, the listing and the delete cannot disagree about it.
  const saver = checkpointer instanceof NodeSqliteSaver ? checkpointer : undefined
  const workspaces = new Workspaces(config.workspaceRoots, saver)
  const durable = saver !== undefined
  let distiller: ManagedDistiller | undefined
  let disposed = false
  const dispose = async () => { if (disposed) return; disposed = true; await distiller?.dispose(); store?.close(); saver?.close() }
  const listThreads = async (): Promise<ThreadSummary[]> => (saver ? await saver.listThreads() : [])
  const checkpoints = {
    list: async (threadId: string, limit?: number) =>
      saver ? await saver.listCheckpoints(threadId, limit) : [],
    read: async (threadId: string, checkpointId: string) =>
      saver?.readState(threadId, checkpointId),
    owns: (threadId: string, checkpointId: string) => saver?.owns(threadId, checkpointId) ?? false,
  }
  // Empty rather than null when there is no durable saver: an in-memory
  // checkpointer has nothing to replay across a restart by definition, and the
  // caller's fallback for "no messages" is the same screen it shows today.
  const messageLog = async (threadId: string): Promise<CheckpointedMessage[]> =>
    saver ? await saver.readMessageLog(threadId) : []
  const pendingInterrupts = async (threadId: string): Promise<AguiInterrupt[]> =>
    saver ? (await saver.readPendingInterrupts(threadId)).map(toAguiInterrupt) : []
  const removeThread =
    saver && store
      ? async (threadId: string): Promise<ConversationDeletion> => {
          // Asked before the sweep: afterwards both a delete and a mistake are
          // answered by the same empty table.
          const had = saver.hasThread(threadId)
          await distiller?.cancelThread(threadId)
          await saver.deleteThread(threadId)
          workspaces.forget(threadId)
          const { conclusions } = store.deleteThread(threadId)

          return { threadId, removed: had || conclusions > 0, conclusions }
        }
      : null
  const contextStats = store ? (threadId: string): ContextStats => ({
    ...store.stats(threadId), distillQueue: distiller?.status(threadId) ?? { queued: 0, active: 0 },
  }) : null
  const modelUsage = saver ? (threadId: string): Promise<ContextModelUsage> => saver.modelUsage(threadId) : null

  let modelConfig: ModelConfig
  try {
    modelConfig = readModelConfig()
  } catch (error) {
    if (error instanceof MissingProviderKey) {
      log.warn("lead agent disabled: no provider key", { detail: error.message })
      return {
        lead: null,
        leadUnavailable: "no-provider-key",
        workspaces,
        listThreads,
        durable,
        checkpoints,
        messageLog,
        pendingInterrupts,
        removeThread,
        contextStats,
        modelUsage,
        dispose,
      }
    }

    if (error instanceof UnknownProvider) {
      // A name that is not registered is a typo in a configuration file, not a
      // broken build, and the list of what *is* registered is the whole answer.
      log.warn("lead agent disabled: unknown provider", { detail: error.message, known: providerIds() })
      return {
        lead: null,
        leadUnavailable: "unknown-provider",
        workspaces,
        listThreads,
        durable,
        checkpoints,
        messageLog,
        pendingInterrupts,
        removeThread,
        contextStats,
        modelUsage,
        dispose,
      }
    }

    if (error instanceof ProviderNeedsConfiguration) {
      // The 自定义 endpoint case: a profile with nothing to fall back on and a
      // blank field. It reads as a filled-in configuration that silently used
      // an SDK default instead - a different vendor, a different model - so it
      // is refused by variable name, and the message is the fix.
      log.warn("lead agent disabled: provider needs configuration", { detail: error.message })
      return {
        lead: null,
        leadUnavailable: "provider-needs-configuration",
        workspaces,
        listThreads,
        durable,
        checkpoints,
        messageLog,
        pendingInterrupts,
        removeThread,
        contextStats,
        modelUsage,
        dispose,
      }
    }

    log.error("lead agent disabled", { detail: String(error) })
    return {
      lead: null,
      leadUnavailable: "startup-failed",
      workspaces,
      listThreads,
      durable,
      checkpoints,
      messageLog,
      pendingInterrupts,
      removeThread,
      contextStats,
      modelUsage,
      dispose,
    }
  }

  if (!store) {
    // Not an optional extra: the system prompt explains the offload markers and
    // names `search_conclusions`, so an agent running without the store would
    // point the user at an index that cannot exist.
    log.error("lead agent disabled: context store unavailable")
    return {
      lead: null,
      leadUnavailable: "no-context-store",
      workspaces,
      listThreads,
      durable,
      checkpoints,
      messageLog,
      pendingInterrupts,
      removeThread,
      contextStats,
      modelUsage,
      dispose,
    }
  }

  try {
    const offload = readOffloadConfig()
    const leadBudget = resolveContextPolicy(offload, "lead", modelConfig.provider + ":" + modelConfig.model)
    const model = createChatModel({ ...modelConfig, ...(leadBudget.responseReserveTokens > 0 ? { maxTokens: leadBudget.responseReserveTokens } : {}) })

    // Absent when the operator turned MoA off, and then also absent from the
    // tool list: the lead should not have a half-working second opinion to reach for.
    const lineup = readMoaLineup()
    const panel = lineup ? createMoaPanel(lineup) : undefined
    // One ledger for the delivery gate: the reviewer's `report_findings` writes into it and
    // the supervisor's review round reads it out. Two objects would mean a gate that
    // reviews nothing while a model waits for its own findings to be acted on.
    const findings = new FindingsLedger()
    const search = readSearchConfig().config
    const registry = defaultToolRegistry({ store, ...(panel ? { panel } : {}), findings, ...(search ? { search } : {}) })
    if (extras.extensions) for (const tool of extensionTools(extras.extensions)) registry.add(tool)

    // One ledger, shared by the view that fills it and the tool that reads it.
    // Two objects would guarantee the two halves disagree about what the model
    // can see, which is the answer the write guard is built on.
    const coverage = new CoverageLedger()

    const contextFor = (scope: CallScope, cwd: string, workspaceRoots: string[]) => ({
      changes: extras.changes,
      requireChangeJournal: true,
      cwd,
      coverage,
      // The gate's ledger, so a write by any agent is an artifact the reviewer is asked
      // about - not only the ones that happen to appear in the lead's transcript.
      findings,
      // The directory named here is never created and never written: measured on
      // this machine, `core.hooksPath` pointing at a path with no hooks in it
      // simply runs no hook, and that is the whole job it has to do.
      policy: { ...defaultPolicy(workspaceRoots), denyWritePathPrefixes: [join(dataDir, 'plugins')], hooklessDir: join(dataDir, "no-hooks") },
      requestApproval: askHuman,
      ...scopeIdentity(scope),
      ...(scope.signal ? { signal: scope.signal } : {}),
      ...(scope.writer ? { writer: scope.writer } : {}),
    })

    // A model call per index entry is a real spend, so it is the one part of the
    // context manager an operator can turn off without disabling offload itself.
    distiller =
      offload.distillation === false
        ? undefined
        : createDistiller({
            model,
            store,
            budget: {
              // Undefined falls through to the distiller's own defaults, which are sized
              // as a safety net (§9.5); an operator only sets these to move the line.
              ...(offload.distillMaxEntries === undefined ? {} : { maxEntries: offload.distillMaxEntries }),
              ...(offload.distillMaxTokens === undefined ? {} : { maxTokens: offload.distillMaxTokens }),
              ...(offload.distillMaxConcurrent === undefined ? {} : { maxConcurrent: offload.distillMaxConcurrent }),
              ...(offload.distillTimeoutMs === undefined ? {} : { timeoutMs: offload.distillTimeoutMs }),
              ...(offload.distillMaxQueued === undefined ? {} : { maxQueued: offload.distillMaxQueued }),
            },
          })

    /*
     * Collaboration is off unless `team.json` says otherwise and validates. When it
     * is on but broken - an expert whose provider vanished, say - the run stays on
     * today's single-agent path with a warning rather than failing to start: the
     * conversation still works, and the log names the row to fix. Turning a
     * misconfigured team into a dead sidecar would be the worse failure.
     */
    const teamLoad = loadTeam(teamFilePath(dataDir))
    const teamEnabled = teamLoad.team.enabled && teamLoad.error === undefined

    if (teamLoad.team.enabled && teamLoad.error !== undefined) {
      log.warn("collaboration is enabled but not usable; running without a team", { detail: teamLoad.error })
    }

    log.info("lead agent enabled", {
      model: modelConfig.model,
      provider: modelConfig.provider,
      tools: registry.list().map((tool) => tool.name),
      workspaceRoots: config.workspaceRoots,
      contextStore: { database: contextDatabase, cwd, distiller: Boolean(distiller), ...offload },
      moa: lineup ? { references: lineup.references.map((role) => role.profileId), aggregator: lineup.aggregator.profileId } : false,
      team: teamEnabled
        ? {
            enabled: true,
            experts: teamLoad.team.experts
              .filter((expert) => expert.enabled)
              .map((expert) => ({
                id: expert.id,
                provider: expert.model?.provider ?? "（未指定）",
                model: expert.model?.model ?? "（未指定）",
                capabilities: expert.capabilities,
                writes: writesToDisk(expert),
                reviews: expert.triggers.beforeDelivery,
              })),
          }
        : { enabled: false },
    })

    return {
      lead: workspaces.runtime(({ cwd, workspaceRoots }) => {
        const scopedContext = (scope: CallScope) => contextFor(scope, cwd, workspaceRoots)
        return createLeadRuntime({
          model,
          tools: adaptTools(registry, scopedContext),
          checkpointer,
          context: { store, cwd, coverage, ...(distiller ? { distiller } : {}), ...offload,
            agentModels: Object.fromEntries([["lead", modelConfig.provider + ":" + modelConfig.model],
              ...teamLoad.team.experts.filter((expert) => expert.model).map((expert) =>
                [expert.id, expert.model!.provider + ":" + expert.model!.model])]),
          },
          ...(teamEnabled
            ? {
                team: {
                  team: teamLoad.team,
                  toolRegistry: registry,
                  // The gate's ledger, the same object the reviewer's tool writes into.
                  findings,
                  // So the re-check resolves a path exactly the way the tools did: the same
                  // roots, the same cwd, and no line counted in a file nobody could write.
                  reviewRoots: { cwd, workspaceRoots },
                  // The same context factory, so an expert's tool call is guarded,
                  // approval-asked and ledger-published exactly like the lead's.
                  toolsFor: (subset) => adaptTools(subset, scopedContext),
                  modelFor: (agentId) => {
                    const expert = teamLoad.team.experts.find((candidate) => candidate.id === agentId)
                    if (expert === undefined) throw new Error(`团队里没有 ${agentId}`)

                    return expertModel(expert)
                  },
                },
              }
            : {}),
        })
      }),
      leadUnavailable: null,
      workspaces,
      listThreads,
      durable,
      checkpoints,
      messageLog,
      pendingInterrupts,
      removeThread,
      contextStats,
      modelUsage,
      dispose,
    }
  } catch (error) {
    if (error instanceof ModelCannotDriveTools) {
      // A configuration state with a specific fix, not a broken build: saying
      // "failed to start" here sends someone hunting a stack trace.
      log.warn("lead agent disabled: model cannot drive tools", { detail: error.message })
      return {
        lead: null,
        leadUnavailable: "model-cannot-drive-tools",
        workspaces,
        listThreads,
        durable,
        checkpoints,
        messageLog,
        pendingInterrupts,
        removeThread,
        contextStats,
        modelUsage,
        dispose,
      }
    }

    if (error instanceof ProviderNeedsConfiguration) {
      // Reachable again here rather than only in the first try, and not by
      // repetition: this one comes from the panel's own variables, which
      // `readMoaLineup` reads after the lead's model has already been accepted.
      log.warn("lead agent disabled: provider needs configuration", { detail: error.message })
      return {
        lead: null,
        leadUnavailable: "provider-needs-configuration",
        workspaces,
        listThreads,
        durable,
        checkpoints,
        messageLog,
        pendingInterrupts,
        removeThread,
        contextStats,
        modelUsage,
        dispose,
      }
    }

    log.error("lead agent disabled", { detail: String(error) })
    return {
      lead: null,
      leadUnavailable: "startup-failed",
      workspaces,
      listThreads,
      durable,
      checkpoints,
      messageLog,
      pendingInterrupts,
      removeThread,
      contextStats,
      modelUsage,
      dispose,
    }
  }
}
