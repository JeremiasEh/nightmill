//! What the app keeps between starts: the instances it is signed in to and its
//! settings, as JSON in the app's own folder. Tokens are not here: they are in
//! the Keychain.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Instance {
    /// The address, as `normalize_url` gives it, such as `https://nightmill.example.com`.
    pub url: String,
    /// Whose token it holds.
    pub email: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// A desktop notification when something new waits for you.
    pub notifications: bool,
    /// Where taking over opens the checkout: `vscode`, `cursor`, `zed`, `xcode`,
    /// `intellij`, `terminal`, `finder`, or the name of any other app.
    pub editor: String,
    /// Opens the web interface in the browser instead of a window of the app.
    pub web_in_browser: bool,
    /// Asks GitHub once a day whether a newer app is out.
    pub check_updates: bool,
    /// How often the app asks the instance what waits.
    pub poll_seconds: u64,
    /// The local checkout of each project, by `<instance> <project>`.
    pub checkouts: BTreeMap<String, String>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            notifications: true,
            editor: "vscode".into(),
            web_in_browser: false,
            check_updates: true,
            poll_seconds: 30,
            checkouts: BTreeMap::new(),
        }
    }
}

impl Settings {
    /// Keeps values in bounds, whatever the file or the page sent.
    pub fn bounded(mut self) -> Self {
        self.poll_seconds = self.poll_seconds.clamp(10, 3600);
        if self.editor.trim().is_empty() || self.editor.len() > 100 {
            self.editor = "vscode".into();
        }
        self
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct Saved {
    pub current: Option<String>,
    pub instances: Vec<Instance>,
    pub settings: Settings,
}

impl Saved {
    /// What was saved; a missing or broken file is a fresh start.
    pub fn load(path: &Path) -> Saved {
        let mut saved: Saved = fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        saved.settings = saved.settings.bounded();
        saved
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        if let Some(folder) = path.parent() {
            fs::create_dir_all(folder).map_err(|e| e.to_string())?;
        }
        let temporary = path.with_extension("json.new");
        let text = serde_json::to_vec_pretty(self).map_err(|e| e.to_string())?;
        fs::write(&temporary, text).map_err(|e| e.to_string())?;
        fs::rename(&temporary, path).map_err(|e| e.to_string())
    }

    pub fn instance(&self, url: &str) -> Option<&Instance> {
        self.instances.iter().find(|instance| instance.url == url)
    }

    /// Adds or replaces the instance, and makes it the current one.
    pub fn add(&mut self, instance: Instance) {
        self.instances.retain(|known| known.url != instance.url);
        self.current = Some(instance.url.clone());
        self.instances.push(instance);
    }

    pub fn remove(&mut self, url: &str) {
        self.instances.retain(|known| known.url != url);
        let prefix = format!("{url} ");
        self.settings
            .checkouts
            .retain(|key, _| !key.starts_with(&prefix));
        if self.current.as_deref() == Some(url) {
            self.current = self.instances.first().map(|instance| instance.url.clone());
        }
    }

    pub fn checkout(&self, url: &str, project: &str) -> Option<&String> {
        self.settings.checkouts.get(&checkout_key(url, project))
    }
}

pub fn checkout_key(url: &str, project: &str) -> String {
    format!("{url} {project}")
}

fn is_local(host: &str) -> bool {
    host == "localhost" || host == "127.0.0.1" || host == "[::1]" || host.ends_with(".localhost")
}

/// `https://nightmill.example.com/` and `nightmill.example.com` are the same
/// nightmill, as for the command line; plain HTTP only on this computer.
pub fn normalize_url(text: &str) -> Result<String, String> {
    let text = text.trim();
    let lower = text.to_ascii_lowercase();
    let with_scheme = if lower.starts_with("http://") || lower.starts_with("https://") {
        text.to_string()
    } else {
        format!("https://{text}")
    };
    let url = url::Url::parse(&with_scheme).map_err(|_| format!("{text} is not an address"))?;
    let origin = url.origin().ascii_serialization();
    if url.path() != "/" || url.query().is_some() || url.fragment().is_some() {
        return Err(format!(
            "give only the address of nightmill, such as {origin}"
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("give the address without a name or password".into());
    }
    let host = url.host_str().unwrap_or_default();
    if url.scheme() == "http" && !is_local(host) {
        return Err(format!(
            "{origin} is not https: the token would travel readable"
        ));
    }
    Ok(origin)
}

/// An API path for the app's requests: `/tickets?status=waiting`, never
/// another host or a way out of `/api/v1`.
pub fn api_path(path: &str) -> Result<&str, String> {
    let fine = path.starts_with('/')
        && !path.starts_with("//")
        && !path.contains("..")
        && !path.contains('#')
        && !path.contains('\\')
        && path.len() <= 2000
        && path.chars().all(|c| c.is_ascii_graphic());
    if fine {
        Ok(path)
    } else {
        Err(format!("not an API path: {path}"))
    }
}

/// A branch name that is safe to give to git as an argument.
pub fn branch_name(branch: &str) -> Result<&str, String> {
    let fine = !branch.is_empty()
        && branch.len() <= 250
        && !branch.starts_with('-')
        && !branch.contains("..")
        && branch
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '_' | '.'));
    if fine {
        Ok(branch)
    } else {
        Err(format!(
            "nightmill gave a branch name git should not get: {branch}"
        ))
    }
}

/// `git@github.com:acme/shop.git`, `https://github.com/acme/shop` and
/// `ssh://git@github.com/acme/shop.git` are the same repository.
pub fn same_repository(a: &str, b: &str) -> bool {
    fn key(text: &str) -> String {
        let mut text = text.trim().to_ascii_lowercase();
        for prefix in ["https://", "http://", "ssh://", "git://"] {
            if let Some(rest) = text.strip_prefix(prefix) {
                text = rest.to_string();
            }
        }
        if let Some((user, rest)) = text.split_once('@') {
            if !user.contains('/') {
                text = rest.to_string();
            }
        }
        // `host:owner/repo` (scp style), but not `host:22/owner/repo`.
        if let Some((host, rest)) = text.split_once(':') {
            let rest = rest.trim_start_matches(|c: char| c.is_ascii_digit());
            text = format!("{host}/{}", rest.trim_start_matches('/'));
        }
        text.trim_end_matches('/')
            .trim_end_matches(".git")
            .to_string()
    }
    key(a) == key(b)
}

/// Whether `latest` (such as `v0.9.0`) is newer than `current` (`0.8.1`).
/// Pre-releases and builds without a version never count as newer.
pub fn newer(latest: &str, current: &str) -> bool {
    fn parts(text: &str) -> Option<(u64, u64, u64)> {
        let text = text.trim().trim_start_matches('v');
        if text.contains('-') {
            return None;
        }
        let mut numbers = text.split('.').map(|part| part.parse::<u64>().ok());
        Some((numbers.next()??, numbers.next()??, numbers.next()??))
    }
    match (parts(latest), parts(current)) {
        (Some(latest), Some(current)) => current != (0, 0, 0) && latest > current,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_are_normalized_as_for_the_command_line() {
        assert_eq!(
            normalize_url("nightmill.example.com").unwrap(),
            "https://nightmill.example.com"
        );
        assert_eq!(
            normalize_url(" https://n.example.com:8443/ ").unwrap(),
            "https://n.example.com:8443"
        );
        assert_eq!(
            normalize_url("http://localhost:7080").unwrap(),
            "http://localhost:7080"
        );
        assert_eq!(
            normalize_url("http://[::1]:7080").unwrap(),
            "http://[::1]:7080"
        );
        assert!(normalize_url("http://nightmill.example.com")
            .unwrap_err()
            .contains("not https"));
        assert!(normalize_url("https://n.example.com/board")
            .unwrap_err()
            .contains("only the address"));
        assert!(normalize_url("https://me:pw@n.example.com").is_err());
    }

    #[test]
    fn api_paths_stay_under_the_api() {
        assert!(api_path("/tickets?status=waiting&limit=200").is_ok());
        for bad in [
            "tickets",
            "//evil.example.com/x",
            "/../admin",
            "/a b",
            "/x#y",
            "/a\\b",
        ] {
            assert!(api_path(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn branch_names_are_checked_before_git_sees_them() {
        assert!(branch_name("nightmill/shop-12").is_ok());
        for bad in ["", "-x", "--upload-pack=evil", "a..b", "a b", "a;b"] {
            assert!(branch_name(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn repositories_match_across_ways_to_write_them() {
        assert!(same_repository(
            "git@github.com:Acme/shop.git",
            "https://github.com/acme/shop"
        ));
        assert!(same_repository(
            "ssh://git@github.com/acme/shop.git",
            "https://github.com/acme/shop/"
        ));
        assert!(same_repository(
            "ssh://git@git.example.com:22/acme/shop.git",
            "https://git.example.com/acme/shop"
        ));
        assert!(!same_repository(
            "git@github.com:acme/shop.git",
            "https://github.com/acme/shop-api"
        ));
    }

    #[test]
    fn versions_compare() {
        assert!(newer("v0.9.0", "0.8.1"));
        assert!(newer("v1.0.0", "0.10.0"));
        assert!(!newer("v0.8.1", "0.8.1"));
        assert!(!newer("v0.9.0-rc.1", "0.8.1"));
        assert!(!newer("v0.9.0", "0.0.0"));
    }

    #[test]
    fn settings_round_trip_and_stay_in_bounds() {
        let folder =
            std::env::temp_dir().join(format!("nightmill-app-test-{}", std::process::id()));
        let file = folder.join("app.json");
        let mut saved = Saved::default();
        saved.add(Instance {
            url: "https://a.example.com".into(),
            email: "jo@example.com".into(),
        });
        saved.add(Instance {
            url: "https://b.example.com".into(),
            email: "jo@example.com".into(),
        });
        saved
            .settings
            .checkouts
            .insert(checkout_key("https://b.example.com", "shop"), "/x".into());
        saved.settings.poll_seconds = 1;
        saved.save(&file).unwrap();
        let mut loaded = Saved::load(&file);
        assert_eq!(loaded.current.as_deref(), Some("https://b.example.com"));
        assert_eq!(loaded.settings.poll_seconds, 10);
        assert_eq!(
            loaded
                .checkout("https://b.example.com", "shop")
                .map(String::as_str),
            Some("/x")
        );
        loaded.remove("https://b.example.com");
        assert_eq!(loaded.current.as_deref(), Some("https://a.example.com"));
        assert!(loaded.settings.checkouts.is_empty());
        fs::remove_dir_all(folder).unwrap();
    }
}
