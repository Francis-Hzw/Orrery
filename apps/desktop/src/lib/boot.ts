export interface BootInfo {
  url: string
  token: string
}

interface TauriWindow {
  __TAURI_INTERNALS__?: { invoke?: unknown }
}

/**
 * Whether this page is running inside the Tauri shell. The settings panel needs
 * the same test as the endpoint lookup: outside the shell there is no IPC, so
 * there is nothing to read or write and saying so is better than a form that
 * fails when used.
 */
export function inTauri(): boolean {
  return Boolean((window as unknown as TauriWindow).__TAURI_INTERNALS__?.invoke)
}

/**
 * Resolves where the CopilotKit runtime lives. Under `pnpm dev` this comes from
 * Vite env; under Tauri it comes from the Rust shell, which owns the sidecar's
 * port and token. Both paths return the same shape so nothing downstream branches.
 */
export async function resolveBoot(): Promise<BootInfo> {
  if (inTauri()) {
    const { invoke } = await import("@tauri-apps/api/core")
    return await invoke<BootInfo>("boot_info")
  }
  return {
    url: import.meta.env.VITE_ORRERY_URL ?? "http://127.0.0.1:4000",
    token: import.meta.env.VITE_ORRERY_TOKEN ?? "dev-only-insecure-token",
  }
}
