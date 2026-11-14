use std::fs;
use std::path::{Path, PathBuf};

use serde::Deserialize;

/// Variables the shell sets itself, and drops from the settings file if it finds
/// them there.
///
/// Not because the operator is untrusted, but because overriding one of these
/// changes what the handshake *means* rather than how the agent behaves: a
/// settings file with `ORRERY_SERVED_BY_TAURI=0` produces a sidecar that never
/// announces its port, and the app then times out for a reason no log explains.
const RESERVED: &[&str] = &[
    "ORRERY_SERVED_BY_TAURI",
    "ORRERY_TOKEN",
    "ORRERY_PORT",
    "ORRERY_HOST",
    "ORRERY_DATA_DIR",
    "ORRERY_WORKSPACE",
    "ORRERY_ALLOWED_ORIGINS",
];

/// Everything the packaged run needs that is not compiled in.
pub struct Settings {
    /// Where the two databases live. Not inside the install directory: that is
    /// read-only for a normal user, and history that cannot be written is worse
    /// than history that is not there.
    pub data_dir: PathBuf,
    /// The project the agent works on. The whole permission model is relative
    /// to this, so its default is a folder the app owns rather than the
    /// directory the executable happens to sit in.
    pub workspace: PathBuf,
    pub extra_env: Vec<(String, String)>,
}

#[derive(Deserialize, Default)]
struct SettingsFile {
    #[serde(default)]
    workspace: Option<String>,
    #[serde(default)]
    env: Option<std::collections::BTreeMap<String, String>>,
}

impl Settings {
    /// Reads `<app data>/settings.json`, creating the directories it needs.
    ///
    /// A missing file is the normal first run, not an error: the app opens with
    /// no provider key, and the harness boots with its lead agent switched off
    /// rather than failing at startup. The one thing that must not be defaulted
    /// away is the data directory, and it is not in the file at all.
    pub fn load(app_data: &Path) -> Result<Self, String> {
        let file = app_data.join("settings.json");
        let parsed: SettingsFile = match fs::read_to_string(&file) {
            Ok(text) => {
                serde_json::from_str(&text).map_err(|error| format!("{}: {error}", file.display()))?
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => SettingsFile::default(),
            Err(error) => return Err(format!("{}: {error}", file.display())),
        };

        let data_dir = app_data.join("harness");
        let workspace = match parsed.workspace {
            Some(value) if !value.trim().is_empty() => PathBuf::from(value.trim()),
            _ => app_data.join("workspace"),
        };

        for dir in [&data_dir, &workspace] {
            fs::create_dir_all(dir).map_err(|error| format!("{}: {error}", dir.display()))?;
        }

        // The key lives here, in plaintext, on a single-user machine - the same
        // guarantee the repository's own .env has. A keyring would be better and
        // is not what this file promises.
        let extra_env: Vec<(String, String)> = parsed
            .env
            .unwrap_or_default()
            .into_iter()
            .filter(|(name, _)| !RESERVED.contains(&name.as_str()))
            .collect();

        Ok(Self {
            data_dir,
            workspace,
            extra_env,
        })
    }
}
