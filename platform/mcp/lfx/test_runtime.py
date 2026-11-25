"""使用官方 Graph 验证分支、固定子流程、批次与取消，不替换调度器。"""
import pytest
import asyncio
import hashlib
import json
import os

import uuid
from unittest.mock import patch

import httpx

from hep_lfx import HepBatch, HepChild, HepInput, component, current_run, invoke, run_graph


from flow_fixtures import node, custom, edge, flow


class Client:
    def __init__(self):
        self.events = []
        self.active = 0
        self.peak = 0

    async def post(self, _url, json, **_kwargs):
        self.events.append(json)
        if json["action"] == "work":
            self.active += 1
            self.peak = max(self.peak, self.active)
            try:
                await asyncio.sleep(json.get("delay", 0.01))
            finally:
                self.active -= 1
        value = json["input"] if json["action"] == "component" else None
        class Reply:
            def raise_for_status(self):
                pass

            def json(self):
                return {"value": value}
        return Reply()


class TestRuntime:
    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        self.client = Client()
        self.run = {"client": self.client, "callback": "http://local", "token": "test", "bundle": {"children": {}, "modules": {}}, "shared": {"snapshot": "frozen"}}

    async def execute(self, native, value):
        token = current_run.set(self.run)
        try:
            return await run_graph(native, value, "root")
        finally:
            current_run.reset(token)

    def test_all_branches_only_build_selected_path_and_join(self):
        async def scenario():
            methods = ''.join(f' async def route_{key}(self)->Data:\n'
                              f'  selected=payload(self.value)["selected"]\n'
                              '  for name in ("a","b","c"):\n'
                              '   if name!=selected:self.stop(name)\n'
                              '  self.graph.exclude_branches_conditionally(self._id,[name for name in ("a","b","c") if name!=selected])\n'
                              '  return self.value\n' for key in ('a', 'b', 'c'))
            router = custom('route', methods, outputs='[' + ','.join(f'Output(name="{key}",method="route_{key}",group_outputs=True)' for key in ('a', 'b', 'c')) + ']')
            branches = [custom(key, f' def build(self)->Data:\n  return Data(data={{"selected":"{key}"}})\n') for key in ('a', 'b', 'c')]
            merge = custom('merge', ' def build(self)->Data:\n  assert len(self.value)==1\n  return self.value[0]\n', is_list=True, output=True)
            native = flow([node(HepInput, 'input'), router, *branches, merge], [edge('input', 'route'), *[item for key in ('a', 'b', 'c') for item in (edge('route', key, key), edge(key, 'merge'))]])
            for selected in ('a', 'b', 'c'):
                self.client.events.clear()
                assert (await self.execute(native, {"selected": selected})) == ({"selected": selected})
                built = {event["node_id"].split('/')[-1] for event in self.client.events if event.get("status") == 'completed'}
                assert (built.intersection({'a', 'b', 'c'})) == ({selected})
        asyncio.run(scenario())

    def test_early_exit_and_deep_paths_have_independent_outputs(self):
        async def scenario():
            def router(identity, field):
                methods = ''.join(f' def route_{key}(self)->Data:\n'
                                  f'  excluded=[key for key in ("early","deep") if key!=payload(self.value)["{field}"]]\n'
                                  '  for key in excluded:self.stop(key)\n'
                                  '  self.graph.exclude_branches_conditionally(self._id,excluded)\n'
                                  '  return self.value\n' for key in ('early', 'deep'))
                return custom(identity, methods, outputs='[Output(name="early",method="route_early",group_outputs=True),Output(name="deep",method="route_deep",group_outputs=True)]')
            finish = ' def build(self)->Data:\n  return self.value\n'
            native = flow([node(HepInput, 'input'), router('outer', 'outer'), router('inner', 'inner'),
                           *[custom(name, finish, output=True) for name in ('early_end', 'inner_end', 'deep_end')]],
                          [edge('input', 'outer'), edge('outer', 'early_end', 'early'), edge('outer', 'inner', 'deep'),
                           edge('inner', 'inner_end', 'early'), edge('inner', 'deep_end', 'deep')])
            for outer, inner, expected in [('early', 'deep', 'early_end'), ('deep', 'early', 'inner_end'), ('deep', 'deep', 'deep_end')]:
                self.client.events.clear()
                value = {'outer': outer, 'inner': inner}
                assert (await self.execute(native, value)) == (value)
                built = {event['node_id'].split('/')[-1] for event in self.client.events if event.get('status') == 'completed'}
                assert (built.intersection({'early_end', 'inner_end', 'deep_end'})) == ({expected})
                if outer == 'early':
                    assert ('inner') not in (built)
        asyncio.run(scenario())

    def batch(self, delay=0.01):
        body = flow([node(HepInput, 'input'), custom('check', f' async def build(self)->Data:\n  await callback("work",delay={delay})\n  return Data(data={{"index":payload(self.value)["item"],"snapshot":current_run.get()["shared"]["snapshot"]}})\n', output=True)], [edge('input', 'check')])
        return flow([node(HepInput, 'input'), node(HepBatch, 'batch', output=True, concurrency=3, body=body)], [edge('input', 'batch')])

    def test_fixed_child_uses_shared_snapshot_and_bounded_stable_batch(self):
        async def scenario():
            native = self.batch()
            self.run['bundle']['children']['check:fixed'] = {'flow': native, 'children': {}, 'modules': {}}
            parent = flow([node(HepInput, 'input'), node(HepChild, 'child', output=True, composition_id='check', version_id='fixed')], [edge('input', 'child')])
            result = await self.execute(parent, {'items': list(range(9))})
            assert (result['items']) == ([{'index': i, 'snapshot': 'frozen'} for i in range(9)])
            assert (self.client.peak) == (3)
            assert (any(event.get('node_id', '').startswith('root/child/batch[') for event in self.client.events))
        asyncio.run(scenario())

    def test_cancel_stops_all_active_batch_workers(self):
        async def scenario():
            task = asyncio.create_task(self.execute(self.batch(delay=60), {'items': list(range(20))}))
            for _ in range(200):
                if self.client.active == 3:
                    break
                await asyncio.sleep(0.02)
            assert (self.client.active) == (3)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert (self.client.active) == (0)
            assert (sum(event['action'] == 'work' for event in self.client.events)) == (3)
        asyncio.run(scenario())


    def test_batch_isolates_single_item_failure_and_preserves_identity(self):
        async def scenario():
            body = flow([node(HepInput, 'input'), custom('check', ' async def build(self)->Data:\n  item=payload(self.value)["item"]\n  if item==1: raise ValueError("asset failed")\n  return Data(data={"index":item})\n', output=True)], [edge('input', 'check')])
            native = flow([node(HepInput, 'input'), node(HepBatch, 'batch', output=True, concurrency=3, body=body)], [edge('input', 'batch')])
            result = await self.execute(native, {'items': [0, 1, 2]})
            assert (result['items'][0]) == ({'index': 0})
            assert (result['items'][1]['status']) == ('failed')
            assert (result['items'][1]['complete']) == (False)
            assert ('asset failed') in (result['items'][1]['error'])
            assert (result['items'][2]) == ({'index': 2})
            assert (self.client.active) == (0)
        asyncio.run(scenario())

    def test_batch_progress_failure_cancels_and_joins_all_workers(self):
        async def scenario():
            body = flow([node(HepInput, 'input'), custom('check', ' async def build(self)->Data:\n  item=payload(self.value)["item"]\n  if item != 0: await callback("work",delay=60)\n  return Data(data={"item":item})\n', output=True)], [edge('input', 'check')])
            native = flow([node(HepInput, 'input'), node(HepBatch, 'batch', output=True, concurrency=3, body=body)], [edge('input', 'batch')])
            original = __import__('hep_lfx').progress
            fired = False
            async def failing_progress(node_id, **values):
                nonlocal fired
                if 'batch' in node_id and values.get('completed', 0) >= 1 and not fired:
                    fired = True
                    raise RuntimeError('batch post-item progress failed')
                return await original(node_id, **values)
            with patch('hep_lfx.progress', new=failing_progress):
                with pytest.raises(Exception) as caught:
                    await asyncio.wait_for(self.execute(native, {'items': [0, 1, 2]}), 5)
            assert (fired)
            def messages(error):
                yield str(error)
                if isinstance(error, BaseExceptionGroup):
                    for child in error.exceptions:
                        yield from messages(child)
                if error.__cause__ is not None:
                    yield from messages(error.__cause__)
            assert ('batch post-item progress failed') in (' | '.join(messages(caught.value)))
            assert (self.client.active) == (0)
        asyncio.run(scenario())

    def test_native_batch_releases_fast_branch_successor_before_unrelated_slow_branch(self):
        async def scenario():
            methods = ''.join(f' def route_{key}(self)->Data:\n'
                              '  selected=payload(self.value)["item"]\n'
                              '  excluded=[key for key in ("fast","slow") if key!=selected]\n'
                              '  for key in excluded:self.stop(key)\n'
                              '  self.graph.exclude_branches_conditionally(self._id,excluded)\n'
                              '  return self.value\n' for key in ('fast', 'slow'))
            router = custom('route', methods, outputs='[Output(name="fast",method="route_fast",group_outputs=True),Output(name="slow",method="route_slow",group_outputs=True)]')
            branches = [custom(key, f' async def build(self)->Data:\n  await callback("work",delay={delay})\n  return self.value\n')
                        for key, delay in [('fast', 0.01), ('slow', 0.2)]]
            ends = [custom(key + '_next', ' def build(self)->Data:\n  return self.value\n', output=True) for key in ('fast', 'slow')]
            body = flow([node(HepInput, 'input'), router, *branches, *ends],
                        [edge('input', 'route'), *[item for key in ('fast', 'slow') for item in (edge('route', key, key), edge(key, key + '_next'))]])
            native = flow([node(HepInput, 'input'), node(HepBatch, 'batch', output=True, concurrency=2, body=body)], [edge('input', 'batch')])
            result = await self.execute(native, {'items': ['fast', 'slow']})
            assert ([item['item'] for item in result['items']]) == (['fast', 'slow'])
            completed = [event['node_id'] for event in self.client.events if event.get('status') == 'completed']
            assert (completed.index('root/batch[0]/fast_next')) < (completed.index('root/batch[1]/slow'))
            assert (self.client.peak) == (2)
        asyncio.run(scenario())

    def test_distinct_child_nodes_do_not_collapse_identical_inputs(self):
        async def scenario():
            self.run['bundle']['children']['check:fixed'] = {'flow': self.batch(), 'children': {}, 'modules': {}}
            join = custom('join', ' def build(self)->Data:\n  assert len(self.value)==2\n  return self.value[0]\n', is_list=True, output=True)
            native = flow([node(HepInput, 'input'), *[node(HepChild, name, composition_id='check', version_id='fixed') for name in ('first', 'second')], join],
                          [edge('input', 'first'), edge('input', 'second'), edge('first', 'join'), edge('second', 'join')])
            result = await self.execute(native, {'items': [1, 2, 3]})
            assert (len(result['items'])) == (3)
            assert (sum(event['action'] == 'work' for event in self.client.events)) == (6)
        asyncio.run(scenario())

    def test_typescript_callback_binds_the_current_frozen_child_and_node(self):
        async def scenario():
            self.run['bundle']['typescript'] = 'frozen typescript'
            body = (' async def build(self)->Data:\n'
                    '  from hep_lfx import component\n'
                    '  return Data(data=await component("echo",payload(self.value),self._id))\n')
            native = flow([node(HepInput, 'input'), custom('typed', body, output=True)], [edge('input', 'typed')])
            assert (await self.execute(native, {'target': 'test'})) == ({'target': 'test'})
            event = next(value for value in self.client.events if value['action'] == 'component')
            assert (event['module_digest']) == (hashlib.sha256(b'frozen typescript').hexdigest())
            assert (event['node_id']) == ('root/typed')
        asyncio.run(scenario())

    def test_typescript_callback_uses_run_deadline_instead_of_short_read_timeout(self):
        async def scenario():
            async def handle(request):
                timeout = request.extensions["timeout"]
                action = json.loads(request.content)["action"]
                if action == "component":
                    assert timeout == {"connect": 65, "read": None, "write": 65, "pool": 65}
                else:
                    assert timeout == {"connect": 65, "read": 65, "write": 65, "pool": 65}
                return httpx.Response(200, json={"value": action})

            async with httpx.AsyncClient(timeout=65, transport=httpx.MockTransport(handle)) as client:
                token = current_run.set({**self.run, "client": client, "bundle": {"typescript": "fixture"}})
                try:
                    assert await component("observe", {}, "observe") == "component"
                    assert await invoke("fixture", "get_status", {}) == "invoke"
                finally:
                    current_run.reset(token)
        asyncio.run(scenario())

    def test_official_http_stream_ignores_external_proxy_for_local_callbacks(self):
        async def scenario():
            from server import app
            source = ('from lfx.custom import Component\nfrom lfx.io import Output\nfrom lfx.schema import Data\n'
                      'class Result(Component):\n inputs=[]\n outputs=[Output(name="result",method="build")]\n'
                      ' def build(self)->Data:\n  return Data(data={"ok":True})\n')
            namespace = {}
            exec(source, namespace)
            native = flow([node(namespace['Result'], 'result', source, output=True)], [])
            with patch.dict(os.environ, {'LANGFLOW_API_KEY': 'test', 'ALL_PROXY': 'socks5://127.0.0.1:1'}):
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test', headers={'x-api-key': 'test'}) as client:
                    identity = str(uuid.uuid4())
                    assert ((await client.post('/hep/runs/' + identity, json={})).status_code) == (200)
                    assert ((await client.post('/flows/upload/', json={'name': 'test', 'id': identity, 'data': native['data']})).status_code) == (201)
                    response = await client.post('/api/v2/workflows', headers={'x-hep-run': identity}, json={
                        'flow_id': identity, 'mode': 'stream', 'stream_protocol': 'langflow', 'expose_graph_state': True})
                    assert (response.status_code) == (200)
                    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith('data: ')]
                    result = next(event['data']['build_data'] for event in events if event['event'] == 'end_vertex')
                    assert (result['data']['artifacts']['result']['raw']) == ({'ok': True})
                    assert (any(event['event'] == 'end' for event in events))
                    await client.delete('/flows/' + identity)
                    await client.delete('/hep/runs/' + identity)
        asyncio.run(scenario())
