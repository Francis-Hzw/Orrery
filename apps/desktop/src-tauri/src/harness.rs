use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

use crate::boot::BootInfo;
use crate::process_tree::ProcessTree;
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
    pub child: ProcessTree,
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
fn start(
    resources: &Path,
    app_data: &Path,
    log_path: &Path,
    stopping: &AtomicBool,
) -> Result<Sidecar, String> {
    if stopping.load(Ordering::SeqCst) {
        return Err("sidecar startup cancelled".to_string());
    }
    crate::backup::recover_pending(app_data)?;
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
        &format!(
            "sidecar paths: exe={} script={}",
            exe.display(),
            script.display()
        ),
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
        .env(
            "ORRERY_ALLOWED_ORIGINS",
            "tauri://localhost,http://tauri.localhost",
        )
        // The child does not inherit the parent's environment, so the setting
        // that keeps a local-first app from phoning home has to be said here.
        .env("COPILOTKIT_TELEMETRY_DISABLED", "1");

    let mut child =
        ProcessTree::spawn(&mut command).map_err(|error| format!("{}: {error}", exe.display()))?;
    log_line(&log, &format!("sidecar pid={}", child.child.id()));

    let stdout = child
        .child
        .stdout
        .take()
        .ok_or_else(|| "the sidecar's stdout was not piped".to_string())?;
    let stderr = child
        .child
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

    let info = match wait_for_boot(&receiver, stopping, HANDSHAKE_TIMEOUT) {
        Ok(info) => info,
        Err(BootWaitError::Cancelled) => return Err("sidecar startup cancelled".to_string()),
        Err(BootWaitError::TimedOut) => {
            return Err(format!(
                "the sidecar did not report its port within {}s. Last lines: {}",
                HANDSHAKE_TIMEOUT.as_secs(),
                log_path.display()
            ));
        }
        Err(BootWaitError::Closed) => {
            // EOF is not proof of exit: a child can close stdout and stay alive.
            // Never block on wait() here; dropping the attempt stops its whole job.
            let status = child.try_wait().ok().flatten();
            return Err(format!(
                "the sidecar closed stdout before it was ready ({}). Last lines: {}",
                status
                    .and_then(|value| value.code())
                    .map(|code| code.to_string())
                    .unwrap_or_else(|| "no exit status".to_string()),
                log_path.display()
            ));
        }
    };

    Ok(Sidecar { info, child })
}

#[derive(Debug)]
enum BootWaitError {
    Cancelled,
    TimedOut,
    Closed,
}

fn wait_for_boot(
    receiver: &mpsc::Receiver<BootInfo>,
    stopping: &AtomicBool,
    timeout: Duration,
) -> Result<BootInfo, BootWaitError> {
    let started = Instant::now();
    loop {
        if stopping.load(Ordering::SeqCst) {
            return Err(BootWaitError::Cancelled);
        }
        match receiver.recv_timeout(POLL.min(timeout.saturating_sub(started.elapsed()))) {
            Ok(info) => return Ok(info),
            Err(RecvTimeoutError::Timeout) if started.elapsed() < timeout => continue,
            Err(RecvTimeoutError::Timeout) => return Err(BootWaitError::TimedOut),
            Err(RecvTimeoutError::Disconnected) => return Err(BootWaitError::Closed),
        }
    }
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
                continue;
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
        None => text
            .strip_prefix(r"\\?\")
            .map(str::to_string)
            .unwrap_or(text.into_owned()),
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
fn shutdown(child: &mut ProcessTree, log_path: &Path) {
    if let Err(error) = child.stop() {
        note(log_path, &format!("sidecar cleanup failed: {error}"));
    }
}

/// Keeps a sidecar alive for as long as the application is open.
///
/// Without this, one crash inside the harness means the window sits there
/// looking healthy while every request it makes fails, and the only thing the
/// user can do is work out that the process behind it is gone.
struct Maintenance {
    action: Box<dyn FnOnce(&Path) -> Result<(), String> + Send>,
    reply: mpsc::Sender<Result<(), String>>,
}
pub struct Supervisor {
    maintenance: Arc<Mutex<Option<Maintenance>>>,
    maintenance_busy: AtomicBool,
    stopping: Arc<AtomicBool>,
    restart_requested: Arc<AtomicBool>,
    worker: Mutex<Option<thread::JoinHandle<()>>>,
    log_path: PathBuf,
}

/// How long between two looks at the child. Long enough that a live sidecar
/// costs nothing, short enough that a stop is not noticed.
const POLL: Duration = Duration::from_millis(100);

/// Waits between the first, second and third restart. A machine that is out of
/// disk or a bundle that cannot start will fail fast and forever, so the retries
/// are finite and the third one says so in the log.
const BACKOFF: [Duration; 3] = [
    Duration::from_secs(1),
    Duration::from_secs(3),
    Duration::from_secs(9),
];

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
        let stopping = Arc::new(AtomicBool::new(false));
        let restart_requested = Arc::new(AtomicBool::new(false));
        let Sidecar { info, child } = start(&resources, &app_data, &log_path, &stopping)?;
        let worker_log = log_path.clone();
        let maintenance = Arc::new(Mutex::new(None));
        let worker_maintenance = Arc::clone(&maintenance);

        let worker = thread::spawn({
            let (stopping, restart_requested, app) = (
                Arc::clone(&stopping),
                Arc::clone(&restart_requested),
                app.clone(),
            );
            move || {
                watch(
                    child,
                    resources,
                    app_data,
                    worker_log,
                    stopping,
                    restart_requested,
                    worker_maintenance,
                    app,
                )
            }
        });

        Ok((
            Self {
                stopping,
                restart_requested,
                worker: Mutex::new(Some(worker)),
                maintenance,
                maintenance_busy: AtomicBool::new(false),
                log_path,
            },
            info,
        ))
    }

    /// Brings the sidecar back with whatever is on disk now.
    ///
    /// The panel cannot apply a changed workspace or key by itself: those enter
    /// the child's environment at spawn, and the graph holds the model it was
    /// built with for the life of the process. So saving means restarting, and
    /// saying so is better than a settings file that takes effect at some
    /// undefined later point.
    pub fn is_maintaining(&self) -> bool { self.maintenance_busy.load(Ordering::SeqCst) }

    /// Runs only after the owned sidecar tree has exited, then always restarts it.
    pub fn with_stopped(&self, action: impl FnOnce(&Path) -> Result<(), String> + Send + 'static) -> Result<(), String> {
        if self.maintenance_busy.swap(true, Ordering::SeqCst) { return Err("已有数据维护正在执行".into()); }
        let result = (|| {
            if self.stopping.load(Ordering::SeqCst) { return Err("应用正在退出".into()); }
            let (reply, receiver) = mpsc::channel();
            *self.maintenance.lock().map_err(|_| "维护锁不可用")? = Some(Maintenance { action: Box::new(action), reply });
            self.restart_requested.store(true, Ordering::SeqCst);
            loop {
                match receiver.recv_timeout(POLL) {
                    Ok(result) => return result,
                    Err(RecvTimeoutError::Disconnected) => return Err("数据维护未完成".into()),
                    Err(RecvTimeoutError::Timeout) => {
                        let dead = self.worker.lock().map_err(|_| "维护线程不可用")?.as_ref().is_none_or(|w| w.is_finished());
                        if dead || self.stopping.load(Ordering::SeqCst) {
                            self.maintenance.lock().map_err(|_| "维护锁不可用")?.take();
                            return Err("服务监督线程已停止，未执行待处理维护".into());
                        }
                    }
                }
            }
        })();
        self.maintenance_busy.store(false, Ordering::SeqCst);
        result
    }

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

        // Hold the lock across join so concurrent stop calls all wait for cleanup.
        let mut worker = self
            .worker
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(worker) = worker.take() {
            if worker.join().is_err() {
                note(
                    &self.log_path,
                    "sidecar supervisor panicked during shutdown",
                );
            }
        }
    }
}

impl Drop for Supervisor {
    fn drop(&mut self) {
        self.stop();
    }
}

#[allow(clippy::too_many_arguments)]
fn watch(
    mut child: ProcessTree,
    resources: PathBuf,
    app_data: PathBuf,
    log_path: PathBuf,
    stopping: Arc<AtomicBool>,
    restart_requested: Arc<AtomicBool>,
    maintenance: Arc<Mutex<Option<Maintenance>>>,
    app: AppHandle,
) {
    let mut failures = 0usize;

    loop {
        let started = Instant::now();

        let waited = wait_for_exit(&mut child, &stopping, &restart_requested);
        // Also reap descendants when Node died on its own before starting a replacement.
        shutdown(&mut child, &log_path);
        if let Some(job) = maintenance.lock().unwrap_or_else(|p| p.into_inner()).take() {
            let result = child.stop().map_err(|_| "后台进程尚未完全退出，未执行数据维护".to_string()).and_then(|_| (job.action)(&resources));
            let _ = job.reply.send(result);
        }
        let (intentional, mut reason) = match waited {
            Waited::Closing => return,
            // Asked for, so not a failure: it happens immediately and does not
            // spend the crash budget. If the new configuration then fails to come
            // up, the attempts after it are crashes like any other and back off.
            Waited::Restarting => (true, "the settings changed".to_string()),
            Waited::Exited(status) => {
                (false, format!("the sidecar exited ({})", describe(&status)))
            }
            Waited::Failed(error) => {
                note(&log_path, &format!("cannot inspect sidecar: {error}"));
                return;
            }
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
                        note(
                            &log_path,
                            &format!("{reason}; giving up after {failures} restart attempts"),
                        );
                        return;
                    }
                }
            };

            if delay.is_zero() {
                note(&log_path, &format!("{reason}; restarting now"));
            } else {
                note(
                    &log_path,
                    &format!("{reason}; restarting in {}s", delay.as_secs()),
                );
                if !wait_or_stop(&stopping, delay) {
                    return;
                }
            }

            if stopping.load(Ordering::SeqCst) {
                return;
            }

            match start(&resources, &app_data, &log_path, &stopping) {
                Ok(Sidecar { info, child: next }) => {
                    if stopping.load(Ordering::SeqCst) {
                        // Dropping next reaps a handshake that raced with stop.
                        return;
                    }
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
    Failed(std::io::Error),
}

fn wait_for_exit(
    child: &mut ProcessTree,
    stopping: &AtomicBool,
    restart_requested: &AtomicBool,
) -> Waited {
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Waited::Exited(status),
            Ok(None) => {
                if stopping.load(Ordering::SeqCst) {
                    return Waited::Closing;
                }
                if restart_requested.swap(false, Ordering::SeqCst) {
                    return Waited::Restarting;
                }
                thread::sleep(POLL);
            }
            // Nothing can be learned about a process this handle cannot query.
            // Continuing to restart would be guessing, so the app stops with it.
            Err(error) => return Waited::Failed(error),
        }
    }
}

/// Backoff must yield promptly to shutdown, even during the longest restart delay.
fn wait_or_stop(stopping: &AtomicBool, delay: Duration) -> bool {
    let started = Instant::now();
    while started.elapsed() < delay {
        if stopping.load(Ordering::SeqCst) {
            return false;
        }
        thread::sleep(POLL.min(delay.saturating_sub(started.elapsed())));
    }
    !stopping.load(Ordering::SeqCst)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handshake_returns_the_reported_endpoint() {
        let (sender, receiver) = mpsc::channel();
        sender
            .send(BootInfo {
                url: "http://127.0.0.1:12345".into(),
                token: "fixture".into(),
            })
            .unwrap();
        let info = wait_for_boot(&receiver, &AtomicBool::new(false), HANDSHAKE_TIMEOUT).unwrap();
        assert_eq!(info.url, "http://127.0.0.1:12345");
        assert_eq!(info.token, "fixture");
    }

    #[test]
    fn handshake_eof_and_timeout_are_distinct() {
        let (sender, receiver) = mpsc::channel();
        assert!(matches!(
            wait_for_boot(
                &receiver,
                &AtomicBool::new(false),
                Duration::from_millis(10)
            ),
            Err(BootWaitError::TimedOut)
        ));
        drop(sender);
        assert!(matches!(
            wait_for_boot(&receiver, &AtomicBool::new(false), HANDSHAKE_TIMEOUT),
            Err(BootWaitError::Closed)
        ));
    }

    #[test]
    fn stopping_interrupts_a_pending_handshake() {
        let (_sender, receiver) = mpsc::channel();
        let stopping = Arc::new(AtomicBool::new(false));
        let stop = Arc::clone(&stopping);
        let worker = thread::spawn(move || {
            thread::sleep(Duration::from_millis(25));
            stop.store(true, Ordering::SeqCst);
        });
        let started = Instant::now();
        assert!(matches!(
            wait_for_boot(&receiver, &stopping, Duration::from_millis(500)),
            Err(BootWaitError::Cancelled)
        ));
        assert!(started.elapsed() < Duration::from_secs(2));
        worker.join().unwrap();
    }

    #[test]
    fn stopping_interrupts_the_longest_restart_backoff() {
        let stopping = Arc::new(AtomicBool::new(false));
        let stop = Arc::clone(&stopping);
        let worker = thread::spawn(move || {
            thread::sleep(Duration::from_millis(25));
            stop.store(true, Ordering::SeqCst);
        });
        let started = Instant::now();
        assert!(!wait_or_stop(&stopping, BACKOFF[2]));
        assert!(started.elapsed() < Duration::from_secs(2));
        worker.join().unwrap();
    }

    fn supervisor_fixture() -> (Supervisor, Arc<AtomicBool>) {
        let stopping = Arc::new(AtomicBool::new(false));
        let cleaned = Arc::new(AtomicBool::new(false));
        let stop = Arc::clone(&stopping);
        let done = Arc::clone(&cleaned);
        let worker = thread::spawn(move || {
            assert!(!wait_or_stop(&stop, Duration::from_secs(30)));
            // Model cleanup that is still in progress after a stop was requested.
            thread::sleep(Duration::from_millis(30));
            done.store(true, Ordering::SeqCst);
        });
        (
            Supervisor {
                stopping,
                restart_requested: Arc::new(AtomicBool::new(false)),
                worker: Mutex::new(Some(worker)),
                log_path: PathBuf::new(),
                maintenance: Arc::new(Mutex::new(None)),
                maintenance_busy: AtomicBool::new(false),
            },
            cleaned,
        )
    }

    #[test]
    fn stop_waits_for_cleanup_and_is_idempotent() {
        let (supervisor, cleaned) = supervisor_fixture();
        supervisor.stop();
        assert!(cleaned.load(Ordering::SeqCst));
        supervisor.stop();
    }

    #[test]
    fn dropping_supervisor_waits_for_cleanup() {
        let (supervisor, cleaned) = supervisor_fixture();
        drop(supervisor);
        assert!(cleaned.load(Ordering::SeqCst));
    }
}
