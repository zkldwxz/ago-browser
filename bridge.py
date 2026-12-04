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
STATE = Path.home() / "Library/Application Support/Ago browser"
MANIFESTS = (
    Path.home() / "Library/Application Support/Google/Chrome/NativeMessagingHosts"
)
LIMIT = 1_000_000
DEFAULT_NAME = "ago lite"
ACTIONS = {
    "list": ("List managed groups and their tabs", []),
    "performance": ("Read navigation and paint timings", ["name", "tabId"]),
    "resources": ("List recent resource timing summaries", ["name", "tabId"]),
    "element": (
        "Inspect element layout and computed styles",
        ["name", "tabId", "selector"],
    ),
    "create": ("Create a new named group, optionally at url", ["name"]),
    "reuse": ("Focus an existing named group", ["name"]),
    "take": ("Move the user-shared tab into a named group", ["name"]),
    "open": ("Open a web address inside an existing named group", ["name", "url"]),
    "focus": ("Focus a tab in a named group", ["name", "tabId"]),
    "release": (
        "Stop managing a group and leave its tabs open for the human",
        ["name"],
    ),
    "read": ("Read visible page text in a granted tab", ["name", "tabId"]),
    "click": (
        "Click a visible button or link by CSS selector",
        ["name", "tabId", "selector"],
    ),
    "fill": (
        "Fill an ordinary text field by CSS selector",
        ["name", "tabId", "selector", "text"],
    ),
}
OPTIONAL = {"create": ["url", "active"], "take": ["tabId"], "open": ["active"]}
FIELD_TYPES = {"tabId": ("integer", int), "active": ("boolean", bool)}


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
        tools = []
        for action, (description, required) in ACTIONS.items():
            keys = required + OPTIONAL.get(action, [])
            props = {
                key: {"type": FIELD_TYPES.get(key, ("string", str))[0]} for key in keys
            }
            if "active" in props:
                props["active"].update(
                    description="Pass false to open in the background while a person works in the foreground."
                )
            if "name" in props:
                props["name"].update(
                    default=DEFAULT_NAME,
                    description="Optional group and click cursor name. Choose a distinct name to work in your own group.",
                )
            tools.append(
                {
                    "name": "browser_" + action,
                    "description": description,
                    "inputSchema": {
                        "type": "object",
                        "properties": props,
                        "required": [key for key in required if key != "name"],
                        "additionalProperties": False,
                    },
                }
            )
        return {"tools": tools}
    if method == "tools/call":
        params = message["params"]
        tool = params["name"]
        action = tool.removeprefix("browser_") if isinstance(tool, str) else ""
        if action not in ACTIONS or tool != "browser_" + action:
            raise ValueError("Unknown browser tool")
        arguments = params.get("arguments", {})
        required = ACTIONS[action][1]
        allowed = required + OPTIONAL.get(action, [])
        if isinstance(arguments, dict) and "name" in allowed:
            arguments = {"name": DEFAULT_NAME, **arguments}
        if not isinstance(arguments, dict) or not set(
            required
        ) <= arguments.keys() <= set(allowed):
            raise ValueError("Arguments do not match the browser tool schema")
        for key, value in arguments.items():
            if type(value) is not FIELD_TYPES.get(key, ("string", str))[1]:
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


def install(extension_id):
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
    MANIFESTS.mkdir(parents=True, exist_ok=True)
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
    with tempfile.NamedTemporaryFile("w", dir=MANIFESTS, delete=False) as handle:
        json.dump(manifest, handle)
    os.replace(handle.name, MANIFESTS / (HOST + ".json"))
    print(f"Registered {HOST} for {extension_id}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("native")
    commands.add_parser("mcp")
    commands.add_parser("install").add_argument("extension_id", nargs="?")
    args = parser.parse_args()
    if args.command == "native":
        native()
    elif args.command == "mcp":
        mcp()
    else:
        install(args.extension_id)
