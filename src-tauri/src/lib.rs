//! Barhomnz desktop shell.
//!
//! The UI and API are unchanged from the web build: a Node process serves
//! `dist/` and the `functions/api/**` handlers backed by a local SQLite
//! file. This layer only:
//!
//!  1. locates `node.exe` + the bundled server script,
//!  2. spawns it on loopback with the shop database under the user's app
//!     data directory,
//!  3. waits until the port actually accepts connections (so the window
//!     never loads a dead page), then creates the window pointed at it,
//!  4. kills the child on exit so no orphan Node process is left behind.
//!
//! Nothing here reaches the network: the server binds 127.0.0.1 only.

use std::io::Write;
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

/// Fixed local port. If something already answers on it (a dev server or a
/// previous instance), the shell reuses it instead of failing.
const PORT: u16 = 8787;
const READY_TIMEOUT: Duration = Duration::from_secs(30);

/// Append a line to `startup.log` in the app data directory.
///
/// Release builds have no console (`windows_subsystem = "windows"`), so
/// `eprintln!` is invisible — this file is the only way to diagnose a
/// failed sidecar start on the shop PC.
fn log_line(data_dir: &PathBuf, message: &str) {
    let _ = std::fs::create_dir_all(data_dir);
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(data_dir.join("startup.log"))
    {
        let _ = writeln!(file, "{message}");
    }
}

/// Strip the Windows extended-length path prefix (`\\?\`) that Tauri's
/// `resource_dir()` returns.
///
/// Node's CommonJS/ESM loader cannot resolve `\\?\C:\...` — it treats the
/// `C:` as a bare path and fails with `EISDIR: lstat 'C:'`, killing the
/// sidecar before it binds. Passing plain `C:\...` paths to the child
/// fixes it. `\\?\UNC\server\share` maps back to `\\server\share`.
fn plain_path(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy().to_string();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path
}

/// Holds the server child process so it can be killed on shutdown.
///
/// On Windows the child is also assigned to a `KILL_ON_JOB_CLOSE` job object:
/// when this shell exits for any reason — including the updater's
/// `std::process::exit(0)`, which bypasses Tauri's `RunEvent::Exit` — the OS
/// closes the job handle and terminates `node.exe` immediately. That frees the
/// bundled `node.exe` / `server/main.mjs` files before the NSIS updater
/// replaces them (otherwise Windows shows a "file in use — Retry" prompt).
struct ServerProcess {
    child: Mutex<Option<Child>>,
    #[cfg(windows)]
    job: Mutex<Option<usize>>,
}

impl ServerProcess {
    fn new(child: Option<Child>, job: Option<usize>) -> Self {
        #[cfg(not(windows))]
        let _ = job;
        Self {
            child: Mutex::new(child),
            #[cfg(windows)]
            job: Mutex::new(job),
        }
    }

    /// Kill the bundled server (and close its Windows job object, if any).
    fn kill(&self) {
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        #[cfg(windows)]
        if let Ok(mut guard) = self.job.lock() {
            if let Some(handle) = guard.take() {
                unsafe {
                    windows_sys::Win32::Foundation::CloseHandle(
                        handle as windows_sys::Win32::Foundation::HANDLE,
                    );
                }
            }
        }
    }
}

/// Windows: put the spawned sidecar in a job object that kills it when the
/// last handle closes (i.e. as soon as this process exits, gracefully or not).
/// Returns the job handle as `usize` so it can be kept in Tauri state.
#[cfg(windows)]
fn assign_kill_on_close_job(child: &Child, data_dir: &PathBuf) -> Option<usize> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            log_line(data_dir, "job object: CreateJobObjectW failed");
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let set_ok = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if set_ok == 0 {
            log_line(data_dir, "job object: SetInformationJobObject failed");
            CloseHandle(job);
            return None;
        }
        let process_handle = child.as_raw_handle() as HANDLE;
        if AssignProcessToJobObject(job, process_handle) == 0 {
            log_line(data_dir, "job object: AssignProcessToJobObject failed");
            CloseHandle(job);
            return None;
        }
        log_line(data_dir, "job object assigned (kill-on-close)");
        Some(job as usize)
    }
}

/// True when something is already listening on the app port.
fn port_is_open() -> bool {
    TcpStream::connect_timeout(
        &format!("127.0.0.1:{PORT}").parse().expect("static address"),
        Duration::from_millis(300),
    )
    .is_ok()
}

/// Resolve `(node_exe, server_script, root)` for bundled and dev layouts.
///
/// Bundled: `<resources>/node/node.exe` + `<resources>/server/main.mjs`,
/// with `dist/` and `migrations/` alongside under `<resources>`.
/// Dev: system `node` on PATH + the repo's built server bundle.
fn resolve_layout(app: &tauri::AppHandle) -> Option<(PathBuf, PathBuf, PathBuf)> {
    if let Ok(resources) = app.path().resource_dir() {
        // Bundled resources are nested under `app-resources/` (see
        // tauri.conf.json) so they cannot collide with Tauri's own files.
        for base in [resources.join("app-resources"), resources.clone()] {
            let node = base.join("node").join("node.exe");
            let script = base.join("server").join("main.mjs");
            if node.exists() && script.exists() {
                // Node cannot open `\\?\` paths; hand it plain ones.
                return Some((
                    plain_path(node),
                    plain_path(script),
                    plain_path(base),
                ));
            }
        }
    }

    // Dev fallback: walk up from src-tauri to the repo root.
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()?
        .to_path_buf();
    let script = root.join("server").join("dist").join("main.mjs");
    if script.exists() {
        return Some((PathBuf::from("node.exe"), script, root));
    }
    None
}

fn wait_until_ready() -> bool {
    let deadline = Instant::now() + READY_TIMEOUT;
    while Instant::now() < deadline {
        if port_is_open() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    false
}

/// Trivial IPC round-trip. Used to prove from the webview side that the
/// capability/permission wiring is actually working (a rejected IPC
/// bridge is what silently broke every export once).
#[tauri::command]
fn app_ping() -> String {
    "pong".to_string()
}

/// Quit the whole app (every window + the bundled server).
///
/// The UI cannot close the window itself while a shift is open — it asks
/// the cashier first, and this command is what "exit anyway" calls once the
/// answer is yes. `AppHandle::exit` raises `RunEvent::Exit`, which kills the
/// sidecar Node process.
#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    app.exit(0);
}

/// Window geometry that survives a restart.
#[derive(serde::Serialize, serde::Deserialize)]
struct WindowState {
    width: f64,
    height: f64,
    maximized: bool,
}

fn read_window_state(data_dir: &PathBuf) -> Option<WindowState> {
    let text = std::fs::read_to_string(data_dir.join("window.json")).ok()?;
    let state: WindowState = serde_json::from_str(&text).ok()?;
    if state.width < 900.0 || state.height < 600.0 {
        return None;
    }
    Some(state)
}

/// Remember the window size (and maximized flag) before it closes.
///
/// While maximized the reported inner size is the screen, not the size the
/// user picked, so the previously saved size is kept instead.
fn save_window_state(window: &tauri::Window) {
    let Ok(dir) = window.app_handle().path().app_data_dir() else {
        return;
    };
    let dir = plain_path(dir);
    let maximized = window.is_maximized().unwrap_or(false);
    let (width, height) = if maximized {
        match read_window_state(&dir) {
            Some(previous) => (previous.width, previous.height),
            None => return,
        }
    } else {
        let Ok(scale) = window.scale_factor() else {
            return;
        };
        let Ok(size) = window.inner_size() else {
            return;
        };
        if scale <= 0.0 {
            return;
        }
        (size.width as f64 / scale, size.height as f64 / scale)
    };

    let state = WindowState {
        width,
        height,
        maximized,
    };
    if let Ok(text) = serde_json::to_string(&state) {
        let _ = std::fs::create_dir_all(&dir);
        let _ = std::fs::write(dir.join("window.json"), text);
    }
}

/// Reveal a file or folder in the OS file manager.
///
/// On Windows this spawns `explorer.exe /select,<path>` so the target is
/// highlighted; macOS uses Finder's `open -R`; elsewhere `xdg-open` opens
/// the parent folder. Returns `true` when the file manager process spawned
/// and `false` for a missing path or a spawn failure.
#[tauri::command]
fn reveal_path(path: String) -> bool {
    let trimmed = path.trim();
    if trimmed.is_empty() || !std::path::Path::new(trimmed).exists() {
        return false;
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = Command::new("explorer.exe");
        cmd.raw_arg(format!("/select,\"{trimmed}\""));
        return cmd.spawn().is_ok();
    }
    #[cfg(target_os = "macos")]
    {
        return Command::new("open")
            .arg("-R")
            .arg(trimmed)
            .spawn()
            .is_ok();
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let target = std::path::Path::new(trimmed);
        let dir = if target.is_dir() {
            target.to_path_buf()
        } else {
            target
                .parent()
                .map(|p| p.to_path_buf())
                .unwrap_or_else(|| PathBuf::from("."))
        };
        return Command::new("xdg-open").arg(dir).spawn().is_ok();
    }
}

/// Open an http/https link in the user's default browser.
///
/// Only `http://` and `https://` URLs are accepted, so the webview cannot
/// use this to launch arbitrary schemes or local executables. Returns `true`
/// once the opener process has spawned.
#[tauri::command]
fn open_external(url: String) -> Result<bool, String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Err("Only http:// and https:// links can be opened".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        // `start` treats the first quoted argument as the window title, so an
        // empty title ("") is passed before the URL. CREATE_NO_WINDOW avoids a
        // console flash on the shop PC.
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", "start", "", trimmed]);
        cmd.creation_flags(0x0800_0000);
        cmd.spawn().map(|_| true).map_err(|err| err.to_string())
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(trimmed)
            .spawn()
            .map(|_| true)
            .map_err(|err| err.to_string())
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map(|_| true)
            .map_err(|err| err.to_string())
    }
}

/// Open the Arabic PDF guide bundled with the application in the OS PDF viewer.
///
/// The command takes no path from the webview: it always resolves the fixed
/// guide under the staged `dist/docs` resources, so IPC cannot be used to open
/// an arbitrary local file or executable.
#[tauri::command]
fn open_user_guide(app: tauri::AppHandle) -> Result<bool, String> {
    let (_, _, root) = resolve_layout(&app)
        .ok_or_else(|| "Application resources could not be located".to_string())?;
    let guide = plain_path(root.join("dist").join("docs").join("USER-GUIDE-ar.pdf"));
    if !guide.is_file() {
        return Err("The bundled user guide is missing".to_string());
    }
    let target = guide.to_string_lossy().to_string();

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", "start", "", &target]);
        cmd.creation_flags(0x0800_0000);
        return cmd.spawn().map(|_| true).map_err(|err| err.to_string());
    }
    #[cfg(target_os = "macos")]
    {
        return Command::new("open")
            .arg(&guide)
            .spawn()
            .map(|_| true)
            .map_err(|err| err.to_string());
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(&guide)
            .spawn()
            .map(|_| true)
            .map_err(|err| err.to_string())
    }
}

/// Open (or bring to front) the second-screen customer display window.
///
/// The window loads the same local server at `#/display`. If it already
/// exists it is shown and focused instead of rebuilt.
#[tauri::command]
fn open_display_window(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("customer-display") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        return Ok(());
    }

    let url = "http://127.0.0.1:8787/#/display"
        .parse::<tauri::Url>()
        .map_err(|err| err.to_string())?;
    WebviewWindowBuilder::new(&app, "customer-display", WebviewUrl::External(url))
        .title("Barhomnz — شاشة العميل")
        .inner_size(900.0, 640.0)
        .min_inner_size(640.0, 480.0)
        .build()
        .map_err(|err| err.to_string())?;
    Ok(())
}

/// Save bytes to a path chosen by the user in a native dialog.
///
/// The webview cannot perform `anchor.download` blob downloads, so the UI
/// routes every export (receipt PDF, report PDF, CSV) through this
/// command. Returns `Some(path)` when written, `None` when the user
/// cancels — never an error for a cancel.
#[tauri::command]
fn save_file(name: String, bytes: Vec<u8>) -> Result<Option<String>, String> {
    let Some(path) = rfd::FileDialog::new().set_file_name(&name).save_file() else {
        return Ok(None);
    };
    std::fs::write(&path, &bytes).map_err(|err| err.to_string())?;
    Ok(Some(path.to_string_lossy().to_string()))
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            save_file,
            app_ping,
            quit_app,
            reveal_path,
            open_external,
            open_user_guide,
            open_display_window
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                save_window_state(window);
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let data_dir = handle
                .path()
                .app_data_dir()
                .map(plain_path)
                .unwrap_or_else(|_| PathBuf::from("."));
            log_line(&data_dir, "--- start ---");

            // Reuse an already-running server (dev workflow).
            let mut child: Option<Child> = None;
            let mut job_handle: Option<usize> = None;
            if port_is_open() {
                log_line(&data_dir, "port already open; reusing running server");
            } else {
                match resolve_layout(&handle) {
                    Some((node, script, root)) => {
                        log_line(
                            &data_dir,
                            &format!(
                                "layout node={} script={} root={}",
                                node.display(),
                                script.display(),
                                root.display()
                            ),
                        );

                        // Capture the child's own output next to startup.log
                        // so a Node failure is readable without a console.
                        let out = std::fs::OpenOptions::new()
                            .create(true)
                            .append(true)
                            .open(data_dir.join("server.log"))
                            .ok();
                        let err = out
                            .as_ref()
                            .and_then(|_| {
                                std::fs::OpenOptions::new()
                                    .create(true)
                                    .append(true)
                                    .open(data_dir.join("server.log"))
                                    .ok()
                            });

                        let mut command = Command::new(&node);
                        command
                            .arg(&script)
                            .env("BARHOMNZ_ROOT", &root)
                            .env("BARHOMNZ_DATA", &data_dir)
                            .env("BARHOMNZ_PORT", PORT.to_string())
                            // The server exits itself if this shell dies, so a
                            // crashed window never leaves an orphan node.exe.
                            .env("BARHOMNZ_PARENT_PID", std::process::id().to_string())
                            .stdin(Stdio::null());
                        // Windows: node.exe is a console program. Without
                        // CREATE_NO_WINDOW, spawning it from this GUI shell pops
                        // up a black console window that stays open all session.
                        #[cfg(windows)]
                        {
                            use std::os::windows::process::CommandExt;
                            command.creation_flags(0x0800_0000);
                        }
                        if let Some(file) = out {
                            command.stdout(Stdio::from(file));
                        }
                        if let Some(file) = err {
                            command.stderr(Stdio::from(file));
                        }

                        match command.spawn() {
                            Ok(proc) => {
                                log_line(&data_dir, &format!("spawned server pid={}", proc.id()));
                                #[cfg(windows)]
                                let job = assign_kill_on_close_job(&proc, &data_dir);
                                child = Some(proc);
                                #[cfg(windows)]
                                {
                                    job_handle = job;
                                }
                            }
                            Err(err) => {
                                log_line(&data_dir, &format!("SPAWN FAILED: {err}"));
                            }
                        }
                    }
                    None => {
                        log_line(&data_dir, "SPAWN SKIPPED: server bundle not found");
                    }
                }
            }

            app.manage(ServerProcess::new(child, job_handle));

            if !wait_until_ready() {
                log_line(&data_dir, "server did not become ready in time");
            } else {
                log_line(&data_dir, "server ready");
            }

            // The window is created here (not in tauri.conf.json) so it only
            // ever points at a server that is already answering.
            let url = format!("http://127.0.0.1:{PORT}");
            let saved = read_window_state(&data_dir);
            let mut builder =
                WebviewWindowBuilder::new(&handle, "main", WebviewUrl::External(url.parse()?))
                    .title("Barhomnz — POS & Storage")
                    .min_inner_size(900.0, 600.0)
                    .center();
            match &saved {
                Some(state) => {
                    log_line(
                        &data_dir,
                        &format!(
                            "restoring window {}x{} maximized={}",
                            state.width, state.height, state.maximized
                        ),
                    );
                    builder = builder
                        .inner_size(state.width.min(3840.0), state.height.min(2160.0))
                        .maximized(state.maximized);
                }
                None => {
                    builder = builder.inner_size(1280.0, 820.0);
                }
            }
            builder.build()?;

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Barhomnz")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<ServerProcess>() {
                    state.kill();
                }
            }
        });
}
