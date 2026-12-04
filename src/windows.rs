//! Chromium launches this executable as a native host. MCP clients use a local owner-only pipe.
use serde_json::{Value, json};
use std::{
    env, fs, io, mem,
    path::PathBuf,
    ptr,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::windows::named_pipe::{ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions},
    time::{sleep, timeout},
};
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::{
        Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1},
        SECURITY_ATTRIBUTES,
    },
};

const HOST: &str = "dev.ago.browser";
const LIMIT: usize = 1_000_000;

fn directory() -> io::Result<PathBuf> {
    Ok(PathBuf::from(
        env::var_os("LOCALAPPDATA").ok_or_else(|| io::Error::other("Missing LOCALAPPDATA"))?,
    )
    .join("Ago browser"))
}

pub(super) fn install() -> io::Result<()> {
    let id = env::args().nth(2).unwrap_or_default();
    if id.len() != 32 || !id.bytes().all(|c| (b'a'..=b'p').contains(&c)) {
        return Err(io::Error::other(
            "Pass the extension ID shown by your browser",
        ));
    }
    let dir = directory()?;
    fs::create_dir_all(&dir)?;
    let manifest = dir.join(format!("{HOST}-{id}.json"));
    fs::write(
        &manifest,
        serde_json::to_vec_pretty(
            &json!({"name":HOST,"type":"stdio","description":"Ago browser native bridge","path":env::current_exe()?,"allowed_origins":[format!("chrome-extension://{id}/")]}),
        )?,
    )?;
    let brand = env::args().nth(3);
    let vendors = match brand.as_deref() {
        None => vec!["Google\\Chrome", "Microsoft\\Edge", "Chromium"],
        Some("chrome") => vec!["Google\\Chrome"],
        Some("edge") => vec!["Microsoft\\Edge"],
        Some("chromium") => vec!["Chromium"],
        Some(_) => return Err(io::Error::other("Expected chrome, edge or chromium")),
    };
    for vendor in vendors {
        let key = format!(r"HKCU\Software\{vendor}\NativeMessagingHosts\{HOST}");
        let status = std::process::Command::new("reg.exe")
            .args(["add", &key, "/ve", "/t", "REG_SZ", "/d"])
            .arg(&manifest)
            .arg("/f")
            .status()?;
        if !status.success() {
            return Err(io::Error::other(format!(
                "Registration failed for {vendor}"
            )));
        }
    }
    Ok(())
}

pub(super) fn deadline() -> io::Result<f64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?
        .as_secs_f64()
        + 10.0)
}

fn pipe_name(id: uuid::Uuid) -> String {
    format!(r"\\.\pipe\ago-browser-{id}")
}

fn server(name: &str) -> io::Result<NamedPipeServer> {
    let sddl: Vec<u16> = "D:P(A;;GA;;;OW)\0".encode_utf16().collect();
    let mut descriptor = ptr::null_mut();
    // SAFETY: NUL-terminated input, valid output pointer; the OS copies the descriptor on creation.
    unsafe {
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            ptr::null_mut(),
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let mut attrs = SECURITY_ATTRIBUTES {
            nLength: mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor,
            bInheritHandle: 0,
        };
        let result = ServerOptions::new()
            .reject_remote_clients(true)
            .first_pipe_instance(true)
            .max_instances(1)
            .create_with_security_attributes_raw(
                name,
                (&mut attrs as *mut SECURITY_ATTRIBUTES).cast(),
            );
        LocalFree(descriptor);
        result
    }
}

pub(super) async fn connect(_: &str) -> io::Result<NamedPipeClient> {
    let id = fs::read_to_string(directory()?.join("pipe-id"))?
        .parse()
        .map_err(io::Error::other)?;
    let name = pipe_name(id);
    loop {
        match ClientOptions::new().open(&name) {
            Err(e) if e.raw_os_error() == Some(231) => sleep(Duration::from_millis(25)).await,
            result => return result,
        }
    }
}

async fn read_frame(stream: &mut (impl AsyncRead + Unpin)) -> io::Result<Value> {
    let len = stream.read_u32_le().await? as usize;
    if len > LIMIT {
        return Err(io::Error::other("Native frame too large"));
    }
    let mut data = vec![0; len];
    stream.read_exact(&mut data).await?;
    Ok(serde_json::from_slice(&data)?)
}

async fn send_frame(stream: &mut (impl AsyncWrite + Unpin), value: &Value) -> io::Result<()> {
    let data = serde_json::to_vec(value)?;
    stream.write_u32_le(data.len() as u32).await?;
    stream.write_all(&data).await?;
    stream.flush().await
}

pub(super) async fn native() -> io::Result<()> {
    let dir = directory()?;
    fs::create_dir_all(&dir)?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("host.lock"))?;
    lock.try_lock().map_err(io::Error::other)?;
    let id = uuid::Uuid::new_v4();
    let mut pipe = server(&pipe_name(id))?;
    fs::write(dir.join("pipe-id.tmp"), id.to_string())?;
    fs::rename(dir.join("pipe-id.tmp"), dir.join("pipe-id"))?;
    let mut input = tokio::io::stdin();
    let mut output = tokio::io::stdout();
    loop {
        tokio::select! {
            result = pipe.connect() => result?,
            result = input.read_u8() => return match result { Err(e) if e.kind()==io::ErrorKind::UnexpectedEof => Ok(()), _ => Err(io::Error::other("Unexpected browser input")) },
        }
        let Ok(Ok(mut command)) = timeout(Duration::from_secs(10), read_frame(&mut pipe)).await
        else {
            pipe.disconnect()?;
            continue;
        };
        let id = command["id"].clone();
        let expires = command
            .as_object_mut()
            .and_then(|o| o.remove("deadline"))
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0);
        let reply = if expires <= deadline()? - 10.0 || !id.is_string() {
            json!({"id":id,"error":"Invalid or expired native command"})
        } else {
            send_frame(&mut output, &command).await?;
            let reply = timeout(Duration::from_secs(15), read_frame(&mut input)).await??;
            if reply["id"] != id {
                return Err(io::Error::other("Unexpected browser reply"));
            }
            reply
        };
        let _ = timeout(Duration::from_secs(5), async {
            send_frame(&mut pipe, &reply).await?;
            pipe.read_u8().await
        })
        .await;
        pipe.disconnect()?;
    }
}
