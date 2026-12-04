import io
import json
import os
import select
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import bridge


class BridgeTest(unittest.TestCase):
    def test_agent_name_is_optional_in_schema_and_in_actual_calls(self):
        tools = bridge.rpc({"method": "tools/list"})["tools"]
        for tool in tools:
            schema = tool["inputSchema"]
            if "name" in schema["properties"]:
                self.assertNotIn("name", schema["required"])
                self.assertEqual(schema["properties"]["name"]["default"], "ago lite")
        with patch.object(bridge, "invoke", return_value={"result": {}}) as invoke:
            for args, expected in [({}, "ago lite"), ({"name": "核对"}, "核对")]:
                bridge.rpc(
                    {
                        "method": "tools/call",
                        "params": {"name": "browser_create", "arguments": args},
                    }
                )
                invoke.assert_called_with("create", {"name": expected})

    def test_malformed_json_does_not_interrupt_the_next_mcp_call(self):
        incoming = 'invalid\n{"jsonrpc":"2.0","id":9,"method":"ping"}\n'
        output = io.StringIO()
        with patch("sys.stdin", io.StringIO(incoming)), patch("sys.stdout", output):
            bridge.mcp()
        invalid, valid = map(json.loads, output.getvalue().splitlines())
        self.assertEqual(invalid["error"]["code"], -32700)
        self.assertEqual(valid, {"jsonrpc": "2.0", "id": 9, "result": {}})

    def test_disconnected_listing_does_not_launch_chrome(self):
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(bridge, "endpoint", return_value=directory),
            patch("subprocess.run") as launch,
        ):
            result = bridge.rpc(
                {"method": "tools/call", "params": {"name": "browser_list"}}
            )
            self.assertTrue(result["isError"])
            launch.assert_not_called()

    def test_creating_group_starts_registered_chrome_and_retries_connection(self):
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(bridge, "MANIFESTS", Path(directory)),
            patch.object(bridge.sys, "platform", "darwin"),
            patch("socket.socket") as create_socket,
            patch("subprocess.run") as launch,
            patch("time.sleep"),
            patch.object(
                bridge, "exchange", return_value={"result": "ready"}
            ) as exchange,
        ):
            (Path(directory) / (bridge.HOST + ".json")).touch()
            client = create_socket.return_value
            client.connect.side_effect = [ConnectionRefusedError(), None]
            self.assertEqual(
                bridge.invoke("create", {"name": "QA"}), {"result": "ready"}
            )
            launch.assert_called_once()
            exchange.assert_called_once_with(client, "create", {"name": "QA"})

    def test_native_host_drops_expired_command_before_delivering_next(self):
        with (
            tempfile.TemporaryDirectory() as home,
            patch.object(
                bridge,
                "STATE",
                Path(home)
                / ("Library/Application Support" if bridge.MAC else ".local/state")
                / "Ago browser",
            ),
        ):
            directory = Path(bridge.endpoint())
            address = directory / "chrome.sock"
            with subprocess.Popen(
                [sys.executable, bridge.__file__, "native"],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                env={**os.environ, "HOME": home},
            ) as host:
                try:
                    for _ in range(100):
                        if address.exists():
                            break
                        time.sleep(0.02)
                    with socket.socket(socket.AF_UNIX) as client:
                        client.settimeout(3)
                        client.connect(str(address))
                        with client.makefile("rwb") as stream:
                            bridge.send(
                                stream,
                                {"id": "late", "action": "create", "deadline": 0},
                            )
                            self.assertIn("expired", bridge.packet(stream)["error"])
                    with socket.socket(socket.AF_UNIX) as client:
                        client.settimeout(3)
                        client.connect(str(address))
                        with client.makefile("rwb") as stream:
                            bridge.send(
                                stream,
                                {
                                    "id": "next",
                                    "action": "list",
                                    "deadline": time.monotonic() + 10,
                                },
                            )
                            self.assertTrue(select.select([host.stdout], [], [], 3)[0])
                            self.assertEqual(
                                bridge.packet(host.stdout),
                                {"id": "next", "action": "list"},
                            )
                            bridge.send(host.stdin, {"id": "next", "result": []})
                            self.assertEqual(bridge.packet(stream)["result"], [])
                finally:
                    host.stdin.close()
                    host.wait(timeout=3)
                    (directory / "host.lock").unlink(missing_ok=True)
                    directory.rmdir()

    def test_native_frames_preserve_unicode_and_message_boundaries(self):
        stream = io.BytesIO()
        messages = [{"name": "调研"}, {"name": "démo"}]
        for message in messages:
            bridge.send(stream, message)
        stream.seek(0)
        self.assertEqual([bridge.packet(stream), bridge.packet(stream)], messages)
        with self.assertRaises(EOFError):
            bridge.packet(stream)

    def test_invalid_command_cannot_override_routing(self):
        with patch.object(bridge, "invoke") as invoke:
            with self.assertRaises(ValueError):
                bridge.rpc(
                    {
                        "method": "tools/call",
                        "params": {
                            "name": "browser_create",
                            "arguments": {"name": "example", "action": "take"},
                        },
                    }
                )
            invoke.assert_not_called()

    def test_failed_take_is_reported_as_tool_error(self):
        with patch.object(bridge, "invoke", return_value={"error": "No shared tab"}):
            result = bridge.rpc(
                {
                    "method": "tools/call",
                    "params": {"name": "browser_take", "arguments": {"name": "QA"}},
                }
            )
        self.assertTrue(result["isError"])
        self.assertIn("No shared tab", result["content"][0]["text"])

    def test_stdio_notifications_produce_no_reply(self):
        messages = [
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/list"},
        ]
        output = io.StringIO()
        with (
            patch("sys.stdin", io.StringIO("\n".join(map(json.dumps, messages)))),
            patch("sys.stdout", output),
        ):
            bridge.mcp()
        reply = json.loads(output.getvalue())
        self.assertEqual(reply["id"], 3)
        self.assertIn(
            "browser_take", [tool["name"] for tool in reply["result"]["tools"]]
        )
