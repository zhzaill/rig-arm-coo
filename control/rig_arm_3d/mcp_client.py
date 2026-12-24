"""RIG-Arm LAN MCP 客户端（JSON-RPC 2.0 / Streamable HTTP，纯标准库）。

设备端点默认 http://192.168.1.20/mcp。
只实现本工具用到的部分：initialize / tools/list / tools/call。
"""

from __future__ import annotations

import http.client
import json
import socket
import urllib.parse

DEFAULT_URL = "http://192.168.1.20/mcp"


class McpError(RuntimeError):
    """连接失败、JSON-RPC error 或工具返回 isError。"""


class RigArmClient:
    def __init__(self, url: str = DEFAULT_URL, timeout: float = 1.5):
        u = urllib.parse.urlsplit(url)
        if u.scheme != "http" or not u.hostname:
            raise ValueError("only http://host[:port]/path URLs are supported: %r" % (url,))
        self.host = u.hostname
        self.port = u.port or 80
        self.path = u.path or "/"
        self.timeout = timeout
        self.session_id = None
        self._conn = None
        self._next_id = 0
        self._initialized = False

    # ------------------------------------------------------------------ HTTP
    def _close(self):
        if self._conn is not None:
            try:
                self._conn.close()
            except Exception:
                pass
            self._conn = None

    def close(self):
        self._close()
        self._initialized = False

    def _post(self, payload: dict):
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        if self.session_id:
            headers["Mcp-Session-Id"] = self.session_id
        last_err = None
        for attempt in range(2):
            try:
                if self._conn is None:
                    self._conn = http.client.HTTPConnection(self.host, self.port, timeout=self.timeout)
                self._conn.request("POST", self.path, body=body, headers=headers)
                resp = self._conn.getresponse()
                raw = resp.read().decode("utf-8", "replace")
                sid = resp.getheader("Mcp-Session-Id")
                if sid:
                    self.session_id = sid
                if resp.status >= 400:
                    raise McpError("HTTP %d: %s" % (resp.status, raw[:200]))
                return self._parse(raw, payload.get("id"))
            except McpError:
                raise
            except (http.client.HTTPException, OSError, socket.timeout) as exc:
                last_err = exc
                self._close()
                if attempt == 1:
                    break
        raise McpError("connection failed: %s" % (last_err,))

    @staticmethod
    def _parse(raw: str, want_id=None):
        raw = raw.strip()
        if not raw:
            return None
        if raw[0] in "{[":
            msg = json.loads(raw)
            if isinstance(msg, list):
                for item in msg:
                    if isinstance(item, dict) and item.get("id") == want_id:
                        return item
                return msg[-1] if msg else None
            return msg
        # SSE 帧：取最后一个 data: 行（若含 id 匹配则优先）
        last = None
        for line in raw.splitlines():
            if not line.startswith("data:"):
                continue
            payload = line[5:].strip()
            if not payload:
                continue
            try:
                msg = json.loads(payload)
            except json.JSONDecodeError:
                continue
            if want_id is not None and isinstance(msg, dict) and msg.get("id") == want_id:
                return msg
            last = msg
        return last

    # ------------------------------------------------------------------ RPC
    def _rpc(self, method: str, params: dict | None = None):
        self._next_id += 1
        msg = self._post({"jsonrpc": "2.0", "id": self._next_id, "method": method, "params": params or {}})
        if msg is None:
            raise McpError("empty response for %s" % method)
        if "error" in msg and msg["error"]:
            err = msg["error"]
            raise McpError("%s error %s: %s" % (method, err.get("code"), err.get("message")))
        return msg.get("result")

    def initialize(self):
        if self._initialized:
            return
        self._rpc(
            "initialize",
            {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": {"name": "rig-arm-3d", "version": "1.0"},
            },
        )
        # notifications/initialized（无 id，无响应体）
        try:
            self._post({"jsonrpc": "2.0", "method": "notifications/initialized"})
        except McpError:
            pass
        self._initialized = True

    def list_tools(self):
        if not self._initialized:
            self.initialize()
        res = self._rpc("tools/list", {})
        return (res or {}).get("tools", [])

    def call_tool(self, name: str, arguments: dict | None = None):
        """调用工具。返回解析后的内容：JSON 字符串会被解析成 dict/list/标量，否则返回文本。"""
        if not self._initialized:
            self.initialize()
        res = self._rpc("tools/call", {"name": name, "arguments": arguments or {}})
        if res is None:
            raise McpError("empty result for %s" % name)
        texts = []
        for item in res.get("content", []) or []:
            if isinstance(item, dict) and item.get("type") == "text":
                texts.append(item.get("text", ""))
        text = "\n".join(texts).strip()
        if res.get("isError"):
            raise McpError("%s failed: %s" % (name, text[:300] or json.dumps(res, ensure_ascii=False)[:300]))
        if not text:
            return res.get("structuredContent")
        try:
            return json.loads(text)
        except (json.JSONDecodeError, ValueError):
            return text

    # ------------------------------------------------------------------ 便捷
    def get_pose(self):
        """self.arm.get_pose → dict（angles 为弧度 list 或 None；targets 为 cm/度）。"""
        return self.call_tool("self.arm.get_pose", {})

    def solve(self, x, y, z, yaw, pitch, roll, **extra):
        args = {"x": int(x), "y": int(y), "z": int(z), "yaw": int(yaw), "pitch": int(pitch), "roll": int(roll)}
        args.update(extra)  # 可选：mode="position_first" / w_pct=65 / cold=True
        return self.call_tool("self.arm.solve", args)

    def move_to(self, x, y, z, yaw, pitch, roll, **extra):
        args = {"x": int(x), "y": int(y), "z": int(z), "yaw": int(yaw), "pitch": int(pitch), "roll": int(roll)}
        args.update(extra)  # 可选：mode=... / w_pct=... / strict=True / detail=True
        return self.call_tool("self.arm.move_to", args)

    def device_status(self):
        return self.call_tool("self.get_device_status", {})


if __name__ == "__main__":
    import sys

    client = RigArmClient()
    try:
        tools = client.list_tools()
        names = [t["name"] for t in tools]
        print("tools:", len(names))
        for t in tools:
            if t["name"] in ("self.arm.get_pose", "self.arm.solve", "self.arm.move_to"):
                print(t["name"], json.dumps(t.get("inputSchema", {}), ensure_ascii=False))
        if "self.arm.get_pose" in names:
            print("get_pose:", json.dumps(client.get_pose(), ensure_ascii=False))
    except McpError as exc:
        print("MCP error:", exc, file=sys.stderr)
        sys.exit(1)
