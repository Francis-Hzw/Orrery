use serde::Serialize;

/// Where the webview finds the harness, and the token it has to present.
///
/// In development the webview reads both from Vite's environment and this
/// struct is never asked for. In a packaged build it comes from the single
/// `ORRERY_HANDSHAKE` line the sidecar prints, so the port is whatever the
/// operating system gave it and the token is one this process minted - there is
/// no packaged path that falls back to the development token, and that is the
/// point of the ephemeral pair rather than a detail of it.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootInfo {
    pub url: String,
    pub token: String,
}
