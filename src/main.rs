//! Serve the browser tools over MCP stdio and relay calls to Chrome's native host.
use rmcp::{ErrorData, RoleServer, ServerHandler, ServiceExt, model::*, service::RequestContext};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{env, io, path::PathBuf, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixStream,
    time::{sleep, timeout},
};

struct Browser(Vec<Tool>);

fn validate(tool: &Tool, args: &mut Map<String, Value>) -> Result<(), ErrorData> {
    let schema = &tool.input_schema;
    let fields = &schema["properties"];
    for key in schema["required"].as_array().unwrap() {
        if !args.contains_key(key.as_str().unwrap()) {
            return Err(ErrorData::invalid_params(format!("Missing {key}"), None));
        }
    }
    for (key, value) in args.iter() {
        let valid = match fields[key]["type"].as_str() {
            Some("integer") => value.is_i64() || value.is_u64(),
            Some("boolean") => value.is_boolean(),
            Some("string") => value.is_string(),
            _ => false,
        };
        if !valid {
            return Err(ErrorData::invalid_params(
                format!("Invalid argument: {key}"),
                None,
            ));
        }
    }
    if let Some(default) = fields["name"].get("default") {
        args.entry("name").or_insert_with(|| default.clone());
    }
    Ok(())
}

fn deadline() -> io::Result<f64> {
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

async fn connect(action: &str) -> io::Result<UnixStream> {
    let home = PathBuf::from(env::var_os("HOME").ok_or_else(|| io::Error::other("Missing HOME"))?);
    let support = home.join("Library/Application Support");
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

async fn exchange(action: &str, mut args: Map<String, Value>) -> io::Result<CallToolResult> {
    let mut stream = connect(action).await?;
    let id = uuid::Uuid::new_v4().to_string();
    args.insert("id".into(), json!(id));
    args.insert("action".into(), json!(action));
    args.insert("deadline".into(), json!(deadline()?));
    let data = serde_json::to_vec(&args)?;
    if data.len() > 1_000_000 {
        return Err(io::Error::other("Native request too large"));
    }
    stream.write_all(&(data.len() as u32).to_ne_bytes()).await?;
    stream.write_all(&data).await?;
    let mut header = [0; 4];
    stream.read_exact(&mut header).await?;
    let size = u32::from_ne_bytes(header) as usize;
    if size > 1_000_000 {
        return Err(io::Error::other("Native reply too large"));
    }
    let mut data = vec![0; size];
    stream.read_exact(&mut data).await?;
    let reply: Value = serde_json::from_slice(&data)?;
    if reply["id"] != id {
        return Err(io::Error::other("Unexpected native reply ID"));
    }
    if let Some(error) = reply["error"].as_str() {
        return Ok(CallToolResult::error(vec![Content::text(error.to_owned())]));
    }
    let result = reply
        .get("result")
        .ok_or_else(|| io::Error::other("Missing native result"))?;
    Ok(CallToolResult::success(vec![Content::text(
        result.to_string(),
    )]))
}

impl ServerHandler for Browser {
    fn get_info(&self) -> ServerInfo {
        ServerInfo {
            capabilities: ServerCapabilities::builder().enable_tools().build(),
            server_info: Implementation {
                name: "ago-browser".into(),
                version: env!("CARGO_PKG_VERSION").into(),
                ..Default::default()
            },
            ..Default::default()
        }
    }
    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParam>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        Ok(ListToolsResult::with_all_items(self.0.clone()))
    }
    async fn call_tool(
        &self,
        req: CallToolRequestParam,
        _: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let tool = self
            .0
            .iter()
            .find(|tool| tool.name == req.name)
            .ok_or_else(|| ErrorData::invalid_params("Unknown browser tool", None))?;
        let mut args = req.arguments.unwrap_or_default();
        validate(tool, &mut args)?;
        let action = tool.name.strip_prefix("browser_").unwrap();
        let result = timeout(Duration::from_secs(40), exchange(action, args)).await;
        Ok(match result {
            Ok(Ok(reply)) => reply,
            Ok(Err(error)) => CallToolResult::error(vec![Content::text(format!(
                "Chrome bridge unavailable: {error}"
            ))]),
            Err(_) => CallToolResult::error(vec![Content::text("Chrome bridge timed out")]),
        })
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let server = Browser(serde_json::from_str(include_str!("../tools.json"))?);
    server
        .serve(rmcp::transport::stdio())
        .await?
        .waiting()
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn validate_create(args: Value) -> Result<Map<String, Value>, ErrorData> {
        let tools: Vec<Tool> = serde_json::from_str(include_str!("../tools.json")).unwrap();
        let create = tools.iter().find(|t| t.name == "browser_create").unwrap();
        let mut args = args.as_object().unwrap().clone();
        validate(create, &mut args)?;
        Ok(args)
    }

    #[test]
    fn names_default_only_when_omitted() {
        assert_eq!(validate_create(json!({})).unwrap()["name"], "ago lite");
        assert_eq!(
            validate_create(json!({"name":"调研"})).unwrap()["name"],
            "调研"
        );
    }

    #[test]
    fn rejects_reserved_and_mistyped_arguments() {
        assert!(validate_create(json!({"action":"take"})).is_err());
        assert!(validate_create(json!({"active":"false"})).is_err());
    }
}
