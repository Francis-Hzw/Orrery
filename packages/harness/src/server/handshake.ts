/**
 * The single line the Rust shell parses out of the sidecar's stdout to learn
 * its port and token. Keep in sync with `src-tauri/src/boot.rs`.
 */
export const HANDSHAKE_PREFIX = "ORRERY_HANDSHAKE"

export interface HandshakePayload {
  port: number
  token: string
}
