"""Private offline helper for the actual CLI's MCP server rotation probe."""
import json
import os
import pathlib
import sys

marker = pathlib.Path(os.environ["PULT_WARM_FIXTURE_MARKER"])

for line in sys.stdin:
    frame = json.loads(line)
    if "id" not in frame:
        continue
    method = frame["method"]
    if method == "initialize":
        result = {
            "protocolVersion": frame["params"]["protocolVersion"],
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "offline-fixture", "version": "1"},
        }
    elif method == "tools/list":
        result = {"tools": [{"name": "ask", "inputSchema": {"type": "object"}}]}
        marker.write_text(str(os.getpid()))
    else:
        raise RuntimeError("offline rotation must never call a tool")
    print(json.dumps({"jsonrpc": "2.0", "id": frame["id"], "result": result}), flush=True)
