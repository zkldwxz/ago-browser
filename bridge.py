#!/usr/bin/env python3
"""Chrome native host and local MCP stdio server for named browser groups."""

import argparse
import base64
import hashlib
import json
import os
import re
import shlex
import socket
import struct
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

HOST = "dev.ago.browser"
MAC = sys.platform == "darwin"
STATE = (
    Path.home() / "Library/Application Support"
    if MAC
    else Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state")
) / "Ago browser"
CONFIG = (
    Path.home() / "Library/Application Support"
    if MAC
    else Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
)
BROWSERS = {
    "chrome": "Google/Chrome" if MAC else "google-chrome",
    "edge": "Microsoft Edge" if MAC else "microsoft-edge",
    "chromium": "Chromium" if MAC else "chromium",
}
MANIFESTS = CONFIG / BROWSERS["chrome"] / "NativeMessagingHosts"
LIMIT = 1_000_000
TOOLS = json.loads(Path(__file__).with_name("tools.json").read_text())
ACTIONS = {tool["name"].removeprefix("browser_"): tool["inputSchema"] for tool in TOOLS}
FIELD_TYPES = {"integer": int, "boolean": bool, "string": str}


def packet(stream):
    head = stream.read(4)
    if len(head) != 4:
        raise EOFError("Browser disconnected")
    (size,) = struct.unpack("=I", head)
    if size > LIMIT:
        raise ValueError("Browser message exceeds size limit")
    body = stream.read(size)
    if len(body) != size:
        raise EOFError("Browser message interrupted")
    return json.loads(body)


def send(stream, message):
    data = json.dumps(message, ensure_ascii=False).encode()
    stream.write(struct.pack("=I", len(data)) + data)
    stream.flush()


def endpoint():
    # A short path also fits macOS sockaddr_un with long home directory names.
    return str(
        Path("/tmp")
        / ("ago-browser-" + hashlib.sha256(str(STATE).encode()).hexdigest()[:16])
    )


def native():
    # Private directory contains the socket. A lock serializes independent Chrome profiles.
    import fcntl
    import select

    directory = Path(endpoint())
    directory.mkdir(mode=0o700, exist_ok=True)
    stat = directory.lstat()
    if directory.is_symlink() or stat.st_uid != os.getuid() or stat.st_mode & 0o077:
        raise PermissionError("Unsafe native socket directory")
    address = directory / "chrome.sock"
    with (
        (directory / "host.lock").open("a") as lock,
        socket.socket(socket.AF_UNIX) as listener,
    ):
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        address.unlink(missing_ok=True)
        listener.bind(str(address))
        listener.listen(32)
        try:
            while True:
                ready, _, _ = select.select([listener, sys.stdin.buffer], [], [])
                if sys.stdin.buffer in ready:
                    try:
                        packet(sys.stdin.buffer)
                    except EOFError:
                        return
                    continue
                client, _ = listener.accept()
                with client, client.makefile("rwb") as stream:
                    client.settimeout(15)
                    try:
                        try:
                            command = packet(stream)
                            if (
                                not isinstance(command, dict)
                                or not isinstance(command.get("id"), str)
                                or command.get("action") not in ACTIONS
                            ):
                                raise ValueError("Invalid native request")
                        except (ValueError, TypeError, TimeoutError) as error:
                            send(stream, {"error": str(error)})
                            continue
                        deadline = command.pop("deadline", 0)
                        if (
                            not isinstance(deadline, (int, float))
                            or time.monotonic() >= deadline
                        ):
                            send(
                                stream,
                                {
                                    "id": command["id"],
                                    "error": "Browser command expired in the queue",
                                },
                            )
                            continue
                        send(sys.stdout.buffer, command)
                        # End this host on timeout to discard any late Chrome reply.
                        if not select.select([sys.stdin.buffer], [], [], 15)[0]:
                            raise TimeoutError("Chrome timed out")
                        reply = packet(sys.stdin.buffer)
                        if reply.get("id") != command["id"]:
                            raise RuntimeError("Unexpected Chrome response")
                        send(stream, reply)
                    except (BrokenPipeError, ConnectionResetError, EOFError):
                        continue
        finally:
            address.unlink(missing_ok=True)


def invoke(action, arguments):
    address = str(Path(endpoint()) / "chrome.sock")
    client = socket.socket(socket.AF_UNIX)
    with client:
        client.settimeout(30)
        try:
            client.connect(address)
        except (FileNotFoundError, ConnectionRefusedError):
            if (
                action not in ("create", "reuse", "take")
                or sys.platform != "darwin"
                or not (MANIFESTS / (HOST + ".json")).is_file()
            ):
                raise
            subprocess.run(
                ["/usr/bin/open", "-a", "Google Chrome"],
                check=True,
                timeout=5,
                stdout=subprocess.DEVNULL,
            )
            for _ in range(50):
                time.sleep(0.2)
                try:
                    client.connect(address)
                    break
                except (FileNotFoundError, ConnectionRefusedError):
                    continue
            else:
                raise ConnectionError(
                    "Open Chrome and enable the Ago browser extension"
                ) from None
        return exchange(client, action, arguments)


def exchange(client, action, arguments):
    request = {
        **arguments,
        "id": uuid.uuid4().hex,
        "action": action,
        "deadline": time.monotonic() + 10,
    }
    with client.makefile("rwb") as stream:
        send(stream, request)
        return packet(stream)


def rpc(message):
    method = message["method"]
    if method == "initialize":
        version = message.get("params", {}).get("protocolVersion")
        supported = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
        return {
            "protocolVersion": version if version in supported else supported[1],
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "ago-browser", "version": "1.0.1"},
        }
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": TOOLS}
    if method == "tools/call":
        params = message["params"]
        tool = params["name"]
        action = tool.removeprefix("browser_") if isinstance(tool, str) else ""
        if action not in ACTIONS or tool != "browser_" + action:
            raise ValueError("Unknown browser tool")
        arguments = params.get("arguments", {})
        schema = ACTIONS[action]
        fields = schema["properties"]
        if (
            not isinstance(arguments, dict)
            or not set(schema["required"]) <= arguments.keys() <= fields.keys()
        ):
            raise ValueError("Arguments do not match the browser tool schema")
        if "name" in fields:
            arguments = {"name": fields["name"]["default"], **arguments}
        for key, value in arguments.items():
            if type(value) is not FIELD_TYPES[fields[key]["type"]]:
                raise ValueError(f"Invalid {key}")
        try:
            reply = invoke(action, arguments)
        except (OSError, EOFError, subprocess.SubprocessError) as error:
            reply = {"error": f"Chrome bridge unavailable: {error}"}
        return {
            "isError": "error" in reply,
            "content": [
                {
                    "type": "text",
                    "text": reply["error"]
                    if "error" in reply
                    else json.dumps(reply["result"], ensure_ascii=False),
                }
            ],
        }
    raise LookupError(method)


def mcp():
    for line in sys.stdin:
        response = {"jsonrpc": "2.0", "id": None}
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            response["error"] = {"code": -32700, "message": "Invalid JSON"}
            print(json.dumps(response), flush=True)
            continue
        if (
            not isinstance(message, dict)
            or message.get("jsonrpc") != "2.0"
            or not isinstance(message.get("method"), str)
        ):
            response["error"] = {
                "code": -32600,
                "message": "Expected a JSON-RPC 2.0 request",
            }
            print(json.dumps(response), flush=True)
            continue
        try:
            if "id" not in message:
                continue
            response["id"] = message["id"]
            response["result"] = rpc(message)
        except (ValueError, TypeError, LookupError, AttributeError) as error:
            response["error"] = {
                "code": -32601 if type(error) is LookupError else -32602,
                "message": str(error),
            }
        print(json.dumps(response), flush=True)


def install(extension_id, browser=None):
    if os.name == "nt":
        raise SystemExit("Use ago-browser-mcp.exe install EXTENSION_ID on Windows")
    if extension_id is None:
        extension = Path(__file__).resolve().parent / "extension"
        manifest = json.loads((extension / "manifest.json").read_text())
        identity = (
            base64.b64decode(manifest["key"])
            if "key" in manifest
            else os.fsencode(extension)
        )
        digest = hashlib.sha256(identity).hexdigest()[:32]
        extension_id = "".join(chr(ord("a") + int(n, 16)) for n in digest)
    if not re.fullmatch("[a-p]{32}", extension_id):
        raise ValueError("Expected the 32-letter Chrome extension ID")
    STATE.mkdir(parents=True, exist_ok=True)
    launcher = STATE / "native-host"
    with tempfile.NamedTemporaryFile("w", dir=STATE, delete=False) as handle:
        handle.write(
            "#!/bin/sh\nexec "
            + shlex.join([sys.executable, str(Path(__file__).resolve()), "native"])
            + "\n"
        )
        os.fchmod(handle.fileno(), 0o700)
    os.replace(handle.name, launcher)
    manifest = {
        "name": HOST,
        "description": "Ago browser native bridge",
        "path": str(launcher),
        "type": "stdio",
        "allowed_origins": [f"chrome-extension://{extension_id}/"],
    }
    for brand in [browser] if browser else BROWSERS:
        manifests = CONFIG / BROWSERS[brand] / "NativeMessagingHosts"
        manifests.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile("w", dir=manifests, delete=False) as handle:
            json.dump(manifest, handle)
        os.replace(handle.name, manifests / (HOST + ".json"))
    print(f"Registered {HOST} for {extension_id}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("native")
    commands.add_parser("mcp")
    installer = commands.add_parser("install")
    installer.add_argument("extension_id", nargs="?")
    installer.add_argument("--browser", choices=BROWSERS)
    args = parser.parse_args()
    if args.command == "native":
        native()
    elif args.command == "mcp":
        mcp()
    else:
        install(args.extension_id, args.browser)
