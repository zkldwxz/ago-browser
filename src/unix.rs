use sha2::{Digest, Sha256};
use std::{env, io, path::PathBuf, time::Duration};
use tokio::{net::UnixStream, time::sleep};
pub(super) fn deadline() -> io::Result<f64> {
    // Match Python time.monotonic() in the native host, including across system sleep.
    #[cfg(target_os = "macos")]
    let clock = libc::CLOCK_UPTIME_RAW;
    #[cfg(not(target_os = "macos"))]
    let clock = libc::CLOCK_MONOTONIC;
    let mut t = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: t is a writable timespec for the duration of the call.
    if unsafe { libc::clock_gettime(clock, &mut t) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(t.tv_sec as f64 + t.tv_nsec as f64 / 1e9 + 10.0)
}

pub(super) async fn connect(action: &str) -> io::Result<UnixStream> {
    let home = PathBuf::from(env::var_os("HOME").ok_or_else(|| io::Error::other("Missing HOME"))?);
    #[cfg(target_os = "macos")]
    let support = home.join("Library/Application Support");
    #[cfg(not(target_os = "macos"))]
    let support = env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local/state"));
    let hash = format!(
        "{:x}",
        Sha256::digest(support.join("Ago browser").as_os_str().as_encoded_bytes())
    );
    let path = format!("/tmp/ago-browser-{}/chrome.sock", &hash[..16]);
    let mut result = UnixStream::connect(&path).await;
    let offline = |e: &io::Error| {
        matches!(
            e.kind(),
            io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
        )
    };
    if cfg!(target_os = "macos")
        && matches!(action, "create" | "reuse" | "take")
        && result.as_ref().is_err_and(offline)
        && support
            .join("Google/Chrome/NativeMessagingHosts/dev.ago.browser.json")
            .is_file()
    {
        let status = tokio::process::Command::new("/usr/bin/open")
            .args(["-a", "Google Chrome"])
            .stdout(std::process::Stdio::null())
            .status()
            .await?;
        if !status.success() {
            return Err(io::Error::other("Could not launch Chrome"));
        }
        for _ in 0..50 {
            sleep(Duration::from_millis(200)).await;
            result = UnixStream::connect(&path).await;
            if !result.as_ref().is_err_and(offline) {
                break;
            }
        }
    }
    result
}
