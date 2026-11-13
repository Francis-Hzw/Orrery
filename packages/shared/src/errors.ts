/**
 * Stable codes for failures the UI must react to by name rather than by message.
 * Keep this a closed set: new reasons get new codes, existing codes keep meaning.
 */
export const ERROR_CODES = {
  SIDECAR_UNREACHABLE: "sidecar_unreachable",
  SIDECAR_UNAUTHORIZED: "sidecar_unauthorized",
  BOOT_INFO_UNAVAILABLE: "boot_info_unavailable",
  UNKNOWN_AGENT: "unknown_agent",
  RUN_FAILED: "run_failed",
} as const

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES]

export interface SidecarError {
  code: ErrorCode
  message: string
}
