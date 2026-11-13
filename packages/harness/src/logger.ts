import process from "node:process"

type Level = "info" | "warn" | "error"

function emit(level: Level, message: string, fields?: Record<string, unknown>): void {
  const line = fields
    ? `${message} ${JSON.stringify(fields)}`
    : message
  const out = `${level.toUpperCase()}  ${line}\n`
  if (level === "error") process.stderr.write(out)
  else process.stderr.write(out)
}

export const log = {
  info: (message: string, fields?: Record<string, unknown>) => emit("info", message, fields),
  warn: (message: string, fields?: Record<string, unknown>) => emit("warn", message, fields),
  error: (message: string, fields?: Record<string, unknown>) => emit("error", message, fields),
}
