/**
 * Where the CopilotKit runtime is mounted inside the sidecar. Both the sidecar
 * and the webview import this: a comment asking people to keep two files in
 * step is how a localhost-only app ends up 404ing only in the packaged build.
 */
export const COPILOT_BASE_PATH = "/copilotkit"

export const SERVICE_NAME = "orrery-harness"

/** Bump when the handshake line or the event contract changes incompatibly. */
export const PROTOCOL_VERSION = 1
