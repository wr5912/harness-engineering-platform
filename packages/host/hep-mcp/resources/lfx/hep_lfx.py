"""LFX 的仓库固定子流程、并发批次和现有平台工具适配。"""
import asyncio
import contextvars
import hashlib
import json
import re
import types

import httpx
from lfx.custom import Component
from lfx.graph import Graph
from lfx.io import DataInput, IntInput, NestedDictInput, Output, StrInput
from lfx.schema import Data

current_run = contextvars.ContextVar("hep_run")
current_path = contextvars.ContextVar("hep_path", default="root")
CALLBACK_TIMEOUT = 65
_COMPONENT_BINDING = re.compile(r'[0-9a-f]{64}')


def payload(value):
    return value.data if isinstance(value, Data) else value


def business(name="inspection"):
    run = current_run.get()
    sources = run["bundle"]["modules"]
    cache = run.setdefault("business_modules", {})
    key = (id(sources), name)
    if key in cache:
        if cache[key] is None:
            raise ValueError(f"Python 业务模块存在循环装载：{name}")
        return cache[key]
    source = sources[name]
    digest = hashlib.sha256(source.encode()).hexdigest()
    module = types.ModuleType("hep_business_" + digest)
    cache[key] = None
    try:
        exec(compile(source, name + ".py", "exec"), module.__dict__)
    except BaseException:
        del cache[key]
        raise
    cache[key] = module
    return module


def resource(name):
    return current_run.get()["bundle"]["resources"][name]


class McpInvocationError(RuntimeError):
    """保留经宿主核对的 MCP 调用阶段和状态。"""

    def __init__(self, message, failure):
        super().__init__(message)
        self.name = failure.get("name")
        self.stage = failure.get("stage")
        self.status = failure.get("status")
        self.http_status = failure.get("http_status")
        self.code = failure.get("code")
        self.transport_stage = failure.get("transport_stage")
        self.transport_code = failure.get("transport_code")
        self.outcome = failure.get("outcome", "unknown")


async def callback(action, **values):
    run = current_run.get()
    # 固定子组合和旧组件可能跨越多个请求。平台 Run 结束时关闭回调连接。
    custom_timeout = action == "invoke" and "timeout_ms" in values
    options = {"timeout": httpx.Timeout(CALLBACK_TIMEOUT, read=None)} if custom_timeout or action in {"component", "fixed-composition"} else {}
    response = await run["client"].post(run["callback"], json={"action": action, **values},
                                        headers={"authorization": "Bearer " + run["token"]}, **options)
    response.raise_for_status()
    result = response.json()
    if result.get("error"):
        if isinstance(result.get("failure"), dict):
            raise McpInvocationError(result["error"], result["failure"])
        raise RuntimeError(result["error"])
    return result.get("value")


async def invoke(connection, operation, arguments, timeout_ms=None):
    bundle = current_run.get()["bundle"]
    checked = bundle.get("schemaVersion") == 2 and "typescript" not in bundle
    details = {"structured_errors": True} if checked else {}
    if timeout_ms is not None:
        if type(timeout_ms) is not int or not 1 <= timeout_ms <= 125_000:
            raise McpInvocationError("MCP 调用超时须为 1–125000 毫秒", {"stage": "configuration", "outcome": "not_dispatched"})
        details["timeout_ms"] = timeout_ms
    try:
        return await callback("invoke", connection=connection, operation=operation, arguments=arguments, **details)
    except httpx.HTTPError as error:
        if not checked:
            raise
        name = "TimeoutError" if isinstance(error, httpx.TimeoutException) else "NetworkError"
        raise McpInvocationError("MCP 操作的宿主回执未取得", {"name": name, "stage": "transport"}) from None


async def describe_operation(connection, operation):
    return await callback("describe-operation", connection=connection, operation=operation)


async def source_catalog(connection, operations):
    return await callback("source-catalog", connection=connection, operations=operations)


async def _workflow_callback(action, **values):
    run = current_run.get()
    if run.get("hook") or run.get("embedded_child"):
        raise RuntimeError("当前 LFX 执行阶段没有 Run 回调权限")
    return await callback(action, **values)


async def input_artifact(composition_id, artifact_id, source_run_id=None):
    source = {} if source_run_id is None else {"source_run_id": source_run_id}
    return await _workflow_callback("input-artifact", composition_id=composition_id, artifact_id=artifact_id, **source)


async def fixed_composition(composition_id, version_id, input_value):
    return await _workflow_callback("fixed-composition", composition_id=composition_id, version_id=version_id, input=input_value)


async def diagnostic_proposal(choices, facts, candidates, timeout_ms=30_000):
    return await _workflow_callback("diagnostic-proposal", choices=choices, facts=facts, candidates=candidates, timeout_ms=timeout_ms)


async def checkpoint(values):
    await _workflow_callback("checkpoint", values=values)


async def stage_artifact(artifact):
    await _workflow_callback("stage-artifact", artifact=artifact)


async def once(key, call):
    claim = await _workflow_callback("reserve-effect", key=key)
    token = claim.get("token")
    if token is None:
        return claim
    try:
        value = await call()
    except Exception:
        return await _workflow_callback("settle-effect", token=token, ok=False)
    return await _workflow_callback("settle-effect", token=token, ok=True, result=value)


async def component(name, input_value, node_id):
    run = current_run.get()
    if run.get("component_protocol") is None:
        source = run["bundle"].get("typescript")
        if not source:
            raise ValueError("当前原生流程未冻结 TypeScript 组件")
        identity = {"module_digest": hashlib.sha256(source.encode()).hexdigest()}
    else:
        bindings = run.get("component_bindings")
        binding = bindings.get("binding") if isinstance(bindings, dict) else None
        if not isinstance(binding, str) or not _COMPONENT_BINDING.fullmatch(binding):
            raise ValueError("当前原生流程缺少有效的 TypeScript 组件绑定")
        identity = {"component_binding": binding}
    return await callback("component", name=name, input=input_value,
                          node_id=current_path.get() + "/" + node_id, **identity)


_SENSITIVE = re.compile(r'(?i)(authorization|bearer|token|password|passwd|api[_-]?key|secret)\s*[:=]?\s*[^\s,;]+')
def error_summary(error, depth=0):
    """没有声明新回调的旧宿主仍接收原进度字段。"""
    if depth > 3:
        return '……'
    if isinstance(error, BaseExceptionGroup):
        children = [error_summary(child, depth + 1) for child in error.exceptions[:3]]
        return 'ExceptionGroup: ' + ' | '.join(child for child in children if child)
    text = _SENSITIVE.sub(r'\1=[已脱敏]', ' '.join(str(error).split()))
    return f'{type(error).__name__}: {text[:300]}' if text else type(error).__name__


def error_details(error, depth=0):
    """为宿主提取有界的原生异常结构。"""
    if depth > 3:
        return None
    if isinstance(error, BaseExceptionGroup):
        return {"exceptions": [error_details(child, depth + 1) for child in error.exceptions[:3]]}
    return {"name": type(error).__name__, "message": str(error)[:8192]}


async def progress(node, **values):
    await callback("progress", node_id=current_path.get() + "/" + node, **values)


def result_data(outputs):
    for run in reversed(outputs):
        for output in reversed(run.outputs):
            for artifact in output.artifacts.values():
                if isinstance(artifact, dict) and "raw" in artifact:
                    return artifact["raw"]
    raise ValueError("LFX 流程没有 Data 输出")


async def run_graph(flow, input_value, path):
    token = current_path.set(path)
    run = current_run.get()
    run.setdefault("child_tasks", {})
    run.setdefault("business_modules", {})
    # 输入随 ContextVar 隔离，批次之间不共享可变输入。
    child = {**run, "input": input_value}
    run_token = current_run.set(child)
    try:
        graph = Graph.from_payload(flow, flow_id=hashlib.sha256(json.dumps(flow, sort_keys=True).encode()).hexdigest())
        outputs = [node["id"] for node in flow["data"]["nodes"] if node["data"]["node"].get("is_output")]
        return result_data(await graph.arun(inputs=[{}], outputs=outputs or None, fallback_to_env_vars=False))
    finally:
        current_run.reset(run_token)
        current_path.reset(token)


class HepComponent(Component):
    async def build_results(self):
        await progress(self._id, status="running", title=self.display_name)
        try:
            result = await super().build_results()
            await progress(self._id, status="completed")
            return result
        except Exception as error:
            if current_run.get().get("failure_details") is True:
                await progress(self._id, status="failed", failure=error_details(error))
            else:
                await progress(self._id, status="failed", error=error_summary(error))
            raise


class HepInput(HepComponent):
    display_name = "运行输入"
    inputs = []
    outputs = [Output(name="result", display_name="输入", method="build")]

    def build(self) -> Data:
        return Data(data=current_run.get()["input"])


class HepBatch(HepComponent):
    display_name = "有界并发批次"
    inputs = [DataInput(name="value", display_name="输入", required=True),
              NestedDictInput(name="body", display_name="原生流程体", required=True),
              StrInput(name="items_key", display_name="列表字段", value="items"),
              IntInput(name="concurrency", display_name="并发数", value=8)]
    outputs = [Output(name="result", display_name="结果", method="build")]

    async def build(self) -> Data:
        value = payload(self.value)
        items = value[self.items_key]
        total = len(items) if isinstance(items, list) else None
        concurrency = int(self.concurrency) if isinstance(self.concurrency, bool) else self.concurrency
        plan = await callback("batch-plan", total=total, concurrency=concurrency)
        if plan.get("error"):
            raise ValueError(plan["error"])
        workers = plan["workers"]
        body = self.body
        results = [None] * len(items)
        cursor = 0
        host_receipts = current_run.get().get("batch_item_failure") is True

        async def worker():
            nonlocal cursor
            while cursor < len(items):
                index = cursor
                cursor += 1
                item = items[index]
                try:
                    results[index] = await run_graph(body, {**value, "item": item, "index": index},
                                                     f"{current_path.get()}/{self._id}[{index}]")
                except asyncio.CancelledError:
                    raise
                except Exception as error:
                    if host_receipts:
                        results[index] = await callback("batch-item-failure", item=item, failure=error_details(error))
                    else:
                        base = dict(item) if isinstance(item, dict) else {"item": item}
                        results[index] = {**base, "status": "failed", "complete": False,
                                          "error": str(error) or type(error).__name__}
                await progress(self._id, status="running", completed=sum(item is not None for item in results), total=len(items))

        try:
            async with asyncio.TaskGroup() as group:
                for _ in range(workers):
                    group.create_task(worker())
        except BaseExceptionGroup as error:
            # 进度/基础设施异常仍按 TaskGroup 取消并等待全部 worker；只保留有界原因。
            if current_run.get().get("failure_details") is True:
                summary = await callback("failure-summary", failure=error_details(error))
            else:
                summary = error_summary(error)
            raise RuntimeError('批次执行失败：' + summary) from error
        return Data(data={**value, "items": results})


class HepChild(HepComponent):
    display_name = "固定版本子编排"
    inputs = [DataInput(name="value", display_name="输入", required=True),
              StrInput(name="composition_id", display_name="编排 ID", required=True),
              StrInput(name="version_id", display_name="固定版本", required=True)]
    outputs = [Output(name="result", display_name="结果", method="build")]

    async def build(self) -> Data:
        key = self.composition_id + ":" + self.version_id
        run = current_run.get()
        bundle = run["bundle"]["children"].get(key)
        if bundle is None:
            raise ValueError("固定子编排未冻结：" + key)
        cache = run.setdefault("child_tasks", {})
        validate_contract = run.get("validate_child_contracts")
        child_input = payload(self.value)
        if validate_contract and run.get("component_protocol") == "1" and run.get("child_cache_identity") is True:
            receipt = await callback("child-input", key=key, value=child_input, cache_identity=True)
            child_input, identity = receipt["value"], receipt["cache_identity"]
        else:
            if validate_contract:
                child_input = await callback("child-input", key=key, value=child_input)
            identity = json.dumps(child_input, sort_keys=True)
        path = current_path.get() + "/" + self._id
        cache_key = path + ":" + key + ":" + identity
        if cache_key in cache:
            return Data(data=await cache[cache_key])

        async def execute():
            output = await run_graph(bundle["flow"], child_input, path)
            return await callback("child-output", key=key, value=output) if validate_contract else output

        bindings = run.get("component_bindings")
        children = bindings.get("children") if isinstance(bindings, dict) else None
        child_bindings = children.get(key) if isinstance(children, dict) else None
        token = current_run.set({**run, "bundle": bundle, "component_bindings": child_bindings, "embedded_child": True})
        try:
            task = asyncio.create_task(execute())
            cache[cache_key] = task
            return Data(data=await task)
        finally:
            current_run.reset(token)
