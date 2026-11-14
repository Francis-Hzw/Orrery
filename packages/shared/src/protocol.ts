/**
 * Where the CopilotKit runtime is mounted inside the sidecar. Both the sidecar
 * and the webview import this: a comment asking people to keep two files in
 * step is how a localhost-only app ends up 404ing only in the packaged build.
 */
export const COPILOT_BASE_PATH = "/copilotkit"

/**
 * Where the harness's own endpoints live, deliberately outside the CopilotKit
 * mount so an upgrade cannot move them, and so the sidebar's request is
 * obviously not one the runtime is answering. Same reason as above: the webview
 * and the sidecar both import this rather than typing the string twice.
 */
export const API_BASE_PATH = "/api"

export const SERVICE_NAME = "orrery-harness"

/** Bump when the handshake line or the event contract changes incompatibly. */
export const PROTOCOL_VERSION = 1
