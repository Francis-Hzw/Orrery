import fs from "node:fs"
import path from "node:path"
import {
  TEAM_CONFIG_VERSION,
  defaultTeam,
  teamConfigSchema,
  type AgentModelRef,
  type TeamConfig,
} from "@orrery/shared"
import { assertUsableModel, findProvider, providerIds } from "../models/providers"

/**
 * Reading and writing `<data>/team.json`.
 *
 * Three properties this file is built around, each of which is a failure mode
 * this project has already been shown by a test:
 *
 * - **A file it cannot understand is never rewritten.** A corrupt or
 *   future-versioned team.json comes back as `{ configured: false, error }` with
 *   the bytes untouched. The alternative - "invalid, here are your defaults" -
 *   means opening the settings window once is enough to lose someone's team,
 *   because the window saves what it displayed.
 * - **Every refusal names the field.** `模型未指定` is not an error message;
 *   `experts[2] (saturn)：模型未指定` is, because the panel has to point at a row
 *   and the operator has to know which of five rows to fix.
 * - **Validation runs on save, not on use.** An expert whose provider is not
 *   registered should fail the POST that wrote it, not the run three days later
 *   that reached for the seat.
 */

export interface TeamLoad {
  /**
   * What to show. Defaults when there is no file; the file's own contents when
   * there is one and it parses; defaults plus `error` when it does not.
   */
  team: TeamConfig
  /** False when nothing has been saved yet, or when the saved file was refused. */
  configured: boolean
  error?: string
}

export type TeamSave = { ok: true; team: TeamConfig } | { ok: false; errors: string[] }

export function teamFilePath(dataDir: string): string {
  return path.join(dataDir, "team.json")
}

export function loadTeam(file: string): TeamLoad {
  let text: string
  try {
    if (!fs.existsSync(file)) return { team: defaultTeam(), configured: false }
    text = fs.readFileSync(file, "utf8")
  } catch (error) {
    return { team: defaultTeam(), configured: false, error: `读不到 team.json：${describe(error)}` }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { team: defaultTeam(), configured: false, error: `team.json 不是合法 JSON：${describe(error)}（文件保持原样，未覆盖）` }
  }

  const structural = teamConfigSchema.safeParse(parsed)
  if (!structural.success) {
    return {
      team: defaultTeam(),
      configured: false,
      error: `team.json 的结构不认识：${structural.error.issues.map((issue) => `${issue.path.join(".")} - ${issue.message}`).join("；")}（文件保持原样，未覆盖）`,
    }
  }

  const team = structural.data

  if (team.version !== TEAM_CONFIG_VERSION) {
    return {
      team: defaultTeam(),
      configured: false,
      error: `team.json 是 version ${team.version}，这个构建只认 ${TEAM_CONFIG_VERSION}；没有猜测它的含义，也没有改写它。`,
    }
  }

  // A file that was accepted once can still be wrong about the world: a provider
  // may have been removed from the registry since. Reporting it is right,
  // discarding it is not - the operator may want to edit that row, not lose it.
  const problems = validateTeam(team)
  if (problems.length > 0) {
    return { team, configured: true, error: `team.json 已加载，但这些项不成立：${problems.join("；")}` }
  }

  return { team, configured: true }
}

/**
 * Validate a candidate team, returning one string per problem.
 *
 * `errors.length === 0` is the only thing that authorises a save.
 */
export function validateTeam(team: TeamConfig): string[] {
  const parsed = teamConfigSchema.safeParse(team)
  if (!parsed.success) {
    return parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"} - ${issue.message}`)
  }

  const errors: string[] = []

  if (team.version !== TEAM_CONFIG_VERSION) {
    errors.push(`version 必须是 ${TEAM_CONFIG_VERSION}，收到 ${team.version}`)
  }

  const seen = new Map<string, string>()
  const note = (id: string, where: string): void => {
    const previous = seen.get(id)
    if (previous === undefined) seen.set(id, where)
    else errors.push(`${where} 的 id "${id}" 与 ${previous} 重复：agent 的 id 是派发时的地址，不能有两个同名`)
  }
  note(team.lead.id, `lead (${team.lead.label})`)
  team.experts.forEach((expert, index) => note(expert.id, `experts[${index}] (${expert.label})`))

  for (const [where, model] of modelRefs(team)) {
    if (model === null) continue
    const provider = findProvider(model.provider)
    if (provider === undefined) {
      errors.push(`${where}.provider "${model.provider}" 没有注册，已知：${providerIds().join(", ")}`)
      continue
    }
    try {
      // The same two rules the lead obeys: an id with a `/` is a provider
      // selector dressed as a model, and a retired id constructs happily then
      // fails mid-request.
      assertUsableModel(provider, model.model, `${where}.model`)
    } catch (error) {
      errors.push(`${where}.model：${describe(error)}`)
    }
  }

  const active = team.experts.filter((expert) => expert.enabled)

  if (team.enabled) {
    if (active.length === 0) {
      errors.push("协作已开启，但没有任何启用中的专家：先加一个专家，或把开关关掉")
    }
    if (team.experts.some((expert) => expert.enabled && expert.triggers.beforeDelivery) === false) {
      errors.push("协作已开启，但没有专家负责交付前审查（triggers.beforeDelivery）：审查这一步会静默地不存在")
    }

    const reviewers = active.filter((expert) => expert.triggers.beforeDelivery)
    if (reviewers.length > 1) {
      errors.push(`交付前审查只能有一个专家，现在有 ${reviewers.length} 个：${reviewers.map((e) => e.id).join("、")}`)
    }

    team.experts.forEach((expert, index) => {
      if (!expert.enabled) return
      const where = `experts[${index}] (${expert.id})`
      if (expert.model === null) errors.push(`${where}：模型未指定，开启协作前要为每个启用中的专家选 provider 与模型`)
      if (expert.persona.trim().length === 0) errors.push(`${where}：职责提示词为空，这个专家不知道自己该做什么`)
      if (!expert.triggers.onDemand && !expert.triggers.beforeDelivery) {
        errors.push(`${where}：既不能被动用也不参与交付前审查，等于没启用`)
      }
    })
  }

  return errors
}

export function saveTeam(file: string, candidate: unknown): TeamSave {
  const problems = validateTeam(candidate as TeamConfig)
  if (problems.length > 0) return { ok: false, errors: problems }

  const team = candidate as TeamConfig

  // Write-then-rename: a save that dies half way must not leave a truncated
  // config where a working one used to be.
  const temp = `${file}.tmp`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(temp, `${JSON.stringify(team, null, 2)}\n`, "utf8")
  fs.renameSync(temp, file)

  return { ok: true, team }
}

/**
 * Every model reference in the config, with the address a complaint should use.
 *
 * A function so the lead and the experts are checked by the same code path: a
 * second copy of the loop is a second place to forget the retired-id rule.
 */
function modelRefs(team: TeamConfig): Array<[string, AgentModelRef | null]> {
  return [["lead", team.lead.model], ...team.experts.map((expert, index) => [`experts[${index}] (${expert.id})`, expert.model] as [string, AgentModelRef | null])]
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
