import type { z } from "zod"
import type { ApprovalDecision, ApprovalRequest } from "@orrery/shared"
import type { CoverageLedger } from "../context/coverage"
import type { FindingsLedger } from "./findings"
import type { ChangeJournal } from "../tasks/changes"
import { assess, type PermissionPolicy, type RiskDecision, type ToolRiskSpec } from "../permissions/risk"

export interface ToolContext {
  changes?: ChangeJournal
  requireChangeJournal?: boolean
  policy: PermissionPolicy
  /**
   * Where relative paths and commands resolve. Always one of the workspace
   * roots, never something a caller chose - an outside `cwd` is a path argument
   * and has to earn its own approval.
   */
  cwd: string
  /**
   * Which conversation this call belongs to. The context store keeps cached
   * observations, and reading another thread's cache would import a stale
   * understanding of a different project into this one - a failure the user
   * cannot see. So the store scopes every read by this, and a context tool
   * without it says so rather than quietly returning everything.
   */
  threadId?: string
  /**
   * Which conversation's stored conclusions this call may read. Usually the same as
   * threadId, and different for an expert: its checkpoints are per-agent (so time
   * travel and deletion stay separable) while the handles it was given point at the
   * conversation that produced them. Without this split, an expert can never reopen
   * anything - measured, not theorised.
   */
  conversationId?: string
  /**
   * Which agent is acting, when there is more than one in the conversation. The write
   * guard asks "has this agent seen the file", not "has anyone", so an answer that
   * licenses a writer from another agent's reading is the failure this names.
   */
  agentId?: string
  /**
   * What the model was shown about each file when the prompt for this call was
   * built. `write_file` needs it to refuse replacing a file the agent only read
   * in part, and it has to come from the view rather than be re-derived here -
   * two answers to "what can it see" is how one of them ends up wrong.
   */
  coverage?: CoverageLedger
  /**
   * The delivery gate's ledger. `write_file` and `edit_file` record what they changed
   * here, because the gate has to review the artifacts of *every* agent - an expert's
   * writes are invisible to the lead's transcript, and a gate built on that transcript
   * would review only the lead's own edits.
   */
  findings?: FindingsLedger
  /**
   * Aborting must actually stop the process tree, not just stop reading its
   * output: the run is being cancelled by a user who pressed stop.
   */
  signal?: AbortSignal
  /**
   * Pushes onto the graph's custom stream, so a long tool can report progress
   * while it runs instead of going silent until it returns.
   *
   * This is the writer LangGraph hands the tool runtime. `dispatchCustomEvent`
   * is the documented alternative and does not work here: it ends in
   * `callbackManager.handleCustomEvent?.()`, and nothing in langgraph installs
   * that handler, so the call resolves happily and streams nothing at all.
   */
  writer?: (chunk: unknown) => void
  /**
   * Asks a human about a call the gates rated `ask`. Absent means nobody can
   * answer, and the call is reported back to the model as pending rather than
   * run. The decision returned here goes back through `invokeTool`, so
   * approving never unlocks a `block`.
   */
  requestApproval?: (request: ApprovalRequest) => ApprovalDecision | Promise<ApprovalDecision>
}

export type ToolOutcome =
  | { status: "ok"; tool: string; data: unknown }
  | { status: "needs-approval"; tool: string; request: ApprovalRequest }
  /**
   * `by` distinguishes two refusals the model must not conflate: a policy block
   * is permanent and retrying is pointless, while a human denial is one answer
   * to one call and may change next time.
   */
  | { status: "refused"; tool: string; reason: string; level: RiskDecision["level"]; by: "policy" | "human" }
  | { status: "error"; tool: string; message: string }

export interface ToolDefinition {
  name: string
  description: string
  parameters: z.ZodType
  risk: ToolRiskSpec
  /**
   * What the call would do, in the form a person can read: a diff, a destination,
   * a count. Only asked when the gate is `ask`, and only to put the answer on the
   * card - it never runs the effect, and a tool that cannot describe itself is
   * approved on its summary alone.
   */
  preview?: (args: Record<string, unknown>, ctx: ToolContext) => Promise<string>
  /**
   * Runs only after `invokeTool` has produced a decision that permits it. The
   * decision is passed in so a tool can use `execArgv` rather than re-deriving
   * what it is allowed to do.
   */
  execute(args: Record<string, unknown>, ctx: ToolContext, decision: RiskDecision): Promise<unknown>
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>()

  constructor(definitions: ToolDefinition[] = []) {
    for (const definition of definitions) this.add(definition)
  }

  add(definition: ToolDefinition): this {
    if (this.tools.has(definition.name)) throw new Error(`tool ${definition.name} is already registered`)
    this.tools.set(definition.name, definition)
    return this
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name)
  }

  list(): ToolDefinition[] {
    return [...this.tools.values()]
  }
}

export interface ToolCall {
  callId: string
  name: string
  args: Record<string, unknown>
}

/**
 * A preview that fails is not a reason to withhold the question. The card says
 * what went wrong, so a tool's own bug cannot pass for an approval with nothing
 * to approve.
 */
async function describe(
  definition: ToolDefinition,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  try {
    return (await definition.preview?.(args, ctx)) ?? "(这个工具没有提供预览)"
  } catch (error) {
    return `无法预览：${error instanceof Error ? error.message : String(error)}`
  }
}

/**
 * The only path from a tool call to a side effect. Assessment happens here and
 * nowhere else, so a tool cannot be reached without a decision, and a `block`
 * cannot be talked out of by an approval: only the gate decides that.
 */
export async function invokeTool(
  registry: ToolRegistry,
  call: ToolCall,
  ctx: ToolContext,
  approved?: ApprovalDecision,
): Promise<ToolOutcome> {
  const definition = registry.get(call.name)
  // Relative arguments are judged from the run's workspace, so the assessment
  // and the execution below agree on what `src/a.ts` means.
  const decision = assess(definition?.risk, call.args, { ...ctx.policy, cwd: ctx.cwd })

  if (!definition) {
    return { status: "refused", tool: call.name, reason: decision.reason, level: decision.level, by: "policy" }
  }

  const parsed = definition.parameters.safeParse(call.args)
  if (!parsed.success) {
    return {
      status: "error",
      tool: call.name,
      message: `invalid arguments: ${parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ")}`,
    }
  }

  if (decision.gate === "block") {
    return {
      status: "refused",
      tool: call.name,
      reason: decision.reason,
      level: decision.level,
      by: "policy",
    }
  }

  if (decision.gate === "ask") {
    if (!approved) {
      return {
        status: "needs-approval",
        tool: call.name,
        request: {
          callId: call.callId,
          toolName: call.name,
          level: decision.level,
          gate: decision.gate,
          reason: decision.reason,
          summary: decision.summary,
          args: call.args,
          // Carried from the call's own scope, not guessed from context: with a team,
          // "who wants to do this" is part of what the person is answering.
          ...(ctx.agentId === undefined ? {} : { agent: ctx.agentId }),
          ...(definition.preview
            ? { preview: await describe(definition, parsed.data as Record<string, unknown>, ctx) }
            : {}),
        },
      }
    }
    if (approved.outcome === "deny") {
      return {
        status: "refused",
        tool: call.name,
        reason: approved.note ? `user denied: ${approved.note}` : "user denied this call",
        level: decision.level,
        by: "human",
      }
    }
  }

  try {
    const data = await definition.execute(parsed.data as Record<string, unknown>, ctx, decision)
    return { status: "ok", tool: call.name, data }
  } catch (error) {
    return { status: "error", tool: call.name, message: error instanceof Error ? error.message : String(error) }
  }
}
