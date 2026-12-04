//! Serve the browser tools over MCP stdio and relay calls to Chrome's native host.
use rmcp::{ErrorData, RoleServer, ServerHandler, ServiceExt, model::*, service::RequestContext};
use serde_json::{Map, Value, json};
#[cfg(unix)]
#[path = "unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "windows.rs"]
mod platform;
use platform::{connect, deadline};
use std::{io, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    time::timeout,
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
    #[cfg(windows)]
    stream.write_all(&[1]).await?; // The pipe server may disconnect after we consume the reply.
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
    #[cfg(windows)]
    if let Some(arg) = std::env::args().nth(1) {
        if arg == "install" {
            platform::install()?;
            return Ok(());
        }
        if arg.starts_with("chrome-extension://") {
            platform::native().await?;
            return Ok(());
        }
        return Err("Expected install EXTENSION_ID or no arguments for MCP stdio".into());
    }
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
