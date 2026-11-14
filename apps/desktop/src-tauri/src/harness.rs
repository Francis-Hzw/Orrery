use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use crate::boot::BootInfo;
use crate::settings::Settings;

/// The one line the sidecar prints when its listener is up. Keep in sync with
/// `packages/harness/src/server/handshake.ts`.
const HANDSHAKE_PREFIX: &str = "ORRERY_HANDSHAKE ";

/// The variables Windows needs before a process can do ordinary things:
/// `SYSTEMROOT` for the socket and crypto stack, `USERPROFILE` for the home
/// directory the permission model denies, `TEMP` for sqlite's journal.
///
/// The child gets these and nothing else. It is deliberately not given the
/// shell's own environment: a desktop app inherits whatever the user happened to
/// have set, and a stray `DEEPSEEK_API_KEY` in a parent shell would become this
/// installation's credential with nothing saying so.
const INHERIT: &[&str] = &[
    "PATH",
    "SYSTEMROOT",
    "WINDIR",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "PATHEXT",
    "COMSPEC",
    "APPDATA",
    "LOCALAPPDATA",
    "LANG",
];

/// How long to wait for a listener. Cold-starting a bundled Node process on a
/// spinning disk with a 1 MB bundle to evaluate is slower than anything in
/// development, and a timeout that fires there is a bug report about a working
/// machine.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);

pub struct Sidecar {
    pub info: BootInfo,
    pub child: Child,
}

/// Starts the bundled harness and waits for it to say where it landed.
///
/// Both pipes are drained by their own thread from the moment the process
/// exists. That is not tidiness: a pipe nobody reads fills, and the writer
/// blocks - so a sidecar that logs more than a few kilobytes before the
/// handshake would hang with a healthy-looking process and no window.
pub fn start(resources: &Path, settings: &Settings, log_path: &Path) -> Result<Sidecar, String> {
    let resources = windows_usable(resources.to_path_buf());
    let exe = resources.join("orrery-harness.exe");
    let script = resources.join("server.mjs");

    if !exe.is_file() {
        return Err(format!("no sidecar runtime at {}", exe.display()));
    }
    if !script.is_file() {
        return Err(format!("no sidecar bundle at {}", script.display()));
    }

    let log = open_log(log_path)?;

    // Recorded before the process exists, because the interesting failure of a
    // packaged build is not "the harness crashed" but "the shell looked in a
    // place that is not where the bundle went", and only this line says what was
    // asked for.
    log_line(
        &log,
        &format!("sidecar paths: exe={} script={}", exe.display(), script.display()),
    );

    let mut command = Command::new(&exe);
    command
        .arg(&script)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    for name in INHERIT {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }

    for (name, value) in &settings.extra_env {
        command.env(name, value);
    }

    command
        .env("ORRERY_SERVED_BY_TAURI", "1")
        // Port 0 means the operating system picks one, so two installations on
        // one machine - or a stale process from a crashed run - cannot collide
        // into a sidecar that silently serves the first listener.
        .env("ORRERY_PORT", "0")
        .env("ORRERY_DATA_DIR", &settings.data_dir)
        .env("ORRERY_WORKSPACE", &settings.workspace)
        .env("ORRERY_ALLOWED_ORIGINS", "tauri://localhost,http://tauri.localhost")
        // The child does not inherit the parent's environment, so the setting
        // that keeps a local-first app from phoning home has to be said here.
        .env("COPILOTKIT_TELEMETRY_DISABLED", "1");

    let mut child = command
        .spawn()
        .map_err(|error| format!("{}: {error}", exe.display()))?;

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "the sidecar's stdout was not piped".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "the sidecar's stderr was not piped".to_string())?;

    let (sender, receiver) = mpsc::channel::<BootInfo>();

    // The sender is moved, not cloned: holding a second one here would keep the
    // channel open after the reader thread finished, so a sidecar that died on
    // the way up would be reported as a 30-second timeout instead of what it
    // was - a process that exited before it was ready.
    read_stdout(stdout, Arc::clone(&log), sender);
    read_stderr(stderr, Arc::clone(&log));

    let info = match receiver.recv_timeout(HANDSHAKE_TIMEOUT) {
        Ok(info) => info,
        Err(RecvTimeoutError::Timeout) => {
            let _ = child.kill();
            return Err(format!(
                "the sidecar did not report its port within {}s. Last lines: {}",
                HANDSHAKE_TIMEOUT.as_secs(),
                log_path.display()
            ));
        }
        Err(RecvTimeoutError::Disconnected) => {
            // The reader reached the end of stdout without ever finding the
            // line, which means the process died on the way up.
            let status = child.wait().ok();
            return Err(format!(
                "the sidecar exited before it was ready ({}). Last lines: {}",
                status
                    .and_then(|value| value.code())
                    .map(|code| code.to_string())
                    .unwrap_or_else(|| "signal".to_string()),
                log_path.display()
            ));
        }
    };

    Ok(Sidecar { info, child })
}

fn read_stdout(
    pipe: std::process::ChildStdout,
    log: Arc<Mutex<File>>,
    sender: mpsc::Sender<BootInfo>,
) {
    thread::spawn(move || {
        for line in BufReader::new(pipe).lines() {
            let Ok(line) = line else { break };

            if let Some(payload) = line.strip_prefix(HANDSHAKE_PREFIX) {
                match serde_json::from_str::<HandshakeLine>(payload.trim()) {
                    Ok(parsed) => {
                        let _ = sender.send(BootInfo {
                            url: format!("http://127.0.0.1:{}", parsed.port),
                            token: parsed.token,
                        });
                        // The line itself is the only thing on this stream that
                        // carries the token, so it is noted rather than logged.
                        log_line(&log, "[handshake received, not written here]");
                    }
                    Err(error) => log_line(&log, &format!("unusable handshake line: {error}")),
                }
                continue
            }

            log_line(&log, &line);
        }
        // Dropping the sender is how a dead sidecar reaches the waiting thread.
    });
}

fn read_stderr(pipe: std::process::ChildStderr, log: Arc<Mutex<File>>) {
    thread::spawn(move || {
        for line in BufReader::new(pipe).lines().map_while(Result::ok) {
            log_line(&log, &line);
        }
    });
}

fn log_line(log: &Arc<Mutex<File>>, line: &str) {
    if let Ok(mut file) = log.lock() {
        let _ = writeln!(file, "{line}");
    }
}

fn open_log(path: &Path) -> Result<Arc<Mutex<File>>, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("{}: {error}", parent.display()))?;
    }

    OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map(|file| Arc::new(Mutex::new(file)))
        .map_err(|error| format!("{}: {error}", path.display()))
}

/// Where the packaged run writes, next to the databases it starts.
pub fn log_path(app_data: &Path) -> PathBuf {
    app_data.join("logs").join("sidecar.log")
}

/// Turns a Windows verbatim path into one Node can read.
///
/// Tauri's resource resolution hands back `\\?\D:\...`. `is_file()` and
/// `CreateProcess` both accept that, and Node's module loader does not: it walks
/// the string as an ordinary path, treats `\\?\D:` as a drive-relative name, and
/// arrives at `D:` - a directory - with `EISDIR`. Found in the first packaged
/// run, where every file existed and the sidecar still died before printing a
/// line.
///
/// Only worth doing on Windows, and only for the paths handed to the child: the
/// shell's own file operations are happier with the verbatim form.
fn windows_usable(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();

    let stripped = match text.strip_prefix(r"\\?\UNC\") {
        // A verbatim UNC path still needs its server and share in front of it,
        // or the stripped form names a local file called "server".
        Some(rest) => format!(r"\\{rest}"),
        None => text.strip_prefix(r"\\?\").map(str::to_string).unwrap_or(text.into_owned()),
    };

    PathBuf::from(stripped)
}

#[derive(serde::Deserialize)]
struct HandshakeLine {
    port: u16,
    token: String,
}

/// Stops the sidecar. Called on the way out so no `orrery-harness.exe` keeps a
/// database open, a port bound, or a shell tree alive after the window is gone.
pub fn shutdown(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}
