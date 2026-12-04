import { z } from "zod"

/**
 * The shape of the collaboration feature: one lead plus a team of named experts,
 * stored in `<data>/team.json` and edited from the settings window.
 *
 * Two rules here are load-bearing for the rest of the harness, so they live in
 * the schema rather than in whatever UI happens to exist:
 *
 * 1. **An expert chooses a model, never a destination.** `model` is a provider id
 *    plus a model id, and the harness validates it against the same registry the
 *    lead uses - including the "an id containing / is a provider selector" rule
 *    and the retired-id rule. That is what keeps the data-flow argument of
 *    `read`-risk delegation alive once experts can hold tools: no expert list can
 *    point the conversation at a host nobody gave a key to.
 * 2. **Off until switched on.** `enabled: false` in the defaults, and a missing
 *    file means the same thing. A feature that ships on is a feature nobody
 *    chose; the first enablement is also where the models get picked, so a model
 *    is allowed to be absent until the config is switched on, and switching it
 *    on without naming the models is refused by field name.
 *
 * `version` is checked for equality, not migrated. An unknown version is a file
 * this build cannot interpret, and guessing at a schema is how a settings file
 * ends up rewritten in the shape the guesser expected.
 */

export const TEAM_CONFIG_VERSION = 1

/**
 * The tools an expert may be given. A fixed vocabulary, shared because the panel
 * has to offer exactly this list and the harness has to refuse anything else:
 * a capability string that names nothing is a typo that reads as configured.
 *
 * `tools.test.ts` asserts this list covers the registered tools, so adding a tool
 * without deciding whether an expert may hold it fails a test rather than passing
 * unnoticed.
 */
export const AGENT_CAPABILITIES = [
  "read_file",
  "list_directory",
  "glob",
  "search_text",
  "web_search",
  "web_fetch",
  "edit_file",
  "write_file",
  "shell",
  "read_conclusion",
  "search_conclusions",
  "task_memory",
  // The reviewer's only exit. Grantable to any expert on purpose: what makes a review
  // trustworthy is not who calls it but that the harness re-reads every line before the
  // lead sees it (`team/review.ts`), and a reviewer that could not report would be a
  // delivery gate that silently reviews nothing.
  "report_findings",
] as const

export type AgentCapability = (typeof AGENT_CAPABILITIES)[number]

/**
 * The activity channel for a running hop, so the UI can show one row per expert
 * instead of a silent gap while it waits.
 *
 * Written by the supervisor's hop node through `config.writer` rather than
 * inferred from the expert's streamed text, for two reasons that are both measured:
 * the failure reason exists only in that node's `catch` (the stream carries no
 * trace of it), and deciding "failed" by pattern-matching the answer's wording would
 * mislabel a board row the day someone rephrases the error.
 *
 * `chars` is counted from the chunks the node actually consumed - a progress number
 * that is estimated is a progress number nobody believes.
 */
export const AGENT_TASK_ACTIVITY = "orrery.agent.task"

export const agentTaskContentSchema = z.object({
  /** Stable for one delegation, so updates fold into the same row. */
  hopId: z.string().min(1),
  agentId: z.string().min(1),
  label: z.string().min(1),
  status: z.enum(["running", "done", "failed"]),
  chars: z.number().int().nonnegative(),
  /** Only when `status` is `failed`, and never a stack trace. */
  error: z.string().max(400).optional(),
})

export type AgentTaskContent = z.infer<typeof agentTaskContentSchema>

/**
 * The key a hop leaves its board record under, in the closing `ToolMessage`'s
 * `additional_kwargs`.
 *
 * The row itself is a stream event and the stream is not conversation state, so without
 * this a reopened conversation shows the delegation and its answer but no trace of who
 * did the work or how it ended - which is the difference between "Terra did this" being a
 * fact in the record and being a sentence in the answer. It is carried as message
 * metadata rather than inside the result text on purpose: the result text is what the lead
 * reads as its own tool output, and JSON-wrapping that to feed a renderer would make the
 * model's input serve the UI.
 */
export const HOP_RECORD_KWARG = "orreryHop"

/** Capability names whose tool call writes. The concurrency class is derived from these. */
export const WRITING_CAPABILITIES: readonly AgentCapability[] = ["edit_file", "write_file", "shell"]

/**
 * How an expert gets asked.
 *
 * `onDemand` means the lead may delegate to it. `beforeDelivery` means the run
 * pauses to let this expert review the draft before the lead's answer reaches the
 * user - the gate the reviewer role exists for. At most one enabled expert may
 * hold `beforeDelivery`: two reviewers in a row would be two extra calls with no
 * defined order for their disagreement.
 */
export const agentTriggersSchema = z.object({
  onDemand: z.boolean(),
  beforeDelivery: z.boolean(),
})

export const agentModelSchema = z.object({
  /** A registered provider id, or `"custom"`. Never an endpoint - see the header. */
  provider: z.string().min(1),
  /** A model id inside that provider. Must not contain `/`. */
  model: z.string().min(1),
})

const agentIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "id must be lower-case letters, digits and dashes, 1-32 characters")

const labelSchema = z.string().min(1).max(40)

export const leadAgentSchema = z.object({
  id: agentIdSchema,
  label: labelSchema,
  /**
   * Null means "the same model the conversation itself runs on" - the harness's
   * own provider selection. The lead is the agent the user is already talking to,
   * so an empty field is a truthful default rather than an unfinished one.
   */
  model: agentModelSchema.nullable(),
  /**
   * Deliberately absent: the lead's system prompt is built in code from the tool
   * list and the offload contract (it names `read_conclusion` and the marker
   * rules), and letting it be overwritten from a settings file would break that
   * link. If overriding it ever becomes a feature it needs its own design, not a
   * free-text field here.
   */
})

export const expertAgentSchema = z.object({
  id: agentIdSchema,
  label: labelSchema,
  /** What the expert is for, sent as its instructions. Non-empty when enabled. */
  persona: z.string().max(4000),
  model: agentModelSchema.nullable(),
  capabilities: z.array(z.enum(AGENT_CAPABILITIES)),
  triggers: agentTriggersSchema,
  enabled: z.boolean(),
})

export const teamConfigSchema = z.object({
  version: z.number().int(),
  enabled: z.boolean(),
  lead: leadAgentSchema,
  experts: z.array(expertAgentSchema),
})

export interface AgentModelRef extends z.infer<typeof agentModelSchema> {}
export interface AgentTriggers extends z.infer<typeof agentTriggersSchema> {}
export interface LeadAgent extends z.infer<typeof leadAgentSchema> {}
export interface ExpertAgent extends z.infer<typeof expertAgentSchema> {}
export interface TeamConfig extends z.infer<typeof teamConfigSchema> {}

/** True when an expert may change something on disk, which is what makes it serial. */
export function writesToDisk(expert: Pick<ExpertAgent, "capabilities">): boolean {
  return expert.capabilities.some((capability) => WRITING_CAPABILITIES.includes(capability))
}

const DEFAULT_PERSONAS: Record<string, string> = {
  mercury:
    "你负责侦察与预处理：把散在多处的事实读齐、去掉无关部分、给出带文件与行号的要点。你不改任何文件。你的产出会被另一个 agent 用作依据，所以宁可少下结论，也不要补全没读到的部分。",
  terra: "你负责实现：写代码、改文件、把方案落成能运行的东西。改动要小而完整，说明你动了哪些文件、为什么。",
  saturn:
    "你负责在交付前挑问题：事实是否站得住、边界条件、失败路径、格式与一致性。每条意见都要指出具体文件与行号，并说明什么输入会触发它；没有把握的问题标为「不确定」，不要为了显得有产出而编造。",
}

/**
 * The team the app ships with, disabled, with no models named.
 *
 * Names and roles come from the product's own framing (Helios drives, Mercury
 * scouts, Terra builds, Saturn checks). The models are empty because choosing
 * them spends someone's money and decides whose judgement the review is - both
 * of which belong to the person enabling the feature.
 */
export function defaultTeam(): TeamConfig {
  return {
    version: TEAM_CONFIG_VERSION,
    enabled: false,
    lead: { id: "helios", label: "Helios", model: null },
    experts: [
      {
        id: "mercury",
        label: "Mercury",
        persona: DEFAULT_PERSONAS.mercury ?? "",
        model: null,
        capabilities: ["read_file", "list_directory", "glob", "search_text", "read_conclusion", "search_conclusions"],
        triggers: { onDemand: true, beforeDelivery: false },
        enabled: true,
      },
      {
        id: "terra",
        label: "Terra",
        persona: DEFAULT_PERSONAS.terra ?? "",
        model: null,
        capabilities: ["read_file", "list_directory", "glob", "search_text", "edit_file", "write_file", "read_conclusion"],
        triggers: { onDemand: true, beforeDelivery: false },
        enabled: true,
      },
      {
        id: "saturn",
        label: "Saturn",
        persona: DEFAULT_PERSONAS.saturn ?? "",
        model: null,
        capabilities: ["read_file", "list_directory", "glob", "search_text", "read_conclusion", "search_conclusions"],
        triggers: { onDemand: true, beforeDelivery: true },
        enabled: true,
      },
    ],
  }
}
