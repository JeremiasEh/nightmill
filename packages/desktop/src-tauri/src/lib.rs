//! The nightmill app for macOS: a menu bar icon with a panel that shows what
//! waits for you, desktop notifications when something new does, and the
//! instance's web interface in a window for everything else.
//!
//! It talks to nightmill through the public API with a personal token, which
//! it keeps in the Keychain. The panel's page asks this side to make requests;
//! the instance's web interface, a remote page, may call nothing here.

mod api;
mod git;
mod store;

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use store::{normalize_url, Instance, Saved, Settings};
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::{DownloadEvent, NewWindowResponse};
use tauri::{
    AppHandle, Emitter, Manager, State, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_positioner::{Position, WindowExt};
use tauri_plugin_updater::UpdaterExt;

const PANEL: &str = "panel";
const WEB: &str = "web";
const TRAY: &str = "main";
const RELEASES: &str = "https://api.github.com/repos/JeremiasEh/nightmill/releases/latest";

/// A sign-in that waits for the person to confirm its code in the browser.
struct Pending {
    url: String,
    secret: String,
    until: SystemTime,
    interval: u64,
}

struct App {
    file: PathBuf,
    version: String,
    http: reqwest::Client,
    saved: Mutex<Saved>,
    sign_ins: Mutex<HashMap<String, Pending>>,
    snapshot: Mutex<Snapshot>,
    /// What was already told, so that each thing is told once.
    told: Mutex<Told>,
    /// The panel stays open while it shows a dialog, such as the folder picker.
    hold: AtomicBool,
    /// Whether the menu bar icon was clicked, so that its place is known.
    tray_seen: AtomicBool,
    /// Whether the panel has the focus now.
    focused: AtomicBool,
    /// The signed update `check_update` found, for `install_update`.
    pending: Mutex<Option<tauri_plugin_updater::Update>>,
    wake: tokio::sync::Notify,
}

#[derive(Default)]
struct Told {
    instance: Option<String>,
    tickets: HashSet<String>,
    stops: HashSet<String>,
}

/// What the panel shows: the latest answer of the current instance.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    instance: Option<String>,
    /// Tickets at a gate or with a question that you may decide or answer.
    waiting: Vec<Value>,
    /// Tickets a developer took over.
    taken: Vec<Value>,
    running: Vec<Value>,
    stops: Vec<Value>,
    error: Option<String>,
    /// Seconds since 1970, when it was asked.
    at: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppState {
    version: String,
    current: Option<String>,
    instances: Vec<Instance>,
    settings: Settings,
    snapshot: Snapshot,
}

impl App {
    fn save(&self, saved: &Saved) -> Result<(), String> {
        saved.save(&self.file)
    }

    /// The current instance and its token.
    fn current(&self) -> Result<(Instance, String), String> {
        let instance = {
            let saved = self.saved.lock().unwrap();
            saved
                .current
                .as_deref()
                .and_then(|url| saved.instance(url))
                .cloned()
        };
        let instance = instance.ok_or("sign in to a nightmill first")?;
        let token = api::token(&instance.url)?;
        Ok((instance, token))
    }

    async fn call(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> Result<api::Answer, String> {
        let (instance, token) = self.current()?;
        api::request(&self.http, &instance.url, Some(&token), method, path, body).await
    }

    /// Like `call`, but an answer other than 2xx is an error.
    async fn expect(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Value, String> {
        let answer = self.call(method, path, body).await?;
        if answer.ok() {
            Ok(answer.body)
        } else {
            Err(answer.error())
        }
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or_default()
}

// ---- Commands for the panel ----

#[tauri::command]
fn state(app: State<'_, App>) -> AppState {
    let saved = app.saved.lock().unwrap().clone();
    AppState {
        version: app.version.clone(),
        current: saved.current,
        instances: saved.instances,
        settings: saved.settings,
        snapshot: app.snapshot.lock().unwrap().clone(),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SignIn {
    id: String,
    url: String,
    code: String,
    confirm: String,
    expires_in: u64,
    /// Shown in the app's window, not the browser.
    in_app: bool,
}

/// Starts signing in, as the command line does: nightmill gives a code, the
/// person confirms it logged in, in the app's window, so that the window
/// stays logged in for "Open nightmill"; in the browser if the web interface
/// opens there.
#[tauri::command]
async fn sign_in_start(
    handle: AppHandle,
    app: State<'_, App>,
    url: String,
) -> Result<SignIn, String> {
    let url = normalize_url(&url)?;
    let name = computer_name().await;
    let answer = api::request(
        &app.http,
        &url,
        None,
        "POST",
        "/cli/logins",
        Some(&json!({ "name": name })),
    )
    .await?;
    if !answer.ok() {
        return Err(answer.error());
    }
    let body = answer.body;
    let id = text(&body, "id").to_string();
    let confirm = text(&body, "url").to_string();
    let expires_in = body.get("expiresIn").and_then(Value::as_u64).unwrap_or(600);
    let interval = body
        .get("interval")
        .and_then(Value::as_u64)
        .unwrap_or(2)
        .clamp(1, 30);
    // Its page may be at another address than the one typed, behind a proxy;
    // it opens in the browser, where the person logs in themselves.
    let web = confirm.starts_with("https://") || confirm.starts_with("http://");
    if id.is_empty() || !web {
        return Err(format!("{url} does not look like nightmill"));
    }
    app.sign_ins.lock().unwrap().insert(
        id.clone(),
        Pending {
            url: url.clone(),
            secret: text(&body, "secret").to_string(),
            until: SystemTime::now() + Duration::from_secs(expires_in),
            interval,
        },
    );
    let in_app = show_sign_in(&handle, &app, &confirm)?;
    Ok(SignIn {
        id,
        url,
        code: text(&body, "code").to_string(),
        confirm,
        expires_in,
        in_app,
    })
}

/// Shows the page where the sign-in is confirmed: true if in the app's window.
fn show_sign_in(handle: &AppHandle, app: &App, confirm: &str) -> Result<bool, String> {
    let url: Url = confirm
        .parse()
        .map_err(|_| format!("not an address: {confirm}"))?;
    if !matches!(url.scheme(), "https" | "http") {
        return Err(format!("not a web address: {confirm}"));
    }
    let in_browser = app.saved.lock().unwrap().settings.web_in_browser;
    if in_browser {
        tauri_plugin_opener::open_url(url.as_str(), None::<&str>).map_err(|e| e.to_string())?;
        return Ok(false);
    }
    show_web(handle, url)?;
    Ok(true)
}

/// Shows the confirm page of a waiting sign-in again, where it was shown.
#[tauri::command]
fn sign_in_show(handle: AppHandle, app: State<'_, App>, confirm: String) -> Result<bool, String> {
    show_sign_in(&handle, &app, &confirm)
}

/// Waits until the code is confirmed, then keeps the token in the Keychain.
#[tauri::command]
async fn sign_in_finish(app: State<'_, App>, id: String) -> Result<Instance, String> {
    loop {
        let (url, secret, interval, until) = {
            let pending = app.sign_ins.lock().unwrap();
            let Some(p) = pending.get(&id) else {
                return Err("the sign-in was stopped".into());
            };
            (p.url.clone(), p.secret.clone(), p.interval, p.until)
        };
        if SystemTime::now() > until {
            app.sign_ins.lock().unwrap().remove(&id);
            return Err("nobody confirmed the code in time: try again".into());
        }
        tokio::time::sleep(Duration::from_secs(interval)).await;
        let path = format!("/cli/logins/{id}/token");
        let answer = match api::request(
            &app.http,
            &url,
            None,
            "POST",
            &path,
            Some(&json!({ "secret": secret })),
        )
        .await
        {
            Ok(answer) => answer,
            // A network hiccup: ask again.
            Err(_) => continue,
        };
        match answer.status {
            200 => {
                app.sign_ins.lock().unwrap().remove(&id);
                let token = text(&answer.body, "token");
                if token.is_empty() {
                    return Err("nightmill gave no token".into());
                }
                api::save_token(&url, token)?;
                let instance = Instance {
                    url,
                    email: text(&answer.body, "email").to_string(),
                };
                {
                    let mut saved = app.saved.lock().unwrap();
                    saved.add(instance.clone());
                    app.save(&saved)?;
                }
                app.wake.notify_one();
                return Ok(instance);
            }
            403 | 404 => {
                app.sign_ins.lock().unwrap().remove(&id);
                return Err(if answer.status == 403 {
                    "the sign-in was refused in the browser".into()
                } else {
                    "the sign-in ended before it was confirmed: try again".into()
                });
            }
            _ => {}
        }
    }
}

#[tauri::command]
fn sign_in_cancel(app: State<'_, App>, id: String) {
    app.sign_ins.lock().unwrap().remove(&id);
}

/// Signs out: nightmill forgets the token, and so does the Keychain.
#[tauri::command]
async fn sign_out(app: State<'_, App>, url: String) -> Result<(), String> {
    if let Ok(token) = api::token(&url) {
        let _ = api::request(
            &app.http,
            &url,
            Some(&token),
            "DELETE",
            "/session/token",
            None,
        )
        .await;
    }
    api::forget_token(&url);
    {
        let mut saved = app.saved.lock().unwrap();
        saved.remove(&url);
        app.save(&saved)?;
    }
    *app.snapshot.lock().unwrap() = Snapshot::default();
    app.wake.notify_one();
    Ok(())
}

#[tauri::command]
fn use_instance(app: State<'_, App>, url: String) -> Result<(), String> {
    {
        let mut saved = app.saved.lock().unwrap();
        if saved.instance(&url).is_none() {
            return Err(format!("not signed in to {url}"));
        }
        saved.current = Some(url);
        app.save(&saved)?;
    }
    *app.snapshot.lock().unwrap() = Snapshot::default();
    app.wake.notify_one();
    Ok(())
}

#[tauri::command]
fn save_settings(app: State<'_, App>, settings: Settings) -> Result<Settings, String> {
    let mut saved = app.saved.lock().unwrap();
    // Checkouts are changed one at a time, after they are checked.
    let checkouts = saved.settings.checkouts.clone();
    saved.settings = Settings {
        checkouts,
        ..settings
    }
    .bounded();
    app.save(&saved)?;
    app.wake.notify_one();
    Ok(saved.settings.clone())
}

/// A request to the current instance, as the person with their token.
#[tauri::command]
async fn request(
    app: State<'_, App>,
    method: String,
    path: String,
    body: Option<Value>,
) -> Result<api::Answer, String> {
    let answer = app.call(&method, &path, body.as_ref()).await?;
    if method != "GET" && answer.ok() {
        app.wake.notify_one();
    }
    Ok(answer)
}

#[tauri::command]
fn refresh(app: State<'_, App>) {
    app.wake.notify_one();
}

#[tauri::command]
fn hold_panel(app: State<'_, App>, hold: bool) {
    app.hold.store(hold, Ordering::SeqCst);
}

/// Opens a page of the web interface: in a window of the app, or the browser.
#[tauri::command]
fn open_web(handle: AppHandle, app: State<'_, App>, path: String) -> Result<(), String> {
    let (base, in_browser) = {
        let saved = app.saved.lock().unwrap();
        (
            saved
                .current
                .clone()
                .ok_or("sign in to a nightmill first")?,
            saved.settings.web_in_browser,
        )
    };
    let path = store::api_path(&path)?;
    let url: Url = format!("{base}{path}")
        .parse()
        .map_err(|_| format!("not a page: {path}"))?;
    if in_browser {
        return tauri_plugin_opener::open_url(url.as_str(), None::<&str>)
            .map_err(|e| e.to_string());
    }
    show_web(&handle, url)
}

/// The app's window of the web interface, at `url`: made the first time.
fn show_web(handle: &AppHandle, url: Url) -> Result<(), String> {
    if let Some(panel) = handle.get_webview_window(PANEL) {
        let _ = panel.hide();
    }
    if let Some(window) = handle.get_webview_window(WEB) {
        window.navigate(url).map_err(|e| e.to_string())?;
        let _ = window.show();
        let _ = window.unminimize();
        return window.set_focus().map_err(|e| e.to_string());
    }
    let downloads = handle.path().download_dir().ok();
    // The window may follow the instance's redirects, such as to the company's
    // sign-in: whatever it shows, it can call nothing of the app (no capability
    // names it). Links that open a new window, such as to pull requests, go to
    // the browser.
    WebviewWindowBuilder::new(handle, WEB, WebviewUrl::External(url))
        .title("nightmill")
        .inner_size(1280.0, 840.0)
        .min_inner_size(720.0, 480.0)
        // Tells the web interface it is in the app, so that it does not offer
        // to download the app, and the app's version for the account menu.
        // Values only: the page can call nothing of the app.
        .initialization_script(format!(
            "window.nightmillApp = true; window.nightmillAppVersion = {:?};",
            handle.package_info().version.to_string()
        ))
        .on_navigation(|next| matches!(next.scheme(), "https" | "http" | "about" | "blob"))
        .on_new_window(|next, _| {
            if matches!(next.scheme(), "https" | "http") {
                let _ = tauri_plugin_opener::open_url(next.as_str(), None::<&str>);
            }
            NewWindowResponse::Deny
        })
        // Downloads, such as the costs as CSV, go to the Downloads folder.
        .on_download(move |_, event| {
            if let DownloadEvent::Requested { destination, .. } = event {
                if let (Some(folder), Some(name)) = (&downloads, destination.file_name()) {
                    *destination = folder.join(name);
                }
            }
            true
        })
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Opens an address of nightmill's, such as a pull request, in the browser.
#[tauri::command]
fn open_link(url: String) -> Result<(), String> {
    let parsed: Url = url.parse().map_err(|_| format!("not an address: {url}"))?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err(format!("not a web address: {url}"));
    }
    tauri_plugin_opener::open_url(parsed.as_str(), None::<&str>).map_err(|e| e.to_string())
}

async fn repository_of(app: &App, project: &str) -> Result<Option<String>, String> {
    let projects = app.expect("GET", "/projects", None).await?;
    Ok(projects
        .get("projects")
        .and_then(Value::as_array)
        .and_then(|list| list.iter().find(|p| text(p, "slug") == project))
        .and_then(|p| p.get("repositoryUrl"))
        .and_then(Value::as_str)
        .map(String::from))
}

/// Remembers where the project is checked out, after checking that it is.
#[tauri::command]
async fn set_checkout(
    app: State<'_, App>,
    project: String,
    folder: Option<String>,
) -> Result<Settings, String> {
    let url = app.current()?.0.url;
    if let Some(folder) = &folder {
        let repository = repository_of(&app, &project).await?;
        git::remote_for(folder, repository.as_deref()).await?;
    }
    let mut saved = app.saved.lock().unwrap();
    let key = store::checkout_key(&url, &project);
    match folder {
        Some(folder) => saved.settings.checkouts.insert(key, folder),
        None => saved.settings.checkouts.remove(&key),
    };
    app.save(&saved)?;
    Ok(saved.settings.clone())
}

fn checkout_of(app: &App, url: &str, project: &str) -> Result<String, String> {
    app.saved
        .lock()
        .unwrap()
        .checkout(url, project)
        .cloned()
        .ok_or_else(|| format!("choose the checkout of {project} first"))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TakenOver {
    branch: String,
    folder: String,
    ticket: Value,
}

/// Takes the ticket over: nightmill waits, and the checkout switches to its
/// branch and opens in the editor.
#[tauri::command]
async fn take_over(
    app: State<'_, App>,
    ticket: String,
    project: String,
) -> Result<TakenOver, String> {
    let url = app.current()?.0.url;
    let folder = checkout_of(&app, &url, &project)?;
    let repository = repository_of(&app, &project).await?;
    let remote = git::remote_for(&folder, repository.as_deref()).await?;
    git::must_be_clean(&folder).await?;
    let id = ticket_id(&ticket)?;
    let taken = app
        .expect("POST", &format!("/tickets/{id}/take"), None)
        .await?;
    app.wake.notify_one();
    let branch = taken
        .pointer("/change/branch")
        .and_then(Value::as_str)
        .ok_or("nightmill took it over, but it has no branch yet: open it in the web interface")?
        .to_string();
    git::switch_to(&folder, &remote, &branch).await?;
    let editor = app.saved.lock().unwrap().settings.editor.clone();
    git::open_in_editor(&folder, &editor).await?;
    Ok(TakenOver {
        branch,
        folder,
        ticket: taken,
    })
}

/// Gives the ticket back once everything is pushed; the stage goes on from there.
#[tauri::command]
async fn give_back(
    app: State<'_, App>,
    ticket: String,
    project: String,
    message: String,
) -> Result<Value, String> {
    let url = app.current()?.0.url;
    let id = ticket_id(&ticket)?;
    if let Ok(folder) = checkout_of(&app, &url, &project) {
        let detail = app.expect("GET", &format!("/tickets/{id}"), None).await?;
        if let Some(branch) = detail.pointer("/change/branch").and_then(Value::as_str) {
            let repository = repository_of(&app, &project).await?;
            let remote = git::remote_for(&folder, repository.as_deref()).await?;
            git::must_be_pushed(&folder, &remote, branch).await?;
        }
    }
    app.expect(
        "POST",
        &format!("/tickets/{id}/give-back"),
        Some(&json!({ "message": message })),
    )
    .await
}

#[tauri::command]
async fn open_checkout(app: State<'_, App>, project: String) -> Result<(), String> {
    let url = app.current()?.0.url;
    let folder = checkout_of(&app, &url, &project)?;
    let editor = app.saved.lock().unwrap().settings.editor.clone();
    git::open_in_editor(&folder, &editor).await
}

fn ticket_id(id: &str) -> Result<&str, String> {
    if !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        Ok(id)
    } else {
        Err(format!("not a ticket: {id}"))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Update {
    version: String,
    /// The release, for its notes, or to download it by hand.
    url: String,
    /// Whether the app can install it itself: signed with the updater's key.
    installable: bool,
}

fn release_page(version: &str) -> String {
    format!("https://github.com/JeremiasEh/nightmill/releases/tag/v{version}")
}

/// The updater's public key, from `plugins.updater.pubkey` in tauri.conf.json;
/// where empty (as in a fork without a key of its own) the app only links to releases.
fn updater_key(handle: &AppHandle) -> String {
    handle
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|updater| updater.get("pubkey"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string()
}

/// A newer version signed with the updater's key, from the latest release's `latest.json`.
async fn signed_update(handle: &AppHandle) -> Result<Option<tauri_plugin_updater::Update>, String> {
    if updater_key(handle).is_empty() {
        return Ok(None);
    }
    let updater = handle.updater().map_err(|e| e.to_string())?;
    updater.check().await.map_err(|e| e.to_string())
}

/// Whether a newer app is out: one the app can install itself if it is signed
/// for it, otherwise a link to the project's latest release on GitHub.
#[tauri::command]
async fn check_update(handle: AppHandle, app: State<'_, App>) -> Result<Option<Update>, String> {
    // Built from source: nothing to compare with.
    if app.version == "0.0.0" {
        return Ok(None);
    }
    match signed_update(&handle).await {
        Ok(Some(update)) => {
            let found = Update {
                version: update.version.clone(),
                url: release_page(&update.version),
                installable: true,
            };
            *app.pending.lock().unwrap() = Some(update);
            return Ok(Some(found));
        }
        // Asked, and there is nothing newer.
        Ok(None) if !updater_key(&handle).is_empty() => return Ok(None),
        Ok(None) => {}
        // Such as a release without `latest.json`: the link still says it is there.
        Err(error) => eprintln!("nightmill: cannot check for a signed update: {error}"),
    }
    let answer = app
        .http
        .get(RELEASES)
        .header("accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|_| "cannot reach GitHub".to_string())?;
    if !answer.status().is_success() {
        return Ok(None);
    }
    let release: Value = answer.json().await.map_err(|e| e.to_string())?;
    let tag = text(&release, "tag_name");
    let link = text(&release, "html_url");
    if store::newer(tag, &app.version) && link.starts_with("https://github.com/") {
        Ok(Some(Update {
            version: tag.trim_start_matches('v').to_string(),
            url: link.to_string(),
            installable: false,
        }))
    } else {
        Ok(None)
    }
}

/// Downloads the update found by `check_update`, checks its signature against
/// the updater's key, puts it in place of this app and starts it.
#[tauri::command]
async fn install_update(handle: AppHandle, app: State<'_, App>) -> Result<(), String> {
    let update = app
        .pending
        .lock()
        .unwrap()
        .take()
        .ok_or("look for an update first")?;
    if let Err(error) = update.download_and_install(|_, _| {}, || {}).await {
        return Err(format!("cannot install the update: {error}"));
    }
    handle.restart()
}

#[tauri::command]
fn quit(handle: AppHandle) {
    handle.exit(0);
}

/// `Jo's MacBook`, so that the token says which computer it is for.
async fn computer_name() -> String {
    #[cfg(target_os = "macos")]
    if let Ok(output) = tokio::process::Command::new("scutil")
        .args(["--get", "ComputerName"])
        .output()
        .await
    {
        let name = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if output.status.success() && !name.is_empty() {
            return format!("nightmill app on {name}")
                .chars()
                .take(100)
                .collect();
        }
    }
    "nightmill app".into()
}

// ---- Asking nightmill in the background ----

fn tickets_of(answer: Result<api::Answer, String>, url: &str) -> Result<Vec<Value>, String> {
    let answer = answer?;
    if answer.status == 401 {
        return Err(format!(
            "the token for {url} no longer works: sign in again"
        ));
    }
    if !answer.ok() {
        return Err(answer.error());
    }
    Ok(answer
        .body
        .get("tickets")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default())
}

fn mine(ticket: &Value) -> bool {
    let may = |what: &str| {
        ticket
            .pointer(&format!("/may/{what}"))
            .and_then(Value::as_bool)
            == Some(true)
    };
    may("decide") || may("answer")
}

fn ticket_key(ticket: &Value) -> String {
    format!(
        "{}:{}:{}:{}",
        text(ticket, "id"),
        text(ticket, "stage"),
        ticket
            .get("attempt")
            .and_then(Value::as_u64)
            .unwrap_or_default(),
        text(ticket, "phase")
    )
}

fn notice(ticket: &Value) -> (String, String) {
    let title = format!("{} {}", text(ticket, "project"), text(ticket, "externalId"));
    let stage = text(ticket, "stage");
    let what = match text(ticket, "phase") {
        "gate" => format!("waits for your decision at {stage}"),
        "question" => format!("has a question for you at {stage}"),
        _ => format!("waits for you at {stage}"),
    };
    let risk = ticket.pointer("/risk/level").and_then(Value::as_str);
    let risk = risk
        .map(|level| format!(" ({level} risk)"))
        .unwrap_or_default();
    (title, format!("{what}{risk}: {}", text(ticket, "title")))
}

async fn poll(handle: &AppHandle) {
    let app = handle.state::<App>();
    let (instance, token) = match app.current() {
        Ok(current) => current,
        Err(error) => {
            let signed_in = app.saved.lock().unwrap().current.clone();
            let snapshot = Snapshot {
                instance: signed_in.clone(),
                error: signed_in.map(|_| error),
                at: now(),
                ..Snapshot::default()
            };
            return publish(handle, snapshot, None);
        }
    };
    let url = instance.url.as_str();
    let get = |path: &'static str| api::request(&app.http, url, Some(&token), "GET", path, None);
    let (waiting, running, stops) = tokio::join!(
        get("/tickets?status=waiting&limit=200"),
        get("/tickets?status=running&limit=200"),
        get("/stops")
    );
    let mut snapshot = Snapshot {
        instance: Some(instance.url.clone()),
        at: now(),
        ..Snapshot::default()
    };
    match (tickets_of(waiting, url), tickets_of(running, url)) {
        (Ok(waiting), Ok(running)) => {
            snapshot.taken = waiting
                .iter()
                .filter(|t| text(t, "phase") == "taken")
                .cloned()
                .collect();
            snapshot.waiting = waiting.into_iter().filter(mine).collect();
            snapshot.running = running;
        }
        (Err(error), _) | (_, Err(error)) => snapshot.error = Some(error),
    }
    if let Ok(answer) = stops {
        if answer.ok() {
            snapshot.stops = answer
                .body
                .get("stops")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
        }
    }
    let notify = app.saved.lock().unwrap().settings.notifications;
    publish(handle, snapshot, Some(notify));
}

/// Shows the snapshot: in the menu bar, the panel, and as notifications of what is new.
fn publish(handle: &AppHandle, snapshot: Snapshot, notify: Option<bool>) {
    if let Some(error) = &snapshot.error {
        // For Console.app, or the terminal it was started from.
        eprintln!("nightmill: {error}");
    }
    let app = handle.state::<App>();
    let count = snapshot.waiting.len();
    let stopped = !snapshot.stops.is_empty();
    if let Some(tray) = handle.tray_by_id(TRAY) {
        let title = match (count, stopped) {
            (0, false) => String::new(),
            (n, false) => n.to_string(),
            (0, true) => "stopped".into(),
            (n, true) => format!("{n} · stopped"),
        };
        let _ = tray.set_title(Some(title));
        let tooltip = match count {
            0 => "nightmill: nothing waits for you".to_string(),
            1 => "nightmill: 1 ticket waits for you".to_string(),
            n => format!("nightmill: {n} tickets wait for you"),
        };
        let _ = tray.set_tooltip(Some(tooltip));
    }
    if snapshot.error.is_none() {
        if let Some(notify) = notify {
            tell(handle, &app, &snapshot, notify);
        }
    }
    *app.snapshot.lock().unwrap() = snapshot.clone();
    let _ = handle.emit("snapshot", snapshot);
}

fn tell(handle: &AppHandle, app: &App, snapshot: &Snapshot, notify: bool) {
    let mut told = app.told.lock().unwrap();
    let first = told.instance != snapshot.instance;
    let tickets: HashSet<String> = snapshot.waiting.iter().map(ticket_key).collect();
    let stops: HashSet<String> = snapshot
        .stops
        .iter()
        .map(|s| format!("{}:{}:{}", text(s, "scope"), text(s, "name"), text(s, "at")))
        .collect();
    let mut notices: Vec<(String, String)> = Vec::new();
    if first {
        // Just started or switched: one line for what already waits.
        match tickets.len() {
            0 => {}
            1 => notices.push(notice(&snapshot.waiting[0])),
            n => notices.push(("nightmill".into(), format!("{n} tickets wait for you"))),
        }
    } else {
        let new: Vec<&Value> = snapshot
            .waiting
            .iter()
            .filter(|t| !told.tickets.contains(&ticket_key(t)))
            .collect();
        if new.len() > 3 {
            notices.push((
                "nightmill".into(),
                format!("{} more tickets wait for you", new.len()),
            ));
        } else {
            notices.extend(new.into_iter().map(notice));
        }
        for stop in snapshot.stops.iter() {
            let key = format!(
                "{}:{}:{}",
                text(stop, "scope"),
                text(stop, "name"),
                text(stop, "at")
            );
            if !told.stops.contains(&key) {
                let place = match text(stop, "scope") {
                    "instance" => "everything".to_string(),
                    scope => format!("{scope} {}", text(stop, "name")),
                };
                notices.push((
                    "Emergency stop".into(),
                    format!("{place} stopped: {}", text(stop, "reason")),
                ));
            }
        }
    }
    told.instance = snapshot.instance.clone();
    told.tickets = tickets;
    told.stops = stops;
    drop(told);
    if notify {
        for (title, body) in notices {
            let _ = handle
                .notification()
                .builder()
                .title(title)
                .body(body)
                .show();
        }
    }
}

async fn keep_asking(handle: AppHandle) {
    loop {
        poll(&handle).await;
        let app = handle.state::<App>();
        let seconds = app.saved.lock().unwrap().settings.poll_seconds;
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(seconds)) => {}
            _ = app.wake.notified() => {}
        }
    }
}

// ---- Windows and the menu bar ----

fn show_panel(handle: &AppHandle) {
    if let Some(panel) = handle.get_webview_window(PANEL) {
        // Under the menu bar icon once it said where it is; before, top right.
        let seen = handle.state::<App>().tray_seen.load(Ordering::SeqCst);
        let _ = panel.move_window(if seen {
            Position::TrayBottomCenter
        } else {
            Position::TopRight
        });
        handle.state::<App>().focused.store(false, Ordering::SeqCst);
        // An app without a Dock icon is brought forward first, or its panel gets no focus.
        #[cfg(target_os = "macos")]
        let _ = handle.show();
        let _ = panel.show();
        let _ = panel.set_focus();
    }
}

fn toggle_panel(handle: &AppHandle) {
    if let Some(panel) = handle.get_webview_window(PANEL) {
        if panel.is_visible().unwrap_or(false) {
            let _ = panel.hide();
        } else {
            show_panel(handle);
        }
    }
}

fn tray(app: &tauri::App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open nightmill", true, None::<&str>)?;
    let inbox = MenuItem::with_id(app, "inbox", "Needs you", true, None::<&str>)?;
    let refresh = MenuItem::with_id(app, "refresh", "Refresh", true, None::<&str>)?;
    let settings = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit nightmill", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &open,
            &inbox,
            &PredefinedMenuItem::separator(app)?,
            &refresh,
            &settings,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    TrayIconBuilder::with_id(TRAY)
        .icon_templated(Image::from_bytes(include_bytes!("../icons/tray.png"))?)
        .tooltip("nightmill")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            tauri_plugin_positioner::on_tray_event(tray.app_handle(), &event);
            if let Some(app) = tray.app_handle().try_state::<App>() {
                app.tray_seen.store(true, Ordering::SeqCst);
            }
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_panel(tray.app_handle());
            }
        })
        .on_menu_event(|handle, event| {
            let app = handle.state::<App>();
            match event.id.as_ref() {
                "open" => {
                    let _ = open_web(handle.clone(), app, "/".into());
                }
                "inbox" => {
                    let _ = open_web(handle.clone(), app, "/inbox".into());
                }
                "refresh" => app.wake.notify_one(),
                "settings" => {
                    show_panel(handle);
                    let _ = handle.emit("show", "settings");
                }
                "quit" => handle.exit(0),
                _ => {}
            }
        })
        .build(app)?;
    Ok(())
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|handle, _, _| {
            show_panel(handle)
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_positioner::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            let file = app.path().app_config_dir()?.join("app.json");
            let version = app.package_info().version.to_string();
            app.manage(App {
                saved: Mutex::new(Saved::load(&file)),
                file,
                http: api::client(&version),
                version,
                sign_ins: Mutex::new(HashMap::new()),
                snapshot: Mutex::new(Snapshot::default()),
                told: Mutex::new(Told::default()),
                hold: AtomicBool::new(false),
                tray_seen: AtomicBool::new(false),
                focused: AtomicBool::new(false),
                pending: Mutex::new(None),
                wake: tokio::sync::Notify::new(),
            });
            tray(app)?;
            if let Some(panel) = app.get_webview_window(PANEL) {
                let hide = panel.clone();
                let handle = app.handle().clone();
                panel.on_window_event(move |event| match event {
                    WindowEvent::Focused(true) => {
                        handle.state::<App>().focused.store(true, Ordering::SeqCst);
                    }
                    // Clicking elsewhere hides it, as a menu; but only once it had
                    // the focus, so that it does not vanish if it never got it.
                    WindowEvent::Focused(false) => {
                        let app = handle.state::<App>();
                        if app.focused.swap(false, Ordering::SeqCst)
                            && !app.hold.load(Ordering::SeqCst)
                        {
                            let _ = hide.hide();
                        }
                    }
                    WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        let _ = hide.hide();
                    }
                    _ => {}
                });
            }
            tauri::async_runtime::spawn(keep_asking(app.handle().clone()));
            // Nobody signed in yet: the panel says how.
            if app
                .state::<App>()
                .saved
                .lock()
                .unwrap()
                .instances
                .is_empty()
            {
                show_panel(app.handle());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            state,
            sign_in_start,
            sign_in_finish,
            sign_in_cancel,
            sign_in_show,
            sign_out,
            use_instance,
            save_settings,
            request,
            refresh,
            hold_panel,
            open_web,
            open_link,
            set_checkout,
            take_over,
            give_back,
            open_checkout,
            check_update,
            install_update,
            quit
        ])
        .build(tauri::generate_context!())
        .expect("the nightmill app");
    app.run(|handle, event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = event {
            show_panel(handle);
        }
        let _ = (handle, event);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notices_say_what_waits_and_how_risky() {
        let ticket = json!({
            "id": "t1", "project": "shop", "externalId": "SHOP-12", "title": "Add a cart",
            "stage": "implementation", "attempt": 1, "phase": "gate",
            "risk": { "level": "low" }, "may": { "decide": true, "answer": false }
        });
        assert!(mine(&ticket));
        assert!(!mine(
            &json!({ "may": { "decide": false, "answer": false } })
        ));
        assert!(!mine(&json!({})));
        assert_eq!(
            notice(&ticket),
            (
                "shop SHOP-12".into(),
                "waits for your decision at implementation (low risk): Add a cart".into()
            )
        );
        assert_eq!(ticket_key(&ticket), "t1:implementation:1:gate");
    }

    #[test]
    fn ticket_ids_are_checked() {
        assert!(ticket_id("0b6f6a3e-2c7e-4f5e-9a7e-1d2c3b4a5f60").is_ok());
        assert!(ticket_id("../session").is_err());
        assert!(ticket_id("").is_err());
    }
}
