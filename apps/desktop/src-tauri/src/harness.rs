use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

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
///
/// The settings are read here, on every attempt, rather than handed in: the
/// panel writes them at runtime, and a supervisor holding a copy would restart a
/// configuration the user has already changed.
pub fn start(resources: &Path, app_data: &Path, log_path: &Path) -> Result<Sidecar, String> {
    let settings = Settings::load(app_data)?;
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

/// Keeps a sidecar alive for as long as the application is open.
///
/// Without this, one crash inside the harness means the window sits there
/// looking healthy while every request it makes fails, and the only thing the
/// user can do is work out that the process behind it is gone.
pub struct Supervisor {
    stopping: Arc<AtomicBool>,
    stopped: Arc<AtomicBool>,
    restart_requested: Arc<AtomicBool>,
}

/// How long between two looks at the child. Long enough that a live sidecar
/// costs nothing, short enough that a stop is not noticed.
const POLL: Duration = Duration::from_millis(100);

/// Waits between the first, second and third restart. A machine that is out of
/// disk or a bundle that cannot start will fail fast and forever, so the retries
/// are finite and the third one says so in the log.
const BACKOFF: [Duration; 3] = [Duration::from_secs(1), Duration::from_secs(3), Duration::from_secs(9)];

/// A sidecar that stayed up this long earns a fresh budget, so one crash after
/// three hours of work does not spend the retries a crash loop would need.
const RESET_AFTER: Duration = Duration::from_secs(60);

impl Supervisor {
    /// Spawns the first attempt on the calling thread, because the window must
    /// not exist before there is an endpoint to talk to, and hands the watching
    /// to a worker.
    pub fn launch(
        app: &AppHandle,
        resources: PathBuf,
        app_data: PathBuf,
        log_path: PathBuf,
    ) -> Result<(Self, BootInfo), String> {
        let Sidecar { info, child } = start(&resources, &app_data, &log_path)?;

        let stopping = Arc::new(AtomicBool::new(false));
        let stopped = Arc::new(AtomicBool::new(false));
        let restart_requested = Arc::new(AtomicBool::new(false));

        thread::spawn({
            let (stopping, stopped, restart_requested, app) = (
                Arc::clone(&stopping),
                Arc::clone(&stopped),
                Arc::clone(&restart_requested),
                app.clone(),
            );
            move || watch(child, resources, app_data, log_path, stopping, stopped, restart_requested, app)
        });

        Ok((Self { stopping, stopped, restart_requested }, info))
    }

    /// Brings the sidecar back with whatever is on disk now.
    ///
    /// The panel cannot apply a changed workspace or key by itself: those enter
    /// the child's environment at spawn, and the graph holds the model it was
    /// built with for the life of the process. So saving means restarting, and
    /// saying so is better than a settings file that takes effect at some
    /// undefined later point.
    pub fn restart(&self) {
        self.restart_requested.store(true, Ordering::SeqCst);
    }

    /// Stops the sidecar and waits until it is confirmed gone.
    ///
    /// The wait is the point. Returning while the worker still has to kill the
    /// child lets the process table win the race: the desktop binary exits, and
    /// an `orrery-harness.exe` is left holding a port and a database that the
    /// next launch can neither see nor stop.
    pub fn stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);

        for _ in 0..100 {
            if self.stopped.load(Ordering::SeqCst) {
                return;
            }
            thread::sleep(Duration::from_millis(20));
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn watch(
    mut child: Child,
    resources: PathBuf,
    app_data: PathBuf,
    log_path: PathBuf,
    stopping: Arc<AtomicBool>,
    stopped: Arc<AtomicBool>,
    restart_requested: Arc<AtomicBool>,
    app: AppHandle,
) {
    let mut failures = 0usize;

    loop {
        let started = Instant::now();

        let (intentional, mut reason) = match wait_for_exit(&mut child, &stopping, &stopped, &restart_requested) {
            Waited::Closing => return,
            // Asked for, so not a failure: it happens immediately and does not
            // spend the crash budget. If the new configuration then fails to come
            // up, the attempts after it are crashes like any other and back off.
            Waited::Restarting => (true, "the settings changed".to_string()),
            Waited::Exited(status) => (false, format!("the sidecar exited ({})", describe(&status))),
        };

        let mut immediate = intentional;

        if intentional || started.elapsed() >= RESET_AFTER {
            failures = 0;
        }

        loop {
            let delay = if immediate {
                immediate = false;
                Duration::ZERO
            } else {
                match BACKOFF.get(failures).copied() {
                    Some(delay) => delay,
                    None => {
                        note(&log_path, &format!("{reason}; giving up after {failures} restart attempts"));
                        stopped.store(true, Ordering::SeqCst);
                        return;
                    }
                }
            };

            if delay.is_zero() {
                note(&log_path, &format!("{reason}; restarting now"));
            } else {
                note(&log_path, &format!("{reason}; restarting in {}s", delay.as_secs()));
                thread::sleep(delay);
            }

            if stopping.load(Ordering::SeqCst) {
                stopped.store(true, Ordering::SeqCst);
                return;
            }

            match start(&resources, &app_data, &log_path) {
                Ok(Sidecar { info, child: next }) => {
                    // The new endpoint and token have to be readable before the
                    // page reloads, or the reload asks the old port for the new
                    // conversation and the restart looks like the crash.
                    if let Some(state) = app.try_state::<Mutex<BootInfo>>() {
                        if let Ok(mut guard) = state.lock() {
                            *guard = info;
                        }
                    }
                    child = next;
                    reload(&app);
                    break;
                }
                Err(failure) => {
                    failures += 1;
                    // Replaced rather than added to: the next line has to say why
                    // the restart is being tried again, and "the sidecar exited"
                    // would describe a process that never reached a listener.
                    reason = format!("restart failed: {failure}");
                }
            }
        }
    }
}

/// Why the wait ended.
enum Waited {
    /// The process ended on its own.
    Exited(ExitStatus),
    /// The panel changed the settings, so this one was stopped deliberately.
    Restarting,
    /// The application is closing, and nothing follows.
    Closing,
}

fn wait_for_exit(
    child: &mut Child,
    stopping: &AtomicBool,
    stopped: &AtomicBool,
    restart_requested: &AtomicBool,
) -> Waited {
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Waited::Exited(status),
            Ok(None) => {
                if stopping.load(Ordering::SeqCst) {
                    shutdown(child);
                    stopped.store(true, Ordering::SeqCst);
                    return Waited::Closing;
                }
                if restart_requested.swap(false, Ordering::SeqCst) {
                    shutdown(child);
                    return Waited::Restarting;
                }
                thread::sleep(POLL);
            }
            // Nothing can be learned about a process this handle cannot query.
            // Continuing to restart would be guessing, so the app stops with it.
            Err(_) => {
                stopped.store(true, Ordering::SeqCst);
                return Waited::Closing;
            }
        }
    }
}

fn describe(status: &ExitStatus) -> String {
    match status.code() {
        Some(code) => format!("exit code {code}"),
        None => "killed by a signal".to_string(),
    }
}

/// Reloads the page so it re-reads the endpoint through `boot_info`.
///
/// On the main thread, because that is where the webview lives; this is called
/// from the worker, and a cross-thread webview call is exactly the kind of thing
/// that works on one platform and faults on another.
fn reload(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(window) = handle.get_webview_window("main") {
            let _ = window.reload();
        }
    });
}

/// A line from the shell in the sidecar's own log, so the one file a user is
/// sent to contains both halves of the story.
fn note(log_path: &Path, message: &str) {
    if let Ok(log) = open_log(log_path) {
        log_line(&log, &format!("[shell] {message}"));
    }
}
