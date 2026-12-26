//! Taking a ticket over into a local checkout, and giving it back: the git
//! steps `nightmill take` prints, done for the person.

use crate::store::{branch_name, same_repository};
use std::time::Duration;
use tokio::process::Command;

/// Runs git in the folder, without ever asking on a terminal nobody sees.
pub async fn git(folder: &str, args: &[&str]) -> Result<String, String> {
    let run = Command::new("git")
        .arg("-C")
        .arg(folder)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .kill_on_drop(true)
        .output();
    let output = tokio::time::timeout(Duration::from_secs(180), run)
        .await
        .map_err(|_| format!("git {} took too long", args.join(" ")))?
        .map_err(|e| format!("cannot run git: {e}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    } else {
        Err(format!(
            "git {}: {}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

/// Checks that the folder is a checkout, and of the project's repository if
/// nightmill says which; gives the name of the remote to fetch from.
pub async fn remote_for(folder: &str, repository: Option<&str>) -> Result<String, String> {
    git(folder, &["rev-parse", "--show-toplevel"])
        .await
        .map_err(|_| format!("{folder} is not a git checkout"))?;
    let remotes = git(folder, &["remote", "-v"]).await?;
    let mut names = remotes.lines().filter_map(|line| {
        let mut parts = line.split_whitespace();
        Some((parts.next()?, parts.next()?))
    });
    match repository {
        None => Ok(names
            .next()
            .map(|(name, _)| name.to_string())
            .unwrap_or_else(|| "origin".into())),
        Some(repository) => names
            .find(|(_, url)| same_repository(url, repository))
            .map(|(name, _)| name.to_string())
            .ok_or_else(|| format!("{folder} is not a checkout of {repository}")),
    }
}

pub async fn must_be_clean(folder: &str) -> Result<(), String> {
    let changes = git(folder, &["status", "--porcelain", "--untracked-files=no"]).await?;
    if changes.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "{folder} has changes that are not committed: commit or stash them first"
        ))
    }
}

/// Fetches the ticket's branch and switches to it, up to date with what the agent pushed.
pub async fn switch_to(folder: &str, remote: &str, branch: &str) -> Result<(), String> {
    let branch = branch_name(branch)?;
    let tracking = format!("{remote}/{branch}");
    let refspec = format!("+refs/heads/{branch}:refs/remotes/{tracking}");
    git(folder, &["fetch", remote, &refspec]).await?;
    let local = format!("refs/heads/{branch}");
    if git(folder, &["rev-parse", "--verify", "--quiet", &local])
        .await
        .is_ok()
    {
        git(folder, &["switch", branch]).await?;
        git(folder, &["merge", "--ff-only", &tracking]).await?;
    } else {
        git(folder, &["switch", "-c", branch, "--track", &tracking]).await?;
    }
    Ok(())
}

/// Before giving back: everything committed, and pushed to the ticket's branch.
pub async fn must_be_pushed(folder: &str, remote: &str, branch: &str) -> Result<(), String> {
    let branch = branch_name(branch)?;
    must_be_clean(folder).await?;
    let current = git(folder, &["rev-parse", "--abbrev-ref", "HEAD"]).await?;
    if current != branch {
        // Work from elsewhere: nightmill takes what is on the branch.
        return Ok(());
    }
    let tracking = format!("{remote}/{branch}");
    let refspec = format!("+refs/heads/{branch}:refs/remotes/{tracking}");
    git(folder, &["fetch", remote, &refspec]).await?;
    let ahead = git(
        folder,
        &["rev-list", "--count", &format!("{tracking}..HEAD")],
    )
    .await?;
    match ahead.parse::<u64>() {
        Ok(0) => Ok(()),
        Ok(1) => Err("1 commit is not pushed yet: push it first".into()),
        Ok(n) => Err(format!("{n} commits are not pushed yet: push them first")),
        Err(_) => Ok(()),
    }
}

/// The app that opens a checkout, by the setting's name.
pub fn editor_app(editor: &str) -> &str {
    match editor {
        "vscode" => "Visual Studio Code",
        "cursor" => "Cursor",
        "zed" => "Zed",
        "xcode" => "Xcode",
        "intellij" => "IntelliJ IDEA",
        "terminal" => "Terminal",
        "finder" => "Finder",
        other => other,
    }
}

pub async fn open_in_editor(folder: &str, editor: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let output = Command::new("open")
        .arg("-a")
        .arg(editor_app(editor))
        .arg(folder)
        .output()
        .await;
    #[cfg(not(target_os = "macos"))]
    let output = {
        let _ = editor;
        Command::new("xdg-open").arg(folder).output().await
    };
    let output = output.map_err(|e| format!("cannot open the checkout: {e}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "cannot open {folder} with {}: {}",
            editor_app(editor),
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    async fn sh(folder: &Path, args: &[&str]) {
        git(folder.to_str().unwrap(), args).await.unwrap();
    }

    #[tokio::test]
    async fn takes_over_and_checks_before_giving_back() {
        let root = std::env::temp_dir().join(format!("nightmill-app-git-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (origin, work) = (root.join("origin.git"), root.join("work"));
        std::fs::create_dir_all(&work).unwrap();
        sh(
            &root,
            &["init", "--bare", "-b", "main", origin.to_str().unwrap()],
        )
        .await;
        sh(
            &root,
            &["clone", origin.to_str().unwrap(), work.to_str().unwrap()],
        )
        .await;
        for args in [
            &["config", "user.email", "jo@example.com"][..],
            &["config", "user.name", "Jo"],
            &["commit", "--allow-empty", "-m", "start"],
            &["push", "origin", "main"],
            &["switch", "-c", "nightmill/shop-1"],
            &["commit", "--allow-empty", "-m", "the agent's work"],
            &["push", "origin", "nightmill/shop-1"],
            &["switch", "main"],
            &["branch", "-D", "nightmill/shop-1"],
        ] {
            sh(&work, args).await;
        }
        let folder = work.to_str().unwrap();
        let url = format!("file://{}", origin.display());
        assert_eq!(remote_for(folder, None).await.unwrap(), "origin");
        assert!(remote_for(folder, Some("https://github.com/acme/other"))
            .await
            .is_err());
        assert!(remote_for(root.to_str().unwrap(), Some(&url))
            .await
            .is_err());

        switch_to(folder, "origin", "nightmill/shop-1")
            .await
            .unwrap();
        assert_eq!(
            git(folder, &["rev-parse", "--abbrev-ref", "HEAD"])
                .await
                .unwrap(),
            "nightmill/shop-1"
        );
        assert!(switch_to(folder, "origin", "--upload-pack=x")
            .await
            .is_err());

        sh(&work, &["commit", "--allow-empty", "-m", "mine"]).await;
        let error = must_be_pushed(folder, "origin", "nightmill/shop-1")
            .await
            .unwrap_err();
        assert_eq!(error, "1 commit is not pushed yet: push it first");
        sh(&work, &["push", "origin", "nightmill/shop-1"]).await;
        must_be_pushed(folder, "origin", "nightmill/shop-1")
            .await
            .unwrap();

        // Taken over again later: the local branch catches up.
        sh(&work, &["switch", "main"]).await;
        switch_to(folder, "origin", "nightmill/shop-1")
            .await
            .unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn editors_by_name() {
        assert_eq!(editor_app("vscode"), "Visual Studio Code");
        assert_eq!(editor_app("Sublime Text"), "Sublime Text");
    }
}
