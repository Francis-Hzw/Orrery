use std::env;

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootInfo {
    pub url: String,
    pub token: String,
}

impl BootInfo {
    /// Debug runs read the dev endpoint from the environment, matching what
    /// `scripts/dev.mjs` starts.
    ///
    /// Phase 3 replaces this entirely: spawn the bundled `orrery-harness`
    /// externalBin on an ephemeral port, parse the
    /// `ORRERY_HANDSHAKE {"port":..,"token":..}` line off its stdout, and restart
    /// it with backoff if it dies. Packaged builds deliberately refuse to fall
    /// back to the dev token.
    pub fn resolve() -> Result<Self, String> {
        let port = env::var("ORRERY_PORT").unwrap_or_else(|_| "4000".to_string());
        let url = format!("http://127.0.0.1:{port}");

        let token = env::var("ORRERY_TOKEN")
            .ok()
            .filter(|value| !value.is_empty())
            .or_else(|| {
                if cfg!(debug_assertions) {
                    Some("dev-only-insecure-token".to_string())
                } else {
                    None
                }
            })
            .ok_or_else(|| "ORRERY_TOKEN must come from the sidecar handshake in packaged builds".to_string())?;

        Ok(Self { url, token })
    }
}
