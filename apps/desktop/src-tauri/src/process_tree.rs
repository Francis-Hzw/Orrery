//! Kernel-owned process lifetime. No process-name or port based killing.
use std::io;
use std::process::{Child, Command, ExitStatus};

/// Must precede the first spawn. Keeping this job in static storage is deliberate:
/// even a desktop crash closes its last handle and kills all inherited descendants.
/// The handle is not inheritable, so a child cannot keep its own owner job alive.
pub fn contain_desktop() -> io::Result<()> {
    #[cfg(windows)]
    {
        use std::sync::OnceLock;
        static OWNER: OnceLock<Result<windows::Job, String>> = OnceLock::new();
        OWNER
            .get_or_init(|| windows::Job::for_current_process().map_err(|error| error.to_string()))
            .as_ref()
            .map(|_| ())
            .map_err(|error| io::Error::other(error.clone()))
    }
    #[cfg(not(windows))]
    Ok(())
}

/// A separate job per sidecar attempt also reaps tools on restart and sidecar crash.
/// Dropping a partially started attempt is cleanup, including handshake failures.
pub struct ProcessTree {
    pub child: Child,
    #[cfg(windows)]
    job: windows::Job,
    stopped: bool,
}

impl ProcessTree {
    pub fn spawn(command: &mut Command) -> io::Result<Self> {
        #[cfg(windows)]
        {
            windows::spawn(command)
        }
        #[cfg(not(windows))]
        Ok(Self {
            child: command.spawn()?,
            stopped: false,
        })
    }

    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.child.try_wait()
    }

    /// Wait for every owned process, not just the immediate Node child.
    pub fn stop(&mut self) -> io::Result<()> {
        if self.stopped {
            return Ok(());
        }
        #[cfg(windows)]
        self.job.terminate()?;
        #[cfg(not(windows))]
        if self.child.try_wait()?.is_none() {
            self.child.kill()?;
        }
        self.child.wait()?;
        self.stopped = true;
        Ok(())
    }
}

impl Drop for ProcessTree {
    fn drop(&mut self) {
        let _ = self.stop();
        // If termination failed, closing the job handle is still kill-on-close.
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::mem::size_of;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::os::windows::process::CommandExt;
    use std::ptr::{null, null_mut};
    use std::thread;
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
        JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
        TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, OpenThread, ResumeThread, CREATE_NO_WINDOW, CREATE_SUSPENDED,
        THREAD_SUSPEND_RESUME,
    };

    pub struct Job(OwnedHandle);

    impl Job {
        fn new() -> io::Result<Self> {
            // SAFETY: null attributes/name create an unnamed, non-inheritable job.
            let handle = unsafe { CreateJobObjectW(null(), null()) };
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: the successful call transfers a unique owned handle.
            let job = Self(unsafe { OwnedHandle::from_raw_handle(handle) });
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            // SAFETY: limits is a valid buffer of the declared size and information class.
            if unsafe {
                SetInformationJobObject(
                    job.handle(),
                    JobObjectExtendedLimitInformation,
                    (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            } == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(job)
        }

        fn handle(&self) -> HANDLE {
            self.0.as_raw_handle()
        }

        fn assign(&self, process: HANDLE) -> io::Result<()> {
            // SAFETY: both process and job handles remain valid through this call.
            if unsafe { AssignProcessToJobObject(self.handle(), process) } == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }

        pub fn for_current_process() -> io::Result<Self> {
            let job = Self::new()?;
            // SAFETY: GetCurrentProcess returns the caller's valid pseudo-handle.
            job.assign(unsafe { GetCurrentProcess() })?;
            Ok(job)
        }

        pub fn terminate(&self) -> io::Result<()> {
            // SAFETY: this job owns only this sidecar attempt and its descendants.
            if unsafe { TerminateJobObject(self.handle(), 1) } == 0 {
                return Err(io::Error::last_os_error());
            }
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
                // SAFETY: accounting has the class's layout, size, and writable lifetime.
                if unsafe {
                    QueryInformationJobObject(
                        self.handle(),
                        JobObjectBasicAccountingInformation,
                        (&mut accounting as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                        size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                        null_mut(),
                    )
                } == 0
                {
                    return Err(io::Error::last_os_error());
                }
                if accounting.ActiveProcesses == 0 {
                    return Ok(());
                }
                if Instant::now() >= deadline {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "sidecar process tree did not exit",
                    ));
                }
                thread::sleep(Duration::from_millis(10));
            }
        }
    }

    pub fn spawn(command: &mut Command) -> io::Result<ProcessTree> {
        let job = Job::new()?;
        // No descendant can escape before assignment: the primary thread is suspended.
        // The desktop owner job covers even a crash between spawn and assignment.
        command.creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW);
        let mut child = command.spawn()?;
        if let Err(error) = job
            .assign(child.as_raw_handle())
            .and_then(|_| resume_primary(child.id()))
        {
            // In particular, never resume an uncontained process on assignment failure.
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
        Ok(ProcessTree {
            child,
            job,
            stopped: false,
        })
    }

    fn resume_primary(pid: u32) -> io::Result<()> {
        // std::process retains the process handle but closes the primary thread handle.
        // A freshly created suspended process has exactly one thread; locate that thread
        // through the documented ToolHelp API before letting any user code execute.
        // SAFETY: the snapshot call has no borrowed buffers.
        let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: successful snapshot handles must be closed once.
        let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot) };
        let mut entry = THREADENTRY32 {
            dwSize: size_of::<THREADENTRY32>() as u32,
            ..Default::default()
        };
        // SAFETY: the snapshot and entry are valid for enumeration.
        let mut found = unsafe { Thread32First(snapshot.as_raw_handle(), &mut entry) };
        while found != 0 {
            if entry.th32OwnerProcessID == pid {
                // SAFETY: only request resume access to this suspended child's thread.
                let thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
                if thread.is_null() {
                    return Err(io::Error::last_os_error());
                }
                // SAFETY: this is a new owned thread handle.
                let thread = unsafe { OwnedHandle::from_raw_handle(thread) };
                // SAFETY: the thread is the child's primary thread and is suspended once.
                if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX {
                    return Err(io::Error::last_os_error());
                }
                return Ok(());
            }
            // SAFETY: same snapshot and writable entry as the first call.
            found = unsafe { Thread32Next(snapshot.as_raw_handle(), &mut entry) };
        }
        Err(io::Error::new(
            io::ErrorKind::NotFound,
            "suspended sidecar thread not found",
        ))
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::fs::{self, OpenOptions};
    use std::net::TcpListener;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::path::{Path, PathBuf};
    use std::process::Stdio;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::thread;
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
    };

    struct Scratch(PathBuf);
    impl Scratch {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let path = std::env::temp_dir().join(format!(
                "orrery-process-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn fixture(role: &str, root: &Path) -> Command {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args([
                "--ignored",
                "--exact",
                "process_tree::tests::process_fixture",
            ])
            .env("ORRERY_PROCESS_FIXTURE", role)
            .env("ORRERY_PROCESS_ROOT", root)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        command
    }

    fn wait_file(path: &Path) -> String {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Ok(value) = fs::read_to_string(path) {
                if !value.is_empty() {
                    return value;
                }
            }
            assert!(
                Instant::now() < deadline,
                "fixture never became ready: {}",
                path.display()
            );
            thread::sleep(Duration::from_millis(10));
        }
    }

    fn leaf(root: &Path) -> (OwnedHandle, u16) {
        let value = wait_file(&root.join("leaf-ready"));
        let (pid, port) = value.split_once(':').unwrap();
        // SAFETY: synchronization access only; the live fixture reports its own pid.
        let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid.parse().unwrap()) };
        assert!(!handle.is_null(), "leaf exited before its owner");
        // SAFETY: OpenProcess returned a unique handle owned by this test.
        (
            unsafe { OwnedHandle::from_raw_handle(handle) },
            port.parse().unwrap(),
        )
    }

    fn assert_reaped(handle: &OwnedHandle, port: u16, root: &Path) {
        // SAFETY: handle is a valid process handle opened for synchronization.
        assert_eq!(
            unsafe { WaitForSingleObject(handle.as_raw_handle(), 5_000) },
            WAIT_OBJECT_0,
            "descendant survived cleanup"
        );
        let _listener =
            TcpListener::bind(("127.0.0.1", port)).expect("descendant still owns listener");
        let _file = OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(root.join("locked"))
            .expect("descendant still holds exclusive file lock");
    }

    fn exercise_stop(drop_owner: bool) {
        let root = Scratch::new();
        let mut tree = ProcessTree::spawn(&mut fixture("parent", &root.0)).unwrap();
        let (handle, port) = leaf(&root.0);
        wait_file(&root.0.join("parent-ready"));
        if !drop_owner {
            tree.stop().unwrap();
            tree.stop().unwrap();
            assert_reaped(&handle, port, &root.0);
        }
        drop(tree);
        assert_reaped(&handle, port, &root.0);
    }

    #[test]
    fn stop_reaps_descendants_and_releases_ports_and_files() {
        exercise_stop(false);
    }

    #[test]
    fn drop_reaps_a_partially_started_attempt() {
        exercise_stop(true);
    }

    #[test]
    fn reaps_descendants_even_after_the_sidecar_exited() {
        let root = Scratch::new();
        let mut tree = ProcessTree::spawn(&mut fixture("parent", &root.0)).unwrap();
        let (handle, port) = leaf(&root.0);
        tree.child.kill().unwrap();
        tree.child.wait().unwrap();
        // A direct child wait would appear successful here while the leaf is alive.
        assert_eq!(
            unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) },
            WAIT_TIMEOUT
        );
        tree.stop().unwrap();
        assert_reaped(&handle, port, &root.0);
    }

    #[test]
    fn one_attempt_does_not_kill_another_attempt() {
        let first_root = Scratch::new();
        let second_root = Scratch::new();
        let mut first = ProcessTree::spawn(&mut fixture("parent", &first_root.0)).unwrap();
        let mut second = ProcessTree::spawn(&mut fixture("parent", &second_root.0)).unwrap();
        let (first_handle, first_port) = leaf(&first_root.0);
        let (second_handle, second_port) = leaf(&second_root.0);
        first.stop().unwrap();
        assert_reaped(&first_handle, first_port, &first_root.0);
        assert_eq!(
            unsafe { WaitForSingleObject(second_handle.as_raw_handle(), 0) },
            WAIT_TIMEOUT
        );
        assert!(second.try_wait().unwrap().is_none());
        second.stop().unwrap();
        assert_reaped(&second_handle, second_port, &second_root.0);
    }

    #[test]
    fn killing_the_desktop_owner_reaps_all_descendants() {
        let root = Scratch::new();
        // The outer job is only a test cleanup guard. Killing just its direct child
        // simulates taskkill /F of the desktop, without sending a signal to the sidecar.
        let mut owner = ProcessTree::spawn(&mut fixture("owner", &root.0)).unwrap();
        wait_file(&root.0.join("owner-ready"));
        let (handle, port) = leaf(&root.0);
        owner.child.kill().unwrap();
        owner.child.wait().unwrap();
        assert_reaped(&handle, port, &root.0);
    }

    #[test]
    #[ignore = "subprocess fixture, invoked by process tree regression tests"]
    fn process_fixture() {
        let Ok(role) = std::env::var("ORRERY_PROCESS_FIXTURE") else {
            return;
        };
        let root = PathBuf::from(std::env::var_os("ORRERY_PROCESS_ROOT").unwrap());
        let mut owned = None;
        let mut leaf_process = None;
        let mut listener = None;
        let mut locked = None;
        if role == "owner" {
            contain_desktop().unwrap();
            owned = Some(ProcessTree::spawn(&mut fixture("parent", &root)).unwrap());
            wait_file(&root.join("parent-ready"));
            fs::write(root.join("owner-ready"), b"ready").unwrap();
        } else if role == "parent" {
            leaf_process = Some(fixture("leaf", &root).spawn().unwrap());
            wait_file(&root.join("leaf-ready"));
            fs::write(root.join("parent-ready"), b"ready").unwrap();
        } else if role == "leaf" {
            locked = Some(
                OpenOptions::new()
                    .create(true)
                    .truncate(true)
                    .write(true)
                    .share_mode(0)
                    .open(root.join("locked"))
                    .unwrap(),
            );
            let socket = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            fs::write(
                root.join("leaf-ready"),
                format!(
                    "{}:{}",
                    std::process::id(),
                    socket.local_addr().unwrap().port()
                ),
            )
            .unwrap();
            listener = Some(socket);
        } else {
            panic!("unknown fixture role");
        }
        // Safety net for an interrupted test run; normal tests terminate us much sooner.
        thread::sleep(Duration::from_secs(45));
        if let Some(mut child) = leaf_process {
            let _ = child.kill();
            let _ = child.wait();
        }
        drop((owned, listener, locked));
    }
}
