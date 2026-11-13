// Tests import server/app.ts directly, which skips the guard in src/index.ts
// that disables CopilotKit telemetry before the runtime module is evaluated.
process.env.COPILOTKIT_TELEMETRY_DISABLED = "1"
