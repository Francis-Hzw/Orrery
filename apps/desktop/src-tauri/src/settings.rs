use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use crate::secrets;
static SETTINGS_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
use serde_json::{json, Value};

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

/// What the settings panel is allowed to know.
///
/// `env_keys` are names, never values: putting a stored credential in a form
/// field puts it in the DOM, in the webview's memory, and in the next
/// screenshot, so that someone can read again something they never needed to
/// read twice. The panel can set a variable and clear one; it cannot show one.
///
/// The shell deliberately does not know which name holds a provider key, or
/// which provider is selected. That is the harness's registry's business, and
/// the panel asks it over HTTP. The day this file names a vendor is the day a
/// second one needs a code change here.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsView {
    pub workspace: String,
    pub env_keys: Vec<String>,
    /// Whether the file exists at all, which is what makes a first run
    /// distinguishable from a configured app that happens to have no key.
    pub configured: bool,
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
        let _guard = SETTINGS_LOCK.lock().map_err(|_| "设置存储锁不可用")?;
        let parsed: SettingsFile = match fs::read_to_string(&file) {
            Ok(text) => {
                let mut doc: Value = serde_json::from_str(&text).map_err(|_| "设置文件格式无效")?;
                if protect_document(&mut doc)? { atomic_write(&file, &doc)?; }
                serde_json::from_value(doc).map_err(|_| "设置文件结构无效")?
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

        let extra_env: Vec<(String, String)> = parsed.env.unwrap_or_default().into_iter()
            .filter(|(name, _)| !RESERVED.contains(&name.as_str()))
            .map(|(name, value)| secrets::reveal(&value).map(|plain| (name, plain)))
            .collect::<Result<_, _>>()?;

        Ok(Self {
            data_dir,
            workspace,
            extra_env,
        })
    }
}

/// What the panel shows, without creating anything on the way.
pub fn read_view(app_data: &Path) -> Result<SettingsView, String> {
    let file = app_data.join("settings.json");
    let exists = file.is_file();

    let settings = Settings::load(app_data)?;

    Ok(SettingsView {
        workspace: settings.workspace.to_string_lossy().to_string(),
        // A name with an empty value is not configured, and reporting it as if
        // it were is how someone ends up trusting a key they deleted.
        env_keys: settings
            .extra_env
            .iter()
            .filter(|(_, value)| !value.trim().is_empty())
            .map(|(name, _)| name.clone())
            .collect(),
        configured: exists,
    })
}

/// Writes `<app data>/settings.json`.
///
/// `env_set` and `env_clear` are exact: a variable that is in neither list is
/// left alone, so pointing the agent at another project never asks the operator
/// to retype a credential - which is how people end up keeping keys in notes.
/// An empty value in `env_set` is the one way to forget a variable, and it is
/// the panel's job to send that rather than omit the key, because "absent" and
/// "cleared" mean different things here.
///
/// Anything else in the file is preserved: it is the operator's file, and this
/// function is not entitled to rewrite what it does not understand.
pub fn write(
    app_data: &Path,
    workspace: Option<&str>,
    env_set: &BTreeMap<String, String>,
    env_clear: &[String],
) -> Result<SettingsView, String> {
    let guard = SETTINGS_LOCK.lock().map_err(|_| "设置存储锁不可用")?;
    let file = app_data.join("settings.json");

    let mut document: Value = match fs::read_to_string(&file) {
        Ok(text) => serde_json::from_str(&text).map_err(|error| format!("{}: {error}", file.display()))?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(error) => return Err(format!("{}: {error}", file.display())),
    };

    let root = document
        .as_object_mut()
        .ok_or_else(|| format!("{} is not a JSON object", file.display()))?;

    if let Some(path) = workspace.map(str::trim).filter(|path| !path.is_empty()) {
        // A typo here would otherwise be silent: the directory gets created on
        // the next start, and the agent spends its turn finding nothing in a
        // project that was never chosen.
        if !Path::new(path).is_dir() {
            return Err(format!("that workspace is not a folder: {path}"));
        }

        root.insert("workspace".to_string(), json!(path));
    }

    let changes = env_set.iter().filter(|(name, _)| !RESERVED.contains(&name.as_str())).count()
        + env_clear
            .iter()
            .filter(|name| !RESERVED.contains(&name.as_str()))
            .count();

    if changes > 0 {
        let env = root
            .entry("env")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or_else(|| "settings.json has an env that is not an object".to_string())?;

        for (name, value) in env_set {
            if RESERVED.contains(&name.as_str()) {
                continue;
            }

            let value = value.trim();
            if value.is_empty() {
                env.remove(name.as_str());
            } else {
                env.insert(name.clone(), json!(secrets::protect(value)?));
            }
        }

        for name in env_clear {
            if !RESERVED.contains(&name.as_str()) {
                env.remove(name.as_str());
            }
        }
    }

    protect_document(&mut document)?;
    atomic_write(&file, &document)?;
    drop(guard);
    read_view(app_data)
}

fn protect_document(document: &mut Value) -> Result<bool, String> {
    let mut changed = false;
    if let Some(env) = document.get_mut("env") {
        for value in env.as_object_mut().ok_or("设置 env 必须是对象")?.values_mut() {
            let plain = value.as_str().ok_or("设置 env 的值必须为字符串")?;
            if !plain.is_empty() && !secrets::encrypted(plain) { *value = json!(secrets::protect(plain)?); changed = true; }
        }
    }
    Ok(changed)
}
fn atomic_write(file: &Path, document: &Value) -> Result<(), String> {
    if let Some(parent) = file.parent() { fs::create_dir_all(parent).map_err(|_| "无法创建设置目录")?; }
    let temp = file.with_extension("json.tmp");
    let text = serde_json::to_vec_pretty(document).map_err(|_| "无法序列化设置")?;
    let result = (|| {
        use std::io::Write;
        let mut out = fs::File::create(&temp).map_err(|_| "无法写入设置临时文件")?;
        out.write_all(&text).and_then(|_| out.sync_all()).map_err(|_| "无法持久化设置")?;
        fs::rename(&temp, file).map_err(|_| "无法原子替换设置文件")
    })();
    if result.is_err() { let _ = fs::remove_file(temp); }
    result.map_err(String::from)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    #[test]
    fn migration_and_preservation() {
        let dir = std::env::temp_dir().join(format!("orrery-settings-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("settings.json"), r#"{"env":{"FIXTURE_API_KEY":"fixture-plaintext","ORRERY_MODEL":"test"},"unknown":true}"#).unwrap();
        let loaded = Settings::load(&dir).unwrap();
        assert!(loaded.extra_env.contains(&("FIXTURE_API_KEY".into(), "fixture-plaintext".into())));
        let text = fs::read_to_string(dir.join("settings.json")).unwrap();
        assert!(!text.contains("fixture-plaintext")); assert!(text.contains("dpapi:v1:"));
        write(&dir, None, &BTreeMap::from([("OTHER_KEY".into(), "second-fixture".into())]), &[]).unwrap();
        let doc: Value = serde_json::from_str(&fs::read_to_string(dir.join("settings.json")).unwrap()).unwrap();
        assert_eq!(doc["unknown"], true); assert!(!doc.to_string().contains("second-fixture"));
        write(&dir, None, &BTreeMap::new(), &["FIXTURE_API_KEY".into()]).unwrap();
        assert!(!read_view(&dir).unwrap().env_keys.contains(&"FIXTURE_API_KEY".into()));
        fs::remove_dir_all(dir).unwrap();
    }
}
