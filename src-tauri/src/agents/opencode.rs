//! Installs Quiera's own global OpenCode plugin and normalizes its limited event payload.

use std::io::Write;
use std::path::{Path, PathBuf};

use serde_json::Value;
use tauri::{AppHandle, Manager};

use super::{Message, bounded, cut, dangerous, line};

const PLUGIN: &str = include_str!("opencode.js");
const MARKER: &str = "// Quiera-managed OpenCode plugin\n";

fn path(app: &AppHandle) -> Option<PathBuf> {
    let config = std::env::var_os("OPENCODE_CONFIG_DIR")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            let home = app.path().home_dir().ok()?;
            let root = std::env::var_os("XDG_CONFIG_HOME")
                .filter(|path| !path.is_empty())
                .map_or_else(|| home.join(".config"), PathBuf::from);
            Some(root.join("opencode"))
        })?;
    Some(config.join("plugins").join("quiera-island.js"))
}

fn ours(path: &Path) -> Result<bool, String> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && meta.len() <= 64 * 1024 => std::fs::read_to_string(path)
            .map(|text| text.replace("\r\n", "\n").starts_with(MARKER))
            .map_err(|error| error.to_string()),
        Ok(_) => Ok(false),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}

pub(super) fn status(app: &AppHandle) -> &'static str {
    let Some(path) = path(app) else {
        return "missing";
    };
    match ours(&path) {
        Ok(true) => "on",
        Ok(false) if path.exists() => "unreadable",
        Err(_) => "unreadable",
        Ok(false)
            if super::find_agent("opencode", app.path().home_dir().ok().as_deref()).is_some()
                || path
                    .parent()
                    .and_then(Path::parent)
                    .is_some_and(Path::is_dir) =>
        {
            "off"
        }
        Ok(false) => "missing",
    }
}

pub(super) fn connect(app: &AppHandle, exe: &str, on: bool) -> Result<(), String> {
    let path = path(app).ok_or("OpenCode config directory is unavailable")?;
    let installed = ours(&path)?;
    if !on {
        if installed {
            std::fs::remove_file(&path).map_err(|error| error.to_string())?;
        }
        return Ok(());
    }
    let folder = path
        .parent()
        .ok_or("OpenCode plugin directory is unavailable")?;
    std::fs::create_dir_all(folder).map_err(|error| error.to_string())?;
    let executable = serde_json::to_string(exe).map_err(|error| error.to_string())?;
    let plugin = PLUGIN.replace("__QUIERA_EXE__", &executable);
    if installed {
        return std::fs::write(path, plugin).map_err(|error| error.to_string());
    }
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|error| error.to_string())?;
    if let Err(error) = file.write_all(plugin.as_bytes()) {
        drop(file);
        let _ = std::fs::remove_file(path);
        return Err(error.to_string());
    }
    Ok(())
}

pub(super) fn extract(event: &Value) -> Option<Message> {
    let field = |name: &str| event.get(name).and_then(Value::as_str);
    let kind = field("event")?;
    if !matches!(
        kind,
        "SessionStart"
            | "SessionEnd"
            | "UserPromptSubmit"
            | "PreToolUse"
            | "PostToolUse"
            | "PostToolUseFailure"
            | "Stop"
            | "StopFailure"
            | "PermissionRequest"
            | "PermissionResolved"
    ) {
        return None;
    }
    let action = field("tool");
    let tool = action
        .map(|name| match name {
            "bash" | "shell" => "Bash",
            "edit" | "patch" | "apply_patch" => "Edit",
            "read" => "Read",
            "write" => "Write",
            "glob" => "Glob",
            "grep" => "Grep",
            other => other,
        })
        .map(|name| cut(name, 80));
    let detail = field("detail").map(|text| cut(text, 32 * 1024));
    let diff = field("diff").and_then(|patch| {
        bounded(
            patch
                .lines()
                .take(101)
                .map(|text| {
                    let mark = text
                        .as_bytes()
                        .first()
                        .copied()
                        .filter(|byte| b"+-".contains(byte));
                    match mark {
                        Some(b'+') => line("+", &text[1..]),
                        Some(b'-') => line("-", &text[1..]),
                        _ => line(" ", text),
                    }
                })
                .collect(),
        )
    });
    let danger = kind == "PermissionRequest"
        && tool.as_deref() == Some("Bash")
        && (!event
            .get("exactCommand")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || detail.as_deref().is_none_or(dangerous));
    Some(Message {
        source: "opencode".into(),
        event: kind.into(),
        session: format!("opencode:{}", cut(field("session")?, 160)),
        cwd: cut(field("cwd").unwrap_or_default(), 4096),
        tool,
        detail,
        diff,
        danger,
        target: field("target").map(|text| cut(text, 300)),
        ..Message::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn keeps_opencode_permissions_distinct_and_flags_uncertain_commands() {
        let request = |exact| {
            extract(&json!({
            "event": "PermissionRequest", "session": "test", "cwd": "D:/project", "tool": "shell",
            "detail": "cargo test --locked", "exactCommand": exact,
        })).unwrap()
        };
        assert_eq!(request(true).session, "opencode:test");
        assert_eq!(request(true).detail.as_deref(), Some("cargo test --locked"));
        assert!(!request(true).danger);
        assert!(request(false).danger);
    }
}
