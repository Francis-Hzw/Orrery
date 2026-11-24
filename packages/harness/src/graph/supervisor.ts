import { Annotation, END, MemorySaver, START, StateGraph, messagesStateReducer, type BaseCheckpointSaver } from "@langchain/langgraph"
import { ToolMessage } from "@langchain/core/messages"
import type { BaseMessage } from "@langchain/core/messages"
import type { RunnableConfig } from "@langchain/core/runnables"

/**
 * The supervisor graph: the lead agent, one hop node, one refusal node.
 *
 * Why this shape, and why so few nodes. `Command({goto, graph: Command.PARENT})`
 * - handing control from inside the lead's own graph to a sibling node - does not
 * *validate*: the compiler answers `UNREACHABLE_NODE`, because a dynamic exit is
 * not a declared edge and nothing downstream looks reachable. What works is the
 * boring version:
 *
 * ```
 *   lead graph ends a turn with pending -> "expert" | "refuse" | END
 *   "expert"                            -> runs that expert, closes the unanswered
 *                                          tool call with a ToolMessage, back to lead
 * ```
 *
 * **How the lead ends a turn with `pending` set is still unresolved, and three
 * plausible mechanisms are measured dead in langgraphjs 1.7.3** (each was tested,
 * not reasoned about - see §8.2 of 项目详细说明):
 *
 * 1. `tool -> Command({goto: END})`: ignored. `react_agent_executor.js:327` wires
 *    `tools` back to the model with a **static** edge; adding `returnDirect: true`
 *    installs a conditional edge at `:314`, but that router looks for a *ToolMessage*
 *    named after the tool, which a bare Command carries none of. Observed: the lead
 *    produced its final answer before the expert ever ran.
 * 2. `tool -> Command({graph: PARENT, goto: [Send("expert", …)]})`: this is the one
 *    branch ToolNode forwards (`tool_node.js:252`), and the hop did fire - but the
 *    Send payload **replaces** the parent's channels. The resulting transcript was
 *    `tool:EXPERT-OUT | ai:FINAL-ANSWER`: the user turn and the assistant message
 *    holding the tool call were gone, leaving a ToolMessage answering a call that no
 *    longer exists.
 * 3. `postModelHook -> Command({goto: END, update: {pending}})`: also ignored. The
 *    hook's conditional edge (`:268`) recomputes its destination from `messages`,
 *    finds the unanswered tool call, and routes to `tools` anyway. Observed order:
 *    `hook -> delegate-tool-ran -> expert`.
 *
 * What is left is for the **lead graph itself** to make that decision - a
 * three-node hand-built agent (model / tools / delegate-exit) whose router checks
 * the last message for a `delegate` call, instead of `createReactAgent` doing it.
 * That costs the three things the executor was quietly providing (reasoning
 * ordering, the approval position between tool calls, streamed tool-argument
 * accumulation), all of which `lead.ts` already implements on the consumer side and
 * which would then need re-verification rather than re-implementation.
 *
 * **One hop node rather than one per expert, deliberately.** `addNode(name)` with a
 * runtime `string` widens the builder's node-name union to `string`, and every edge
 * added after that stops being checked - a typo in an expert id, or a route to a
 * node that does not exist, would compile happily and fail at run time as a
 * silently inert graph. Node names here are literals; the expert's *identity* is
 * data read from state inside the hop node.
 *
 * The cost, measured rather than guessed: when an expert interrupts for approval,
 * resuming re-runs the enclosing node - only this one, the lead is not re-entered -
 * and the nested expert resumes from its own checkpoint. So whatever the hop node
 * does before delegating has to be side-effect-free. It is: it reads state.
 */

/** One delegation, as the lead asked for it. */
export interface HopRequest {
  agentId: string
  brief: string
  handles: string[]
  /**
   * The tool call this hop answers. `delegate` leaves no ToolMessage behind on
   * purpose, and whoever resolves the hop - the expert or the refusal node - closes
   * it. An unanswered tool call handed to a provider is a malformed request, and it
   * surfaces as an opaque API error rather than as a bug in this file.
   */
  callId: string
}

export interface HopOutcome {
  agentId: string
  text: string
  ok: boolean
}

const SupervisorState = Annotation.Root({
  messages: Annotation<BaseMessage[]>({ reducer: messagesStateReducer, default: () => [] }),

  /**
   * Single-value by design. An earlier draft used an append reducer for the hop
   * outcome and the same entry arrived twice: `messagesStateReducer` de-duplicates
   * by message **id** (`messages_reducer.js:79`), which is what makes sharing
   * `messages` across a graph boundary safe - a list of anonymous objects has no
   * such protection.
   */
  pending: Annotation<HopRequest | null>({ reducer: (_before, next) => next, default: () => null }),
  lastOutcome: Annotation<HopOutcome | null>({ reducer: (_before, next) => next, default: () => null }),

  /** Delegations used so far; the count lives in state so a card can show it. */
  hops: Annotation<number>({ reducer: (before, next) => (next ?? 0) + (before ?? 0), default: () => 0 }),

  /**
   * Refusals issued. Without a ceiling of its own the refusal path is a loop: the
   * refuse node hands back to the lead, a lead that ignores the answer-with-what-you-have
   * instruction delegates again, and the only thing that stops it is the graph-wide
   * recursion limit - which aborts *after* leaving an unanswered tool call in the
   * checkpoint. So refusals end the run, and the node that ends it closes the call.
   */
  refusals: Annotation<number>({ reducer: (before, next) => (next ?? 0) + (before ?? 0), default: () => 0 }),

  /**
   * Review rounds spent. Counted in state rather than in a closure so a resumed run
   * continues the budget instead of handing the team a fresh one - the same reason
   * `hops` is a channel.
   */
  reviewRounds: Annotation<number>({ reducer: (before, next) => (next ?? 0) + (before ?? 0), default: () => 0 }),

  /**
   * Rounds in a row that produced no new verifiable finding. This is S5's termination
   * test: "the reviewer says it is satisfied" is not a stop condition (a model that wants
   * to finish will say so), while "nobody produced anything checkable this round" is.
   * Replaced, not added: it counts a streak.
   */
  stall: Annotation<number>({ reducer: (_before, next) => next, default: () => 0 }),

  /**
   * Times the gate asked for owed verdicts. Bounded and deliberately non-blocking: after
   * the budget the run ships with the unanswered count in the transcript. Refusing to
   * answer at all is worse for the user than an answer that carries an unfinished review,
   * and a gate that can starve the conversation is a gate nobody will turn on.
   */
  verdictPrompts: Annotation<number>({ reducer: (before, next) => (next ?? 0) + (before ?? 0), default: () => 0 }),

  /**
   * Whether the last re-check asked. A flag rather than a number the router compares,
   * because an earlier draft had the node increment `verdictPrompts` and the router then
   * test `verdictPrompts < LIMIT` - so the first nag cancelled itself out before the
   * author ever got the turn. One place decides, the other reads.
   */
  recheckNagged: Annotation<number>({ reducer: (_before, next) => next, default: () => 0 }),

  /** Whether the last re-check left a reason to keep the loop open. */
  recheckContinue: Annotation<number>({ reducer: (_before, next) => next, default: () => 0 }),

  /**
   * Findings already put in front of the lead, keyed by file/line/claim. "New" is what
   * the stall counter needs, and without a durable set a second round that repeats the
   * first would look like progress and buy another round forever.
   */
  deliveredKeys: Annotation<string[]>({
    reducer: (before, next) => [...new Set([...(before ?? []), ...(next ?? [])])],
    default: () => [],
  }),
})

export type SupervisorState = typeof SupervisorState.State
export type SupervisorUpdate = Partial<SupervisorState>

/** A compiled expert agent, or anything with the same node contract. */
export type ExpertRunner = (state: SupervisorState, config: RunnableConfig) => Promise<SupervisorUpdate>

export interface SupervisorDeps {
  lead: (state: SupervisorState, config: RunnableConfig) => Promise<SupervisorUpdate>
  experts: Record<string, ExpertRunner>
  /** Ceiling on delegations per run. An unbounded review loop is a bill. */
  maxHops?: number
  /** Ceiling on "that expert does not exist / budget spent" round trips. */
  maxRefusals?: number
  checkpointer?: BaseCheckpointSaver
  /** The delivery gate. Absent means the lead's answer is the end of the run, unchanged. */
  review?: ReviewDeps
}

/** A ceiling of its own, in code: a gate the team can dial to zero is not a gate. */
export const MAX_REVIEW_ROUNDS = 2
export const REVIEW_STALL_LIMIT = 1
/** How many times the harness may look again before it delivers what it saw. */

export interface ReviewOutcome {
  /** Verified findings this round that had not already been delivered. */
  newFindings: number
  dropped: number
  overflow: number
  /** What the lead is shown. Absent when there was nothing verified to show. */
  message?: BaseMessage
  deliveredKeys: string[]
}

/**
 * The delivery gate, supplied by the team layer.
 *
 * The supervisor owns the loop - when it fires, how many rounds, when it stops - and knows
 * nothing about findings: `run` is handed the round number and returns what happened. That
 * split is what keeps this file testable with a stub and keeps the review's own vocabulary
 * (`Finding`, `CheckedFinding`) out of the routing layer.
 */
export interface ReviewDeps {
  reviewerId: string
  /** Whether there is anything to review at all. A read-only turn must not cost a call. */
  ready: (state: SupervisorState, config: RunnableConfig) => boolean
  run: (state: SupervisorState, config: RunnableConfig, round: number) => Promise<ReviewOutcome>
  /**
   * The post-author look, which asks no model anything: it re-reads the lines the
   * reviewer quoted and reports what is still there. Called instead of `run` when the
   * author has already had its turn on a delivered list.
   */
  recheck: (state: SupervisorState, config: RunnableConfig) => Promise<RecheckOutcome>
  /** Findings delivered and not yet re-checked - the author has to get its turn first. */
  hasOpen: (state: SupervisorState, config: RunnableConfig) => boolean
  maxRounds?: number
  stallLimit?: number
}

/** What a re-check leaves behind: a message for the transcript, and the nag decision. */
export interface RecheckOutcome {
  message?: BaseMessage
  /** `blocker` findings the author never adjudicated. */
  owedBlockers: number
  /** True when this re-check asked the author to answer them, budget permitting. */
  nagging: boolean
  /**
   * True when the re-check left a reason to continue: a line still visible, or files the
   * author changed after the last review. Without the second half a fix that introduced a
   * new problem would ship unreviewed, which is the one outcome the gate must not produce.
   */
  worthAnotherLook: boolean
}

/**
 * Where the run goes once the lead's graph returns.
 *
 * Exported as a pure function because this is the entire routing decision, and a
 * supervisor that never enters a node is a real failure mode here: a graph with no
 * reachable path from START **invokes successfully while running zero nodes**
 * (measured - it returned the input state and no error). Every test below asserts
 * on a routing value or on node execution order, never on "it completed".
 *
 * `gate` is the delivery gate's two switches: is there an artifact to review, and is
 * there budget left. Both are computed by the caller so this stays a decision about
 * numbers, and a lead that finishes its turn with files changed is now a routing case
 * rather than the end of the run.
 */
export function routeAfterLead(
  state: Pick<SupervisorState, "pending" | "hops">,
  known: readonly string[],
  maxHops: number,
  gate: { reviewReady: boolean; roundsLeft: boolean; recheckPending: boolean } = {
    reviewReady: false,
    roundsLeft: false,
    recheckPending: false,
  },
): "answer" | "refuse" | "expert" | "review" | "recheck" {
  const pending = state.pending
  if (pending === null || pending.agentId.length === 0) {
    // The re-check goes first when the author has just had its turn on a delivered list:
    // that is the one moment its answer can be compared against the files, and sending
    // the run to another review round instead would ask the reviewer about code the
    // author had already changed but never verified.
    if (gate.recheckPending) return "recheck"
    return gate.reviewReady && gate.roundsLeft ? "review" : "answer"
  }
  if (!known.includes(pending.agentId)) return "refuse"
  if (state.hops >= maxHops) return "refuse"
  return "expert"
}

/**
 * Whether the run continues after a review round.
 *
 * Two stops, both mechanical: the streak of rounds with nothing new reached its limit, or
 * the rounds spent did. "The reviewer approved" is deliberately not among them - the
 * evidence base §8.3 cites (Reflexion without test evidence, Self-Refine's gains all in
 * round one) is about exactly that signal being worthless.
 */
export function routeAfterReview(
  state: Pick<SupervisorState, "reviewRounds" | "stall">,
  maxRounds: number,
  stallLimit: number,
): "lead" | "end" {
  if (state.stall >= stallLimit) return "end"
  if (state.reviewRounds >= maxRounds) return "end"

  return "lead"
}

/**
 * Whether the run continues after a refusal.
 *
 * The refusal always closes the tool call first, so ending here cannot leave the
 * conversation in a state the next provider request would reject.
 */
export function routeAfterRefusal(state: Pick<SupervisorState, "refusals">, maxRefusals: number): "lead" | "end" {
  return state.refusals >= maxRefusals ? "end" : "lead"
}

/**
 * Whether the run continues after a re-check.
 *
 * One question, one answer: did the gate just ask the author for owed verdicts? If so it
 * gets exactly one more turn, and the second re-check settles what it said. Otherwise the
 * run ships.
 *
 * An earlier version also routed on "a line the harness can still see", which sounds right
 * and is not: the author had already been told about that line, and a turn bought with
 * nobody owing anything is a turn spent producing the same paragraph again. Visibility is
 * reported; obligation is what defers delivery.
 */
export function routeAfterRecheck(
  state: Pick<SupervisorState, "recheckNagged" | "recheckContinue" | "reviewRounds">,
  maxRounds: number,
): "lead" | "end" {
  if (state.recheckNagged === 1) return "lead"
  if (state.reviewRounds < maxRounds && state.recheckContinue === 1) return "lead"

  return "end"
}

/** Why a delegation was refused, worded for the model that has to act on it. */
export function refusalText(
  pending: HopRequest | null,
  known: readonly string[],
  maxHops: number,
  hops: number,
): string {
  if (pending === null) return "没有待处理的委派。"

  if (!known.includes(pending.agentId)) {
    return `没有名为 "${pending.agentId}" 的专家。可用：${known.length > 0 ? known.join("、") : "（团队里没有启用中的专家）"}。自己完成它，或换一个存在的名字。`
  }

  return `本轮委派次数已达上限（${maxHops}，已用 ${hops}）。基于你手上已有的信息给出答案，并说清哪些部分还没确认。`
}

export function buildSupervisor(deps: SupervisorDeps) {
  const expertIds = Object.keys(deps.experts)
  const maxHops = deps.maxHops ?? 6
  const maxRefusals = deps.maxRefusals ?? 2
  const maxRounds = deps.review?.maxRounds ?? MAX_REVIEW_ROUNDS
  const stallLimit = deps.review?.stallLimit ?? REVIEW_STALL_LIMIT

  return new StateGraph(SupervisorState)
    .addNode("lead", async (state: SupervisorState, config: RunnableConfig) => deps.lead(state, config))
    .addNode("recheck", async (state: SupervisorState, config: RunnableConfig) => {
      // No model is called here. The point of this node is that the claim it produces is
      // one the harness can make by itself: it re-reads lines, it does not ask anyone what
      // they think of them.
      const review = deps.review
      if (review === undefined) return {}

      const outcome = await review.recheck(state, config)

      return {
        recheckNagged: outcome.nagging ? 1 : 0,
        recheckContinue: outcome.worthAnotherLook ? 1 : 0,
        // Spent only by a nag that actually happened, so a re-check that owed nothing
        // cannot consume the budget by existing.
        ...(outcome.nagging ? { verdictPrompts: 1 } : {}),
        ...(outcome.message === undefined ? {} : { messages: [outcome.message] }),
      }
    })
    .addNode("review", async (state: SupervisorState, config: RunnableConfig) => {
      // Only reachable when a gate was supplied; the graph is built with the node either
      // way, because a conditional edge to a node that does not exist compiles and then
      // runs nothing at all.
      const review = deps.review
      if (review === undefined) return { stall: stallLimit }

      const outcome = await review.run(state, config, state.reviewRounds + 1)

      return {
        reviewRounds: 1,
        // The streak, not the total: three rounds that each find one new thing are a
        // working gate, and three rounds that find nothing are one round too many.
        stall: outcome.newFindings === 0 ? state.stall + 1 : 0,
        deliveredKeys: outcome.deliveredKeys,
        ...(outcome.message === undefined ? {} : { messages: [outcome.message] }),
      }
    })
    .addNode("expert", async (state: SupervisorState, config: RunnableConfig) => {
      const pending = state.pending
      if (pending === null) return { pending: null }

      const run = deps.experts[pending.agentId]
      if (run === undefined) {
        // `routeAfterLead` screened for this already. Landing here means the edge
        // and the node disagree, so it closes the hop as a refusal rather than
        // throwing mid-run and leaving the tool call unanswered.
        return {
          messages: [
            new ToolMessage({ tool_call_id: pending.callId, content: refusalText(pending, expertIds, maxHops, state.hops) }),
          ],
          pending: null,
          hops: 1,
          refusals: 1,
        }
      }

      return {
        ...(await run(state, config)),
        pending: null,
        hops: 1,
      }
    })
    .addNode("refuse", async (state: SupervisorState) => {
      const pending = state.pending

      return {
        messages: [
          new ToolMessage({
            tool_call_id: pending?.callId ?? "unknown",
            content: refusalText(pending, expertIds, maxHops, state.hops),
          }),
        ],
        pending: null,
        hops: 1,
        refusals: 1,
      }
    })
    .addEdge(START, "lead")
    .addConditionalEdges("lead", (state: SupervisorState, config: RunnableConfig) => routeAfterLead(state, expertIds, maxHops, {
      reviewReady: deps.review !== undefined && deps.review.ready(state, config),
      roundsLeft: state.reviewRounds < maxRounds && state.stall < stallLimit,
      recheckPending: deps.review !== undefined && deps.review.hasOpen(state, config),
    }), {
      answer: END,
      refuse: "refuse",
      expert: "expert",
      review: "review",
      recheck: "recheck",
    })
    .addEdge("expert", "lead")
    .addConditionalEdges("recheck", (state: SupervisorState) => routeAfterRecheck(state, maxRounds), {
      // The author's turn after a report is the point of the report: the lines it names
      // are the ones the harness will look at again.
      lead: "lead",
      end: END,
    })
    .addConditionalEdges("review", (state: SupervisorState) => routeAfterReview(state, maxRounds, stallLimit), {
      // Back to the lead with the findings in hand. The lead's next turn is the revision,
      // and the gate is what made it happen - not a message the user appears to have sent.
      lead: "lead",
      end: END,
    })
    .addConditionalEdges("refuse", (state: SupervisorState) => routeAfterRefusal(state, maxRefusals), {
      lead: "lead",
      end: END,
    })
    .compile({
      // Without a checkpointer nothing can pause, the same trade
      // `createLeadRuntime` already documents for approvals.
      checkpointer: deps.checkpointer ?? new MemorySaver(),
    })
}
