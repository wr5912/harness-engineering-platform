"""为官方 LFX serve 注入本地运行上下文；不实现流程调度。"""
import asyncio
import json
import os
import socket
from inspect import isawaitable

import httpx
import uvicorn
from starlette.requests import ClientDisconnect, Request
from starlette.responses import JSONResponse
from lfx.cli.serve_app import FlowRegistry, create_multi_serve_app

from hep_lfx import CALLBACK_TIMEOUT, business, current_run, error_summary

_COMPONENT_PROTOCOL = os.environ.get("HEP_LFX_COMPONENT_PROTOCOL")
if _COMPONENT_PROTOCOL not in (None, "1"):
    raise ValueError("无法识别 LFX 组件回调协议")

app = create_multi_serve_app(registry=FlowRegistry(no_env_fallback=True))
HOOK_PATH = "/hep/hooks"


class RunContext:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        headers = dict(scope.get("headers", []))
        if (scope.get("type"), scope.get("method")) != ("http", "POST") or scope.get("path") not in (
            "/api/v2/workflows", HOOK_PATH
        ) or not headers.get(b"x-hep-run"):
            return await self.app(scope, receive, send)
        if headers.get(b"x-api-key") != os.environ["LANGFLOW_API_KEY"].encode():
            return await JSONResponse({"error": "运行上下文不存在"}, status_code=403)(scope, receive, send)
        try:
            body = await Request(scope, receive).json()
        except ClientDisconnect:
            return
        except ValueError:
            return await JSONResponse({"error": "运行上下文无效"}, status_code=400)(scope, receive, send)
        run = body.pop("hep_context", None) if isinstance(body, dict) else None
        if not isinstance(run, dict):
            return await JSONResponse({"error": "运行上下文不存在"}, status_code=403)(scope, receive, send)

        data = json.dumps(body).encode()
        forwarded = {"type": "http.request", "body": data, "more_body": False}
        native_scope = {**scope, "headers": [
            *(header for header in scope["headers"] if header[0] not in (b"content-length", b"transfer-encoding", b"x-hep-run")),
            (b"content-length", str(len(data)).encode()),
        ]}

        async def native_receive():
            nonlocal forwarded
            if forwarded is None:
                return await receive()
            message, forwarded = forwarded, None
            return message

        async with httpx.AsyncClient(timeout=CALLBACK_TIMEOUT, trust_env=False) as client:
            token = current_run.set({**run, "client": client, "component_protocol": _COMPONENT_PROTOCOL,
                                     "business_modules": {}, "business_state": {}})
            try:
                await self.app(native_scope, native_receive, send)
            finally:
                current_run.reset(token)


app.add_middleware(RunContext)


async def run_until_disconnect(request, function, run):
    await request.body()

    async def execute():
        result = function(run["input"], run["config"], run["context"])
        return await result if isawaitable(result) else result

    execution = asyncio.create_task(execute())
    connection = asyncio.create_task(request.receive())
    try:
        await asyncio.wait([execution, connection], return_when=asyncio.FIRST_COMPLETED)
        if execution.done():
            return execution.result()
        raise ClientDisconnect()
    finally:
        execution.cancel()
        connection.cancel()
        await asyncio.gather(execution, connection, return_exceptions=True)


@app.post(HOOK_PATH)
async def frozen_python_hook(request: Request):
    run = current_run.get(None)
    if run is None:
        return JSONResponse({"error": "运行上下文不存在"}, status_code=403)
    hook = run.get("hook")
    if hook not in {"prepare", "artifacts"}:
        return JSONResponse({"error": "无效的 LFX Python 钩子"}, status_code=400)
    try:
        reference = run["bundle"]["flow"]["metadata"]["hep"]["hooks"][hook]
        module, name = reference.split(".")
        value = await run_until_disconnect(request, getattr(business(module), name), run)
        return JSONResponse({"value": value})
    except ClientDisconnect:
        return JSONResponse({}, status_code=499)
    except Exception as error:
        return JSONResponse({"error": error_summary(error)}, status_code=422)


if __name__ == "__main__":
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    print(json.dumps({"port": sock.getsockname()[1]}), flush=True)
    uvicorn.Server(uvicorn.Config(app, log_level="error", access_log=False)).run(sockets=[sock])
