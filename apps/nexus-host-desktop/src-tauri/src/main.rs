// Nexus for macOS (Tauri v2): a thin native shell around the standalone DSH-hosted Nexus.
//
// - First launch / upgrade: the release root bundled in the app (Resources/nexus-root) is installed into
//   /Users/Shared/Nexus-<user>/root (owner-only; outside home, see below) by its own installer (scripts/Install-NexusDesktop.sh); data/ is preserved across upgrades.
// - The ONE authoritative host of that installation is started through the public CLI (`nexus host start`), and the window shows the
//   host's own Nexus UI (dashboard, Nova chat, Model Registry, provider settings). The UI page gets no Tauri IPC.
// - Quitting stops the host safely (`nexus host stop`: drain, then stop).
// - "Enable Nexus Nova…" shows the owner what production enables (a native confirmation, Cancel by default) and only then writes the
//   production record; the host is restarted to apply it. Production Nova is ON by default (owner decision 2026-12-03): the installer enables it
//   unless the owner turned it off with "Disable Nexus Nova…", which is remembered across upgrades.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::thread;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder};

const PORT: &str = "3480";

struct State {
    root: PathBuf,
    bundled: PathBuf,
    started: Mutex<bool>,
}

fn home() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| "/tmp".into()))
}

fn node(root: &Path) -> PathBuf {
    root.join("runtime/node/bin/node")
}

/// Run the installation's own CLI with --json and return its last JSON document.
fn cli(root: &Path, args: &[&str]) -> Result<serde_json::Value, String> {
    let out = Command::new(node(root))
        .arg(root.join("scripts/nexus-cli.cjs"))
        .args(args)
        .arg("--json")
        .current_dir(root)
        .env("AIH_INSTALL_ROOT", root)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("cannot run the Nexus CLI: {e}"))?;
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    let last = text.lines().filter(|l| l.trim_start().starts_with('{')).last().unwrap_or("").to_string();
    serde_json::from_str(&last).map_err(|_| format!("unexpected CLI output: {}{}", text.trim(), String::from_utf8_lossy(&out.stderr).trim()))
}

fn script(root: &Path, name: &str, args: &[&str]) -> Result<String, String> {
    let out = Command::new(node(root))
        .arg(root.join("scripts").join(name))
        .arg(root)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    if out.status.success() { Ok(text) } else { Err(format!("{}{}", text.trim(), String::from_utf8_lossy(&out.stderr).trim())) }
}

fn install(state: &State) -> Result<(), String> {
    if !state.bundled.join("REVISION").exists() {
        // a development run against an existing installation
        return if state.root.join("REVISION").exists() { Ok(()) } else { Err(format!("no Nexus release is bundled at {}", state.bundled.display())) };
    }
    let out = Command::new("/bin/sh")
        .arg(state.bundled.join("scripts/Install-NexusDesktop.sh"))
        .arg(&state.bundled)
        .arg(&state.root)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() { Ok(()) } else { Err(format!("installation failed: {}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr))) }
}

fn start_host(state: &State) -> Result<String, String> {
    let v = cli(&state.root, &["host", "start", "--port", PORT, "--timeout", "180s"])?;
    if v["ok"] == true {
        *state.started.lock().unwrap() = true;
        v["data"]["url"].as_str().map(String::from).ok_or_else(|| "the host started but reported no URL".into())
    } else {
        Err(v["error"]["message"].as_str().unwrap_or("the Nexus host did not start").to_string())
    }
}

fn stop_host(state: &State) {
    if std::mem::replace(&mut *state.started.lock().unwrap(), false) {
        let _ = cli(&state.root, &["host", "stop", "--timeout", "30s"]);
    }
}

fn show_status(app: &AppHandle, text: &str) {
    if let Some(w) = app.get_webview_window("main") {
        let js = format!("(document.getElementById('s')||document.body).textContent = {}", serde_json::Value::String(text.to_string()));
        let _ = w.eval(&js);
    }
}

/// The host UI opens in its OWN top-level window loading the login URL directly: the host's login cookie is SameSite=Strict, and a navigation
/// started from the local loading page (another origin) would not carry it across the login redirect. The loading window is then closed.
fn open_ui(app: &AppHandle, url: &str) {
    let Ok(u) = Url::parse(url) else { show_status(app, "the host reported an invalid URL"); return };
    let app2 = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(old) = app2.get_webview_window("ui") { let _ = old.destroy(); }
        match WebviewWindowBuilder::new(&app2, "ui", WebviewUrl::External(u)).title("Nexus").inner_size(1360.0, 900.0).min_inner_size(900.0, 600.0).build() {
            Ok(_) => { if let Some(w) = app2.get_webview_window("main") { let _ = w.hide(); } }
            Err(e) => show_status(&app2, &format!("cannot open the Nexus window: {e}")),
        }
    });
}

/// Native confirmation (Cancel is the default button). true only when the owner pressed the confirm button.
fn confirm(title: &str, message: &str, button: &str) -> bool {
    let esc = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
    let script = format!(
        "display dialog \"{}\" with title \"{}\" buttons {{\"Cancel\", \"{}\"}} default button \"Cancel\" cancel button \"Cancel\" with icon caution",
        esc(message), esc(title), esc(button)
    );
    Command::new("/usr/bin/osascript").arg("-e").arg(script).stdin(Stdio::null()).output().map(|o| o.status.success()).unwrap_or(false)
}

fn alert(title: &str, message: &str) {
    let esc = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
    let _ = Command::new("/usr/bin/osascript")
        .arg("-e")
        .arg(format!("display dialog \"{}\" with title \"{}\" buttons {{\"OK\"}} default button \"OK\"", esc(message), esc(title)))
        .output();
}

fn restart(app: &AppHandle) {
    let app = app.clone();
    thread::spawn(move || {
        let state = app.state::<State>();
        if let Some(w) = app.get_webview_window("main") { let _ = w.show(); }
        show_status(&app, "Restarting the Nexus host…");
        stop_host(&state);
        match start_host(&state) {
            Ok(url) => open_ui(&app, &url),
            Err(e) => alert("Nexus", &format!("The Nexus host did not start: {e}")),
        }
    });
}

fn enable_nova(app: &AppHandle) {
    let app = app.clone();
    thread::spawn(move || {
        let state = app.state::<State>();
        let described = script(&state.root, "Enable-NovaProduction.cjs", &["--describe"]);
        let facts: serde_json::Value = match described.as_ref().ok().and_then(|t| serde_json::from_str(t.trim()).ok()) {
            Some(v) => v,
            None => {
                alert("Nexus Nova", &format!("Nexus Nova cannot be enabled yet: {}", described.err().unwrap_or_default()));
                return;
            }
        };
        if facts["ok"] != true {
            let problems = facts["problems"].as_array().map(|p| p.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join("\n")).unwrap_or_default();
            alert("Nexus Nova", &format!("The production configuration is not ready ({}).\n{}", facts["message"].as_str().unwrap_or("invalid"), problems));
            return;
        }
        let d = &facts["data"];
        let message = format!(
            "Enable Nexus Nova on this Mac?\n\nStrategies: {}\nChecks: {}\nTask budget: {} requests, {} tokens (approved {})\nQA: Sentry desktop app\n\nReal inference will run on your configured providers.",
            d["strategies"].as_array().map(|a| a.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join(", ")).unwrap_or_default(),
            d["checks"].as_array().map(|a| a.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join(", ")).unwrap_or_default(),
            d["taskBudget"]["requests"], d["taskBudget"]["tokens"], d["budgetApprovedAt"].as_str().unwrap_or("?")
        );
        if !confirm("Enable Nexus Nova", &message, "Enable") {
            return;
        }
        match script(&state.root, "Enable-NovaProduction.cjs", &["--confirmed-by-owner"]) {
            Ok(_) => restart(&app),
            Err(e) => alert("Nexus Nova", &format!("Enabling failed: {e}")),
        }
    });
}

fn disable_nova(app: &AppHandle) {
    let state = app.state::<State>();
    if !confirm("Disable Nexus Nova", "Disable Nexus Nova on this Mac? Running work is stopped safely and recovered at the next start.", "Disable") {
        return;
    }
    match script(&state.root, "Enable-NovaProduction.cjs", &["--disable"]) {
        Ok(_) => restart(app),
        Err(e) => alert("Nexus Nova", &format!("Disabling failed: {e}")),
    }
}

fn main() {
    let app = tauri::Builder::default()
        // closing the Nexus window quits the app (and the Exit handler stops the host safely)
        .on_window_event(|window, event| {
            if window.label() == "ui" {
                if let tauri::WindowEvent::CloseRequested { .. } = event { window.app_handle().exit(0); }
            }
        })
        .setup(|app| {
            let resources = app.path().resource_dir().unwrap_or_else(|_| PathBuf::from("."));
            let bundled = std::env::var("NEXUS_BUNDLED_ROOT").map(PathBuf::from).unwrap_or_else(|_| resources.join("nexus-root"));
            // the installation lives OUTSIDE the home directory, in an owner-only per-user folder: the confined worker/check shell refuses read roots
            // inside home (the runtime is one), and Sentry refuses project paths under /private, /Library or other system prefixes
            let root = std::env::var("NEXUS_INSTALL_ROOT").map(PathBuf::from).unwrap_or_else(|_| {
                let user = std::env::var("USER").unwrap_or_else(|_| "user".into()).chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').collect::<String>();
                PathBuf::from(format!("/Users/Shared/Nexus-{user}/root"))
            });
            app.manage(State { root, bundled, started: Mutex::new(false) });

            let handle = app.handle();
            let nexus = Submenu::with_items(
                handle,
                "Nexus",
                true,
                &[
                    &MenuItem::with_id(handle, "enable-nova", "Enable Nexus Nova…", true, None::<&str>)?,
                    &MenuItem::with_id(handle, "disable-nova", "Disable Nexus Nova…", true, None::<&str>)?,
                    &PredefinedMenuItem::separator(handle)?,
                    &MenuItem::with_id(handle, "restart-host", "Restart Nexus Host", true, None::<&str>)?,
                ],
            )?;
            let menu = Menu::default(handle)?;
            menu.append(&nexus)?;
            app.set_menu(menu)?;
            app.on_menu_event(|app, event| match event.id().as_ref() {
                "enable-nova" => enable_nova(app),
                "disable-nova" => disable_nova(app),
                "restart-host" => restart(app),
                _ => {}
            });

            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Nexus")
                .inner_size(1360.0, 900.0)
                .min_inner_size(900.0, 600.0)
                .build()?;

            let handle = app.handle().clone();
            thread::spawn(move || {
                let state = handle.state::<State>();
                if let Err(e) = install(&state) {
                    show_status(&handle, &e);
                    return;
                }
                show_status(&handle, "Starting the Nexus host…");
                match start_host(&state) {
                    Ok(url) => open_ui(&handle, &url),
                    Err(e) => show_status(&handle, &format!("The Nexus host did not start: {e}")),
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the Nexus app");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            stop_host(&handle.state::<State>());
        }
    });
}
