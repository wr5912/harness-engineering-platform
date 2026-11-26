"""评测入口同时接受当前免认证 URL 和历史 Token URL。"""
import pytest

import importlib.util
import io
import hashlib
import os
from importlib.machinery import SourceFileLoader
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import json
import types

from unittest import mock
from contextlib import redirect_stderr

spec = importlib.util.spec_from_loader("dsh_eval", SourceFileLoader("dsh_eval", str(Path(__file__).with_name("dsh-eval"))))
evaluation = importlib.util.module_from_spec(spec)
spec.loader.exec_module(evaluation)


CHILD = '''
import json,sys
from pathlib import Path
root=Path(__file__).parent
with (root/"calls.jsonl").open("a") as output:
    output.write(json.dumps({"script":Path(__file__).name,"args":sys.argv[1:],"python":sys.executable})+"\\n")
name=Path(__file__).name
if name.startswith("validate"):
    print(json.dumps({"valid":True,"errors":[]}))
elif name=="run_record.py":
    if sys.argv[3]=="init": print("run-11111111-1111-4111-8111-111111111111")
    elif sys.argv[3]=="record": json.loads(sys.stdin.read())
elif sys.argv[1]=="up":
    image="sha256:"+"1"*64
    print(json.dumps({"image_tag":"fixture","image_id":image,"image_ref":image,"image_build_fingerprint":image,"platform":"fixture","workspace_path":"/work/project"}))
elif sys.argv[1]=="url": print("http://127.0.0.1:3081/?token=fixture-only")
'''


class TestEvaluationAccess:
    def test_failed_tool_cannot_support_a_successful_effect_review(self):
        import scenario_analysis

        case = {"case_id": "U-FIXTURE-001", "required_tool_result": {"tool": "fixture.report", "actions": ["read", "report"]}}
        trace = self.root / "evidence" / case["case_id"] / "tools.jsonl"
        trace.parent.mkdir(parents=True)
        read_call = {"type": "tool/call", "data": {"name": "fixture.report", "callId": "read", "arguments": {"action": "read"}}}
        report_call = {"type": "tool/call", "data": {"name": "fixture.report", "callId": "report", "arguments": '{"action":"report"}'}}
        read_result = {"type": "tool/result", "data": {"message": {"toolCallId": "read", "isError": False}}}
        report_failed = {"type": "tool/result", "data": {"message": {"toolCallId": "report", "isError": True}}}
        report_succeeded = {"type": "tool/result", "data": {"message": {"toolCallId": "report", "isError": False}}}
        main_log = "session.jsonl"
        rows = [(main_log, event) for event in (read_call, read_result, report_call, report_failed)]
        rows.append(("other-session.jsonl", report_succeeded))

        def write_trace():
            trace.write_text("\n".join(json.dumps({"session_log": log, "event": event}) for log, event in rows))

        write_trace()
        gap = scenario_analysis.missing_tool_receipt(self.root, case)
        assert "fixture.report/report" in gap
        result = {"case_reviews": [{"case_id": case["case_id"], "reviewed_verdict": "passed", "reason": "报告已生成"}], "findings": []}
        trials = {case["case_id"]: [{"verdict": "inconclusive", "execution_status": "completed", "evidence_ref": str(trace.parent.relative_to(self.root))}]}
        reviews, _ = scenario_analysis._parse_review(result, {"selected_case_ids": [case["case_id"]]}, trials, self.root,
                                                    tool_gaps={case["case_id"]: gap})
        assert reviews[0]["reviewed_verdict"] == "inconclusive"
        retry_call = {**report_call, "data": {**report_call["data"], "callId": "report-retry"}}
        retry_result = {**report_succeeded, "data": {"message": {"toolCallId": "report-retry", "isError": False}}}
        rows.extend([(main_log, retry_call), (main_log, retry_result)])
        write_trace()
        assert scenario_analysis.missing_tool_receipt(self.root, case) is None

    def test_browser_driver_uses_measured_tools_image_and_keeps_existing_image_fallback(self):
        image = "sha256:" + "f" * 64
        for available, expected in ((image, image), (None, "fixture-runtime")):
            reply = subprocess.CompletedProcess([], 0, json.dumps({"id": available}), "")
            legacy = subprocess.CompletedProcess([], 0, "", "")
            with mock.patch.object(evaluation, "run_process", side_effect=[reply, legacy]) as inspect:
                command, directory = evaluation.driver_command("browser", "fixture-runtime", self.root)
            assert inspect.call_args_list[0].args[0][-1] == "inspect-tools"
            assert command[command.index("--pull") + 1] == "never"
            assert command[-2:] == [expected, "/opt/dsh/apps/web/dsh-eval-browser.mjs"]
            assert directory == "/work/evidence"

    def test_managed_runtime_requires_the_separate_browser_tools_image(self):
        absent = subprocess.CompletedProcess([], 0, '{"id": null}', "")
        managed = subprocess.CompletedProcess([], 0, "managed\n", "")
        with mock.patch.object(evaluation, "run_process", side_effect=[absent, managed]):
            with pytest.raises(evaluation.EvaluationError, match="hep-tools-browser"):
                evaluation.driver_command("browser", "fixture-runtime", self.root)

    def test_child_failure_explains_cause_without_leaking_credentials_or_traceback(self):
        reply = subprocess.CompletedProcess([], 17, "", "Traceback: internal details\nDSH: listener failed token=example-secret secret-env-value")
        with mock.patch.dict(os.environ, {"LLM_API_KEY": "secret-env-value"}), \
                mock.patch.object(evaluation, "run_process", return_value=reply), \
                pytest.raises(evaluation.EvaluationError) as failed:
            evaluation.checked_process(["unused"], label="启动 DSH 评测实例", timeout=240)
        assert (str(failed.value)) == ("启动 DSH 评测实例 失败（退出码 17）：DSH: listener failed token=<redacted> <redacted>")

    def test_review_failure_keeps_node_cause_and_redacts_credentials(self):
        import scenario_analysis
        reply = subprocess.CompletedProcess([], 1, "", "Error [ERR_MODULE_NOT_FOUND]: missing dependency token=example-secret secret-env-value\n    at loader\nNode.js v24.0.0\n")
        with mock.patch.dict(os.environ, {"LLM_API_KEY": "secret-env-value"}), \
                mock.patch.object(scenario_analysis, "run_cancellable_process", return_value=reply), \
                pytest.raises(RuntimeError) as failed:
            scenario_analysis._run(["unused"], stage="driver", timeout=10)
        assert (str(failed.value)) == ("driver-exit-1: Error [ERR_MODULE_NOT_FOUND]: missing dependency token=<redacted> <redacted>")

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_target_and_review_mounts_load_the_actual_driver_dependencies(self, case_index_1):
        import scenario_analysis
        route = {'provider': 'fixture', 'model': 'fixture'}
        prompts = [{'scene_id': 'scene-1', 'prompt': 'Review the evidence.'}]
        with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(scenario_analysis, '_run', return_value='{"operation":"review","results":[]}') as run:
            scenario_analysis._review_driver(prompts, 'http://127.0.0.1:3081/', 'fixture', route, 10, self.root, concurrency=4)
            assert json.loads(run.call_args.kwargs['input_text'])['concurrency'] == 4
            review_command = run.call_args.args[0]
            payload = run.call_args.kwargs['input_text']
            (target_command, _) = evaluation.driver_command('api', 'fixture', self.root)
        (name, command) = tuple((('target', target_command), ('review', review_command)))[case_index_1]
        with tempfile.TemporaryDirectory() as isolated:
            root = Path(isolated)
            for (index, argument) in enumerate(command):
                if argument != '--mount':
                    continue
                mount = dict((part.split('=', 1) for part in command[index + 1].split(',') if '=' in part))
                source = Path(mount['src'])
                if source.is_file():
                    destination = root / mount['dst'].lstrip('/')
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(source, destination)
            driver = root / 'opt/dsh/apps/web/dsh-eval-api.mjs'
            script = f'import {{readInput}} from {json.dumps(driver.as_uri())}; const input=await readInput(); console.log(input.scenes[0].scene_id)'
            loaded = subprocess.run(['node', '--input-type=module', '-e', script], input=payload, text=True, capture_output=True, timeout=20)
            assert loaded.returncode == 0, loaded.stderr
            assert loaded.stdout.strip() == 'scene-1'

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_preflight_error_keeps_variant_identity_in_result(self, case_index_1):
        identity = 'VAR-example-agent-001-r0123456789ab'
        (source, expected) = tuple(((identity, identity), ('business:example-agent', 'example-agent')))[case_index_1]
        with mock.patch.object(sys, 'argv', ['dsh-eval', '--source', source]), mock.patch.object(evaluation, 'execute', side_effect=evaluation.EvaluationError('synthetic')), mock.patch.object(evaluation, 'emit_result') as emit, redirect_stderr(io.StringIO()), pytest.raises(SystemExit) as stopped:
            evaluation.main()
        assert stopped.value.code == 2
        assert emit.call_args.args[0] == expected

    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        self.environment_patch = mock.patch.dict(os.environ, {"HEP_TEST_INSTANCE_REGISTRY": "file"})
        self.environment_patch.start()
        self.pytest_request.addfinalizer(self.environment_patch.stop)
        self.temporary = tempfile.TemporaryDirectory()
        request.addfinalizer(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        (self.root / "config").mkdir()
        (self.root / "config/sites.json").write_text(json.dumps({"platform": "/hep/", "assistant": "/assistant/"}))
        self.repo_patch = mock.patch.object(evaluation, "REPO", self.root)
        self.repo_patch.start()
        request.addfinalizer(self.repo_patch.stop)

    def test_external_workspace_site_configuration_is_used(self):
        (self.root / "config/sites.json").write_text(json.dumps({"platform": "/platform/", "assistant": "/custom-agent/"}))
        url = "http://127.0.0.1:3081/custom-agent/"
        with mock.patch.object(evaluation, "checked_process", return_value=subprocess.CompletedProcess([], 0, url, "")):
            assert (evaluation.authentication_url("probe")) == (url)

    @pytest.mark.parametrize('case_index_1', range(4))
    def test_local_plain_and_legacy_token_urls_are_accepted(self, case_index_1):
        url = tuple(('http://127.0.0.1:3081/', 'http://127.0.0.1:3081/?token=test-only', 'http://127.0.0.1:3081/assistant/', 'http://127.0.0.1:3081/assistant/?token=test-only'))[case_index_1]
        with mock.patch.object(evaluation, 'checked_process', return_value=subprocess.CompletedProcess([], 0, url + '\n', '')):
            assert evaluation.authentication_url('probe') == url

    @pytest.mark.parametrize('case_index_1', range(11))
    def test_malformed_external_and_credential_urls_are_rejected(self, case_index_1):
        url = tuple(('http://127.0.0.1.evil:3081/', 'http://example.org:3081/', 'https://127.0.0.1:3081/', 'http://127.0.0.1/', 'http://user:pass@127.0.0.1:3081/', 'http://127.0.0.1:0/', 'http://127.0.0.1:65536/', 'http://127.0.0.1:3081/api/', 'http://127.0.0.1:3081/assistant', 'http://127.0.0.1:3081/assistant/api/', 'http://127.0.0.1:3081/#fragment'))[case_index_1]
        with mock.patch.object(evaluation, 'checked_process', return_value=subprocess.CompletedProcess([], 0, url, '')):
            with pytest.raises(evaluation.EvaluationError):
                evaluation.authentication_url('probe')

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_business_evaluation_starts_through_gateway_but_fixture_remains_isolated(self, case_index_1):
        image = 'sha256:' + '1' * 64
        fixture = tuple((None, '/fixture.json'))[case_index_1]
        workspace = '/work/harness/workspace' if fixture else '/work/project'
        report = {'image_tag': 'fixture', 'image_id': image, 'image_ref': image, 'image_build_fingerprint': image,
                  'platform': 'fixture', 'workspace_path': workspace}
        with mock.patch.object(evaluation, 'checked_process', return_value=subprocess.CompletedProcess([], 0, json.dumps(report), '')) as run:
            assert evaluation.start_instance('business:fixture', 'probe', mcp_fixture=fixture)["workspace_path"] == workspace
            command = run.call_args.args[0]
            assert ('--business-control' in command) == (fixture is None)
            if fixture is None:
                assert command[command.index('--business-control') + 1] == str(self.root / 'config/business-access.json')
                assert command[command.index('--business-identity-mode') + 1] == 'development'
                assert command[command.index('--business-access-mode') + 1] == 'anonymous'

    def test_start_receipt_consumes_actual_dsh_dev_immutable_image_reference(self, monkeypatch):
        producer_spec = importlib.util.spec_from_loader('eval_dsh_dev_contract', SourceFileLoader(
            'eval_dsh_dev_contract', str(Path(__file__).with_name('dsh-dev'))))
        producer = importlib.util.module_from_spec(producer_spec)
        producer_spec.loader.exec_module(producer)
        image = 'sha256:' + '1' * 64
        report = {'image_tag': 'fixture', 'image_id': image,
                  'image_ref': producer.image_reference('fixture', image),
                  'image_build_fingerprint': image, 'platform': 'linux/amd64', 'workspace_path': '/work/project'}
        monkeypatch.setattr(evaluation, 'checked_process', lambda *args, **kwargs:
                            subprocess.CompletedProcess([], 0, json.dumps(report), ''))
        assert evaluation.start_instance('business:fixture', 'probe') == report

    @pytest.mark.parametrize('reference', ['fixture', 'fixture@sha256:' + '1' * 64, 'sha256:' + '2' * 64])
    def test_start_receipt_rejects_any_reference_other_than_actual_image_id(self, reference, monkeypatch):
        image = 'sha256:' + '1' * 64
        report = {'image_tag': 'fixture', 'image_id': image, 'image_ref': reference,
                  'image_build_fingerprint': image, 'platform': 'linux/amd64'}
        monkeypatch.setattr(evaluation, 'checked_process', lambda *args, **kwargs:
                            subprocess.CompletedProcess([], 0, json.dumps(report), ''))
        with pytest.raises(evaluation.EvaluationError, match='不可变镜像引用不一致'):
            evaluation.start_instance('business:fixture', 'probe')

    @pytest.mark.parametrize("executor", ["api", "browser"])
    def test_driver_receives_actual_runtime_workspace(self, executor, monkeypatch):
        monkeypatch.setattr(evaluation, "driver_command", lambda *_: (["driver"], "/work/evidence"))
        monkeypatch.setattr(evaluation, "run_cancellable_process", mock.Mock(
            return_value=subprocess.CompletedProcess([], 0, '{"rows":[]}', '')))
        evaluation.run_driver(executor, "http://127.0.0.1:3081/", [],
                              {"preset_id": "fixture", "workspace_path": "/work/project", "judge_model_route": {}},
                              self.root, 10, "fixture")
        payload = json.loads(evaluation.run_cancellable_process.call_args.kwargs["input_text"])
        assert payload["workspace"] == "/work/project"

    @pytest.mark.parametrize('case_index_1', range(3))
    def test_business_url_must_equal_validated_registered_gateway(self, case_index_1):
        directory = self.root / 'custom-state/probe'
        directory.mkdir(parents=True)
        (directory / 'instance.json').write_text(json.dumps({'agent_id': 'fixture', 'business_control': {'runtime_generation': 'test'}}))
        gateway = 'http://business.example:53105/agents/fixture/instances/probe/'
        actual = tuple((gateway, 'http://127.0.0.1:18500/', gateway.replace('probe/', 'other/')))[case_index_1]
        replies = [subprocess.CompletedProcess([], 0, actual, ''), subprocess.CompletedProcess([], 0, json.dumps({'url': gateway}), '')]
        with mock.patch.dict(os.environ, {'HARNESS_INSTANCE_STATE_ROOT': str(directory.parent)}), mock.patch.object(evaluation, 'checked_process', side_effect=replies):
            if actual == gateway:
                assert evaluation.authentication_url('probe') == gateway
            else:
                with pytest.raises(evaluation.EvaluationError, match='已登记业务网关不一致'):
                    evaluation.authentication_url('probe')

    @pytest.mark.parametrize('case_index_1', range(4))
    def test_owned_managed_evaluation_cleanup_unregisters_only_after_stop(self, case_index_1):
        directory = self.root / 'custom-state/probe'
        directory.mkdir(parents=True)
        manifest = directory / 'instance.json'
        (managed, stop_code, delete_code) = tuple(((True, 0, 0), (True, 1, 0), (True, 0, 1), (False, 0, 0)))[case_index_1]
        manifest.write_text(json.dumps({'business_control': {'source_digest': 'fixture'}} if managed else {}))
        replies = [subprocess.CompletedProcess([], stop_code, '', ''), subprocess.CompletedProcess([], delete_code, '', '')]
        with mock.patch.dict(os.environ, {'HARNESS_INSTANCE_STATE_ROOT': str(directory.parent)}), mock.patch.object(evaluation, 'run_process', side_effect=replies) as run:
            assert evaluation.stop_instance('probe') == (stop_code == 0 and (not managed or delete_code == 0))
            operations = [call.args[0][-2:] for call in run.call_args_list]
            assert operations == ([['stop', 'probe'], ['delete', 'probe']] if managed and stop_code == 0 else [['stop', 'probe']])


class TestReviewTargetRoute:
    MIMO = {"provider": "xiaomi-token-plan-cn", "model": "mimo-v2.6-flash", "reasoningEffort": "off"}
    QWEN = {"provider": "local-qwen", "model": "Qwen3.5-2B"}
    LOCAL = [
        {"provider": "security-operation-delivery", "model": "fixed-operation-result"},
        {"provider": "threat-analysis-delivery", "model": "fixed-summary"},
        {"provider": "threat-analysis-automation", "model": "scheduled-batch"},
        {"provider": "harness-code-only", "model": "workflow-v1"},
        {"provider": "harness-workflow", "model": "hybrid-v1"},
    ]

    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        temporary = tempfile.TemporaryDirectory()
        self.pytest_request.addfinalizer(temporary.cleanup)
        self.root = Path(temporary.name)

    def write_case(self, name="U-FIRST", *, routes=None, final_route=None, extra=None):
        case = {"case_id": name}
        directory = self.root / "evidence" / name
        directory.mkdir(parents=True, exist_ok=True)
        response = {"session_id": "session-root", "turns": [{"route": final_route or self.MIMO}]}
        (directory / "response.json").write_text(json.dumps({"response": response}))
        events = [{"type": "session", "version": 4, "id": "session-root", "delegationDepth": 0}]
        for index, route in enumerate(routes if routes is not None else [self.MIMO], 1):
            events.extend([
                {"type": "request/header", "seq": index * 2, "data": {"header": {"config": route}}},
                {"type": "assistant/message", "seq": index * 2 + 1, "data": {"turn": 1, "step": index}},
            ])
        trace = [{"session_log": "session.v4.jsonl", "event": event} for event in events]
        trace.extend(extra or [])
        (directory / "trace.jsonl").write_text("".join(json.dumps(row) + "\n" for row in trace))
        return case

    def lock_local_routes(self, content=None):
        content = content if content is not None else json.dumps({"runtime_capabilities": {"local_model_routes": self.LOCAL}})
        digest = hashlib.sha256(content.encode()).hexdigest()
        (self.root / "inputs.lock.json").write_text(json.dumps({"harness_trees": {"managed": {"files": [
            {"path": "role-tool-matrix.yaml", "sha256": digest, "size": len(content.encode())},
        ]}}}))
        directory = self.root / "evidence" / "analysis"
        directory.mkdir(parents=True, exist_ok=True)
        (directory / "harness.json").write_text(json.dumps({"files": [
            {"tree": "managed", "path": "role-tool-matrix.yaml", "sha256": digest, "content": content},
        ]}))

    @pytest.mark.parametrize('case_index_1', range(5))
    def test_root_native_requests_preserve_mimo_despite_each_local_final_adapter(self, case_index_1):
        import scenario_analysis
        self.lock_local_routes()
        (index, local) = tuple(enumerate(self.LOCAL))[case_index_1]
        case = self.write_case(str(index), routes=[self.MIMO, self.MIMO, local], final_route=local)
        assert scenario_analysis._target_route(self.root, [case]) == self.MIMO

    def test_real_root_mixed_external_models_fail_even_when_final_reply_uses_mimo(self):
        import scenario_analysis
        self.lock_local_routes()
        case = self.write_case(routes=[self.MIMO, self.QWEN, self.LOCAL[0]])
        with pytest.raises(ValueError, match="target-route-mixed"):
            scenario_analysis._target_route(self.root, [case])

    def test_unknown_provider_and_external_route_without_usage_are_not_treated_as_local(self):
        import scenario_analysis
        self.lock_local_routes()
        case = self.write_case(routes=[self.QWEN])
        assert (scenario_analysis._target_route(self.root, [case])) == (self.QWEN)
        case = self.write_case(routes=[self.MIMO, {"provider": "security-operation-delivery", "model": "unknown-model"}])
        with pytest.raises(ValueError, match="target-route-mixed"):
            scenario_analysis._target_route(self.root, [case])

    @pytest.mark.parametrize('case_index_1', range(5))
    def test_registered_proxy_with_actual_invocation_is_a_review_candidate(self, case_index_1):
        import scenario_analysis
        self.lock_local_routes(json.dumps({'runtime_capabilities': {'local_model_routes': [*self.LOCAL, self.QWEN]}}))
        evidence = tuple(({'model_invocation': True}, {'usage': {'inputTokens': 659, 'outputTokens': 17, 'totalTokens': 676}}, {'usage': {'inputTokens': 470, 'outputTokens': 119}}, {'usage': {'inputTokens': 1.0, 'outputTokens': 0.0}}, {'stream': [{'type': 'chunk', 'chunk': {'type': 'usage', 'usage': {'inputTokens': 0, 'outputTokens': 1, 'cacheReadTokens': 4}}}]}))[case_index_1]
        case = self.write_case(routes=[self.QWEN])
        path = self.root / 'evidence' / case['case_id'] / 'trace.jsonl'
        trace = [json.loads(line) for line in path.read_text().splitlines()]
        trace[-1]['event']['data'].update(evidence, message={'role': 'assistant', 'source': {'kind': 'model', **self.QWEN, 'replayState': {'response': {'kind': 'pi-ai'}}}})
        path.write_text(''.join((json.dumps(row) + '\n' for row in trace)))
        assert scenario_analysis._target_route(self.root, [case]) == self.QWEN

    @pytest.mark.parametrize('case_index_1', range(9))
    def test_registration_zero_or_invalid_usage_does_not_prove_a_review_model(self, case_index_1):
        import scenario_analysis
        self.lock_local_routes(json.dumps({'runtime_capabilities': {'local_model_routes': [self.QWEN]}}))
        evidence = tuple(({}, {'model_invocation': False}, {'usage': {'inputTokens': 0, 'outputTokens': 0, 'totalTokens': 0}}, {'usage': {'inputTokens': True, 'outputTokens': 1}}, {'usage': {'inputTokens': 1.5, 'outputTokens': 1}}, {'usage': {'inputTokens': 2 ** 53, 'outputTokens': 1}}, {'usage': {'inputTokens': -1, 'outputTokens': 2}}, {'usage': {'inputTokens': 3, 'outputTokens': 2, 'totalTokens': 4}}, {'usage': {'inputTokens': 1, 'outputTokens': 2, 'reasoningTokens': 3}}))[case_index_1]
        case = self.write_case(routes=[self.QWEN])
        path = self.root / 'evidence' / case['case_id'] / 'trace.jsonl'
        trace = [json.loads(line) for line in path.read_text().splitlines()]
        trace[-1]['event']['data'].update(evidence)
        path.write_text(''.join((json.dumps(row) + '\n' for row in trace)))
        with pytest.raises(ValueError, match='target-route-missing'):
            scenario_analysis._target_route(self.root, [case])

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_actual_proxy_and_mimo_in_root_are_mixed_including_unchanged_header(self, case_index_1):
        import scenario_analysis
        self.lock_local_routes(json.dumps({'runtime_capabilities': {'local_model_routes': [self.QWEN]}}))
        headers = tuple(([self.QWEN, self.MIMO], [self.MIMO, self.MIMO]))[case_index_1]
        case = self.write_case(routes=headers)
        path = self.root / 'evidence' / case['case_id'] / 'trace.jsonl'
        trace = [json.loads(line) for line in path.read_text().splitlines()]
        trace[2]['event']['data'].update(model_invocation=True, message={'source': {'kind': 'model', **self.QWEN}})
        if headers[0] == headers[1]:
            trace.pop(3)
        path.write_text(''.join((json.dumps(row) + '\n' for row in trace)))
        with pytest.raises(ValueError, match='target-route-mixed'):
            scenario_analysis._target_route(self.root, [case])

    @pytest.mark.parametrize('case_index_1', range(3))
    def test_settled_source_overrides_header_and_only_matching_identity_keeps_options(self, case_index_1):
        import scenario_analysis
        (header, source, expected) = tuple(((self.MIMO, self.QWEN, self.QWEN), (self.LOCAL[0], self.MIMO, {key: self.MIMO[key] for key in ('provider', 'model')}), (self.MIMO, self.MIMO, self.MIMO)))[case_index_1]
        self.lock_local_routes()
        case = self.write_case(routes=[header])
        path = self.root / 'evidence' / case['case_id'] / 'trace.jsonl'
        trace = [json.loads(line) for line in path.read_text().splitlines()]
        trace[-1]['event']['data'].update(usage={'inputTokens': 4, 'outputTokens': 2}, message={'source': {'kind': 'model', **{key: source[key] for key in ('provider', 'model')}}})
        path.write_text(''.join((json.dumps(row) + '\n' for row in reversed(trace))))
        assert scenario_analysis._target_route(self.root, [case]) == expected

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_invocation_false_conflicting_with_positive_usage_is_not_routable(self, case_index_1):
        import scenario_analysis
        local = tuple((False, True))[case_index_1]
        if local:
            self.lock_local_routes(json.dumps({'runtime_capabilities': {'local_model_routes': [self.QWEN]}}))
        case = self.write_case(routes=[self.QWEN])
        path = self.root / 'evidence' / case['case_id'] / 'trace.jsonl'
        trace = [json.loads(line) for line in path.read_text().splitlines()]
        trace[-1]['event']['data'].update(model_invocation=False, usage={'inputTokens': 2, 'outputTokens': 1})
        path.write_text(''.join((json.dumps(row) + '\n' for row in trace)))
        with pytest.raises(ValueError, match='target-route-evidence-conflict'):
            scenario_analysis._target_route(self.root, [case])

    def test_positive_child_or_graph_does_not_promote_registered_root(self):
        import scenario_analysis
        self.lock_local_routes()
        extra = [
            {"session_log": "subagents/child.jsonl", "event": {"type": "session", "id": "child",
             "parentSession": "session-root", "delegationDepth": 1}},
            {"session_log": "subagents/child.jsonl", "event": {"type": "request/header", "seq": 0,
             "data": {"header": {"config": self.MIMO}}}},
            {"session_log": "subagents/child.jsonl", "event": {"type": "assistant/message", "seq": 1,
             "data": {"model_invocation": True, "usage": {"inputTokens": 20, "outputTokens": 3}}}},
            {"session_log": "session.v4.jsonl", "event": {"type": "tool/result", "seq": 8,
             "data": {"meta": {"graph_execution": {"model_attempts": [{"provider": self.LOCAL[4]["provider"],
                 "model": self.LOCAL[4]["model"], "model_invocation": True,
                 "usage": {"inputTokens": 20, "outputTokens": 3}}]}}}}},
        ]
        case = self.write_case(routes=[self.LOCAL[4]], extra=extra)
        with pytest.raises(ValueError, match="target-route-missing"):
            scenario_analysis._target_route(self.root, [case])

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_failed_or_cancelled_external_request_is_retained_without_assistant_usage(self, case_index_1):
        import scenario_analysis
        case = self.write_case()
        path = self.root / 'evidence' / case['case_id'] / 'trace.jsonl'
        trace = [json.loads(line) for line in path.read_text().splitlines()]
        finish = tuple(('error', 'aborted'))[case_index_1]
        trace[-1]['event'] = {'type': 'assistant/attempt', 'seq': 3, 'data': {'turn': 1, 'step': 1, 'finishReason': finish}}
        path.write_text(''.join((json.dumps(row) + '\n' for row in trace)))
        assert scenario_analysis._target_route(self.root, [case]) == self.MIMO
        (path.parent / 'response.json').write_text(json.dumps({'response': None, 'error': 'case-cancelled'}))
        assert scenario_analysis._target_route(self.root, [case]) == self.MIMO

    def test_native_request_missing_config_fails_instead_of_using_final_response(self):
        import scenario_analysis
        case = self.write_case(routes=[None])
        with pytest.raises(ValueError, match="target-route-invalid"):
            scenario_analysis._target_route(self.root, [case])

    def test_child_role_model_does_not_replace_root_route_or_supply_missing_root_route(self):
        import scenario_analysis
        self.lock_local_routes()
        child = [
            {"session_log": "subagents/child.jsonl", "event": {"type": "session", "version": 4,
             "id": "session-child", "parentSession": "session-root", "delegationDepth": 1, "agentPreset": "fault-analysis"}},
            {"session_log": "subagents/child.jsonl", "event": {"type": "request/header", "data": {"header": {"config": self.QWEN}}}},
        ]
        case = self.write_case(extra=child)
        assert (scenario_analysis._target_route(self.root, [case])) == (self.MIMO)
        case = self.write_case(routes=[self.LOCAL[4]], extra=child)
        with pytest.raises(ValueError, match="target-route-missing"):
            scenario_analysis._target_route(self.root, [case])

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_pure_local_or_no_request_routes_fail_without_guessing_policy_default(self, case_index_1):
        import scenario_analysis
        self.lock_local_routes()
        routes = tuple((self.LOCAL, []))[case_index_1]
        case = self.write_case(routes=routes)
        with pytest.raises(ValueError, match='target-route-missing'):
            scenario_analysis._target_route(self.root, [case])

    @pytest.mark.parametrize('case_index_1', range(3))
    @pytest.mark.parametrize('case_index_2', range(3))
    def test_trace_root_missing_ambiguous_or_child_identity_never_falls_back_to_response(self, case_index_1, case_index_2):
        import scenario_analysis
        case = self.write_case()
        path = self.root / 'evidence' / case['case_id'] / 'trace.jsonl'
        trace = [json.loads(line) for line in path.read_text().splitlines()]
        header = tuple(({'type': 'session', 'id': 'wrong-root'}, {'type': 'session', 'id': 'session-root', 'parentSession': 'parent'}, {'type': 'session', 'id': 'session-root', 'delegationDepth': 1}))[case_index_1]
        trace[0]['event'] = header
        path.write_text(''.join((json.dumps(row) + '\n' for row in trace)))
        with pytest.raises(ValueError, match='target-session-invalid'):
            scenario_analysis._target_route(self.root, [case])
        trace[0]['event'] = {'type': 'session', 'id': 'session-root'}
        other = tuple((trace[0], {'session_log': 'other.jsonl', 'event': {'type': 'session', 'id': 'other-root'}}, {'session_log': 'session.v4.jsonl', 'event': {'type': 'session', 'id': 'other-root', 'parentSession': 'session-root'}}))[case_index_2]
        path.write_text(''.join((json.dumps(row) + '\n' for row in [*trace, other])))
        with pytest.raises(ValueError, match='target-session-invalid'):
            scenario_analysis._target_route(self.root, [case])

    def test_frozen_local_declaration_missing_or_modified_fails(self):
        import scenario_analysis
        case = self.write_case()
        self.lock_local_routes()
        path = self.root / "evidence" / "analysis" / "harness.json"
        original = json.loads(path.read_text())
        source = original["files"][0]
        for value in ({"files": []}, {"files": [dict(source, content="{}")]},
                      {"files": [dict(source, content=source["content"].replace("security-operation-delivery", "security-operation-deliverx"))]},
                      {"files": [dict(source, sha256="0" * 64)]}):
            path.write_text(json.dumps(value))
            with pytest.raises(ValueError, match="target-local-routes-(missing|digest-mismatch)"):
                scenario_analysis._target_route(self.root, [case])
        path.unlink()
        with pytest.raises(ValueError, match="missing-evidence-harness.json"):
            scenario_analysis._target_route(self.root, [case])

    @pytest.mark.parametrize('case_index_1', range(4))
    def test_absent_capability_declaration_is_distinct_from_invalid_declaration(self, case_index_1):
        import scenario_analysis
        case = self.write_case()
        self.lock_local_routes("schema_version: '2.0'\n")
        assert scenario_analysis._target_route(self.root, [case]) == self.MIMO
        capabilities = tuple((None, {}, {'local_model_routes': [self.MIMO]}, {'local_model_routes': [None]}))[case_index_1]
        self.lock_local_routes(json.dumps({'runtime_capabilities': capabilities}))
        with pytest.raises(ValueError, match='target-local-routes-invalid'):
            scenario_analysis._target_route(self.root, [case])
        self.lock_local_routes('runtime_capabilities: [\n')
        with pytest.raises(ValueError, match='target-local-routes-invalid'):
            scenario_analysis._target_route(self.root, [case])

    def test_frozen_declaration_excludes_local_legacy_response_route(self):
        import scenario_analysis
        self.lock_local_routes()
        first = self.write_case(routes=[], final_route=self.LOCAL[0])
        second = self.write_case("U-SECOND")
        for case in (first, second):
            (self.root / "evidence" / case["case_id"] / "trace.jsonl").unlink()
        assert (scenario_analysis._target_route(self.root, [first, second])) == (self.MIMO)

    def test_new_role_snapshot_has_priority_and_preserves_crlf_bytes(self):
        import scenario_analysis
        self.lock_local_routes('# 原始声明\r\nruntime_capabilities:\r\n  local_model_routes:\r\n'
                               '    - provider: security-operation-delivery\r\n      model: fixed-operation-result\r\n')
        case = self.write_case(routes=[self.MIMO, self.LOCAL[0]])
        inputs_path = self.root / "inputs.lock.json"
        inputs = json.loads(inputs_path.read_text())
        inputs["managed_role_snapshot"] = "evidence/managed/role-tool-matrix.yaml"
        inputs_path.write_text(json.dumps(inputs))
        harness = self.root / "evidence/analysis/harness.json"
        content = json.loads(harness.read_text())["files"][0]["content"]
        snapshot = self.root / inputs["managed_role_snapshot"]
        snapshot.parent.mkdir(parents=True)
        snapshot.write_bytes(content.encode())
        harness.write_text("{}")
        assert (scenario_analysis._target_route(self.root, [case])) == (self.MIMO)

    @pytest.mark.parametrize('case_index_1', range(6))
    def test_new_role_snapshot_missing_damaged_or_wrong_pointer_cannot_use_legacy_harness(self, case_index_1):
        import scenario_analysis
        self.lock_local_routes()
        case = self.write_case(routes=[self.MIMO, self.LOCAL[0]])
        inputs_path = self.root / 'inputs.lock.json'
        inputs = json.loads(inputs_path.read_text())
        original = json.loads((self.root / 'evidence/analysis/harness.json').read_text())['files'][0]['content'].encode()
        snapshot = self.root / 'evidence/managed/role-tool-matrix.yaml'
        snapshot.parent.mkdir(parents=True)
        state = tuple(('missing', 'damaged', 'symlink', 'wrong-pointer', 'null-pointer', 'parent-symlink'))[case_index_1]
        snapshot.unlink(missing_ok=True)
        inputs['managed_role_snapshot'] = 'evidence/managed/role-tool-matrix.yaml'
        if state == 'damaged':
            snapshot.write_bytes(original.replace(b'security-operation-delivery', b'security-operation-deliverx'))
        elif state == 'symlink':
            other = self.root / 'role-original.yaml'
            other.write_bytes(original)
            snapshot.symlink_to(other)
        elif state in {'wrong-pointer', 'null-pointer'}:
            inputs['managed_role_snapshot'] = 'other.yaml' if state == 'wrong-pointer' else None
        elif state == 'parent-symlink':
            snapshot.write_bytes(original)
            original_directory = snapshot.parent.with_name('original-managed')
            snapshot.parent.rename(original_directory)
            snapshot.parent.symlink_to(original_directory, target_is_directory=True)
        inputs_path.write_text(json.dumps(inputs))
        with pytest.raises(ValueError, match='target-local-routes-(invalid|missing|digest-mismatch)'):
            scenario_analysis._target_route(self.root, [case])

    def test_locked_harness_selects_frozen_history_separately_from_current_candidate(self):
        import scenario_analysis
        versions = {}
        for label in ("current", "history"):
            experiment = self.root / label
            contract = {"experiment_root": str(self.root / "current"),
                        "candidate_root": str(experiment / "candidate/dsh")}
            trees = {}
            for tree in ("workspace", "presets", "managed"):
                directory = experiment / "candidate/dsh" / tree
                directory.mkdir(parents=True)
                content = f"{label} {tree}角色原文。\n".encode()
                (directory / "role.md").write_bytes(content)
                contract[tree] = str(directory)
                trees[tree] = {"files": [{"path": "role.md", "size": len(content),
                                          "sha256": hashlib.sha256(content).hexdigest()}]}
            versions[label] = (contract, trees)
        historical_ref = "1" * 40

        def resolve(_source, *, repo, source_ref=None):
            assert (repo) == (self.root)
            return versions["history" if source_ref == historical_ref else "current"][0]

        with mock.patch("source_contract.resolve", side_effect=resolve) as lookup:
            for label, ref in (("current", None), ("history", historical_ref)):
                inputs = {"source_id": "business:example-agent" + ("@" + ref if ref else ""),
                          "harness_trees": versions[label][1],
                          "harness_review": {"schema_version": 1, "generated": [], "sources": []}}
                if ref is not None:
                    inputs["source_ref"] = ref
                result = scenario_analysis._locked_harness(inputs, repo=self.root)
                assert (len(result)) == (3)
                assert (all(item["content"].startswith(label + " ") for item in result))
                assert ({(item["tree"], item["path"], item["sha256"]) for item in result}) == ({(tree, "role.md", versions[label][1][tree]["files"][0]["sha256"])
                                  for tree in ("workspace", "presets", "managed")})
                assert (lookup.call_args.kwargs.get("source_ref")) == (ref)

    def test_native_provider_routes_are_preserved_and_mixed_or_invalid_routes_fail(self):
        import scenario_analysis
        cases = [{"case_id": "U-FIRST"}, {"case_id": "U-SECOND"}]
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            def write(route, case):
                target = root / "evidence" / case["case_id"] / "response.json"
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(json.dumps({"response": {"turns": [{"route": route}]}}))
            for provider, model in (("deepseek-official", "deepseek-flash"),
                                    ("xiaomi-token-plan-cn", "mimo-v2.6-flash"),
                                    ("local-qwen", "Qwen3.5-2B")):
                route = {"provider": provider, "model": model, "reasoningEffort": "off"}
                for case in cases:
                    write(route, case)
                assert (scenario_analysis._target_route(root, cases)) == (route)
            write({"provider": "xiaomi-token-plan-cn", "model": "mimo-v2.6-pro"}, cases[1])
            with pytest.raises(ValueError, match="target-route-mixed"):
                scenario_analysis._target_route(root, cases)
            write({"provider": "", "model": "mimo-v2.6-flash"}, cases[0])
            with pytest.raises(ValueError, match="target-route-invalid"):
                scenario_analysis._target_route(root, cases)


class TestEvaluationModelPolicy:
    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        # 仅隔离业务凭据，动态装载 dsh-dev 仍使用统一入口选定的 Node。
        self.runtime_env = {"HEP_NODE": evaluation.NODE_EXECUTABLE}
        temporary = tempfile.TemporaryDirectory()
        self.pytest_request.addfinalizer(temporary.cleanup)
        self.root = Path(temporary.name)
        self.patch(mock.patch.object(evaluation, "REPO", self.root))
        self.patch(mock.patch.object(evaluation, "selected_workspace_image", return_value={}))
        # 文件模型策略夹具模拟未安装的程序，不读取现场默认模型。
        installed = evaluation.ADAPTER.parents[2] / "config/hep-platform.env"
        is_file = Path.is_file
        self.patch(mock.patch.object(Path, "is_file", lambda path: path != installed and is_file(path)))
        agent = self.root / "agents/example-agent"
        agent.mkdir(parents=True)
        manifest = agent / "manifest.yaml"
        manifest.write_text("agent_id: example-agent\n", encoding="utf-8")
        selected = {"provider": "xiaomi-token-plan-cn", "model": "MiMo-V2.6-Flash", "reasoningEffort": "off"}
        config = self.root / "config"
        config.mkdir()
        default = config / "business-model-default.json"
        default.write_text(json.dumps({"schema_version": "1.2", "default": selected}), encoding="utf-8")
        self.policy = self.root / "policy.json"
        self.policy.write_text(json.dumps({
            "agent_id": "example-agent",
            "manifest_sha256": hashlib.sha256(manifest.read_bytes()).hexdigest(),
            "business_model_revision": hashlib.sha256(default.read_bytes()).hexdigest(),
            "allowed": [{"provider": selected["provider"], "model": selected["model"]}],
            "default": selected,
            "credential_refs": ["XIAOMI_TOKEN_PLAN_CN_API_KEY"],
            "patch": [
                {"id": "agent-default-model", "config": selected},
                {"id": "llm-deepseek", "disabled": True},
                {"id": "llm-deepseek-account", "disabled": True},
                {"id": "llm-pi-ai", "config": {"providers": {"xiaomi-token-plan-cn": {
                    "apiKeyEnv": "XIAOMI_TOKEN_PLAN_CN_API_KEY", "models": [{"id": "MiMo-V2.6-Flash"}],
                }}}},
            ],
        }), encoding="utf-8")
        self.contract = {
            "source_kind": "business", "source_id": "business:example-agent", "experiment_id": "example-agent",
            "agent_id": "example-agent", "required_env_names": ["DEEPSEEK_API_KEY", "LOCAL_LLM_BASE_URL", "OPS_MCP_URL"],
            "candidate_root": str(agent / "dsh"),
            "image": {"local_image_tag": "fixture", "build_fingerprint": "sha256:" + "1" * 64},
        }
        self.cases = [{"case_id": "U-INS-001"}]

    def patch(self, patcher):
        self.pytest_request.addfinalizer(patcher.stop)
        return patcher.start()

    def test_dry_run_uses_same_policy_as_real_instance_and_keeps_business_environment(self):
        path = str(self.policy)
        manifest = self.root / "agents/example-agent/manifest.yaml"
        reference = self.root / "fixed-source"
        reference.mkdir()
        (reference / "harness.yaml").write_bytes(manifest.read_bytes())
        manifest.write_text("agent_id: example-agent\nname: 新工作树版本\n")
        contract = {**self.contract, "reference_root": str(reference)}
        with mock.patch.dict(os.environ, {**self.runtime_env, "XIAOMI_TOKEN_PLAN_CN_API_KEY": "fixture-key"}, clear=True):
            plan = evaluation.dry_run_payload(contract, self.cases, "api", "fast", "explicit", "none",
                                              path, "MiMo-V2.6-Flash")
        assert (plan["required_env_names"]) == (["OPS_MCP_URL", "XIAOMI_TOKEN_PLAN_CN_API_KEY"])
        assert (plan["missing_env_names"]) == (["OPS_MCP_URL"])
        assert ("DEEPSEEK_API_KEY") not in (plan["required_env_names"])
        with redirect_stderr(io.StringIO()), pytest.raises(evaluation.EvaluationError, match="--model-policy"):
            evaluation.dry_run_payload(contract, self.cases, "api", "fast", "explicit", "none")
        image = "sha256:" + "1" * 64
        reply = subprocess.CompletedProcess([], 0, json.dumps({
            "image_tag": "fixture", "image_id": image, "image_ref": image,
            "image_build_fingerprint": image, "platform": "fixture", "workspace_path": "/work/project",
        }), "")
        with mock.patch.object(evaluation, "checked_process", return_value=reply) as process:
            evaluation.start_instance(self.contract["source_id"], "eval-fixture", path)
        command = process.call_args.args[0]
        assert (command[-2:]) == (["--model-policy", path])
        assert ("fixture-key") not in (str(process.call_args))

    def test_direct_dry_run_keeps_source_default_and_legacy_environment(self):
        selected = {"provider": "local-qwen", "model": "Qwen3.8-27B"}
        (self.root / "config/business-model-default.json").write_text(json.dumps({
            "schema_version": "1.2", "default": selected,
        }), encoding="utf-8")
        managed = self.root / "candidate/managed"
        managed.mkdir(parents=True)
        (managed / "example-agent.patch.yml").write_text(
            "- id: agent-default-model\n  config:\n    provider: local-qwen\n    model: Qwen3.8-27B\n"
            "- id: llm-pi-ai\n  config:\n    providers:\n      local-qwen:\n"
            "        models:\n          - id: Qwen3.8-27B\n",
            encoding="utf-8",
        )
        contract = {**self.contract, "managed": str(managed),
                    "patch": "/opt/dsh-managed/example-agent.patch.yml"}
        direct = evaluation.dry_run_payload(contract, self.cases, "api", "fast", "explicit", "none")
        assert (direct["required_env_names"]) == (self.contract["required_env_names"])
        assert ("DEEPSEEK_API_KEY") in (direct["missing_env_names"])

    def test_source_only_draft_preview_does_not_load_runtime_model_policy(self):
        args = types.SimpleNamespace(source=self.contract["source_id"], case=["U-INS-001"], mode="fast",
                                     executor="api", review="none", model=None, model_policy=None,
                                     compare_to=None, dry_run=True, source_check=True)
        self.patch(mock.patch.object(evaluation, "resolve", return_value=self.contract))
        self.patch(mock.patch.object(evaluation, "load_evaluation", return_value={}))
        self.patch(mock.patch.object(evaluation, "select_case_ids", return_value=["U-INS-001"]))
        self.patch(mock.patch.object(evaluation, "execution_for", return_value=self.cases))
        with mock.patch.object(evaluation, "DSH_DEV", self.root / "missing-dsh-dev"), \
                mock.patch("sys.stdout", new_callable=io.StringIO) as output:
            assert (evaluation.execute(args)) == (0)
        plan = json.loads(output.getvalue())
        assert (plan["required_env_names"]) == (self.contract["required_env_names"])
        assert (plan["case_ids"]) == (["U-INS-001"])
        assert (plan["preflight_scope"]) == ("source-and-cases")

    @pytest.mark.parametrize("executor,review,default_available", [
        ("api", "ai", False), ("api", "none", False), ("browser", "none", False), ("api", "ai", True),
    ])
    def test_preview_checks_independent_review_model_without_creating_run(self, executor, review, default_available):
        if not default_available:
            default = self.root / "config/business-model-default.json"
            default.write_text(json.dumps({"schema_version": "1.2", "default": {
                "provider": "local-qwen", "model": "Qwen3.8-27B",
            }}), encoding="utf-8")
            policy = json.loads(self.policy.read_text(encoding="utf-8"))
            policy["business_model_revision"] = hashlib.sha256(default.read_bytes()).hexdigest()
            self.policy.write_text(json.dumps(policy), encoding="utf-8")
        args = types.SimpleNamespace(source=self.contract["source_id"], case=["U-INS-001"], mode="full",
                                     executor=executor, review=review, model=None, model_policy=str(self.policy),
                                     compare_to=None, dry_run=True)
        self.patch(mock.patch.object(evaluation, "resolve", return_value=self.contract))
        self.patch(mock.patch.object(evaluation, "load_evaluation", return_value={}))
        self.patch(mock.patch.object(evaluation, "select_case_ids", return_value=["U-INS-001"]))
        self.patch(mock.patch.object(evaluation, "execution_for", return_value=self.cases))
        run = self.patch(mock.patch.object(evaluation, "execute_owned_run"))
        before = sorted(self.root.rglob("*"))
        if executor == "api" and not default_available:
            with pytest.raises(ValueError, match="业务默认评审模型不在当前可用模型范围中"):
                evaluation.execute(args)
        else:
            with mock.patch("sys.stdout", new_callable=io.StringIO) as output:
                assert evaluation.execute(args) == 0
            assert re.fullmatch(r"[0-9a-f]{64}", json.loads(output.getvalue())["inputs_sha256"])
        assert sorted(self.root.rglob("*")) == before
        run.assert_not_called()

    def test_source_check_cannot_replace_runtime_model_preflight(self):
        args = types.SimpleNamespace(source=self.contract["source_id"], case=["U-INS-001"], mode="fast",
                                     executor="api", review="none", model=None, model_policy=None,
                                     compare_to=None, dry_run=False, source_check=True)
        with pytest.raises(evaluation.EvaluationError, match="--source-check"):
            evaluation.execute(args)
        args.dry_run = True
        args.model = "MiMo-V2.6-Flash"
        with pytest.raises(evaluation.EvaluationError, match="--source-check"):
            evaluation.execute(args)
        args.model = None
        args.source_check = False
        self.patch(mock.patch.object(evaluation, "resolve", return_value=self.contract))
        self.patch(mock.patch.object(evaluation, "load_evaluation", return_value={}))
        self.patch(mock.patch.object(evaluation, "select_case_ids", return_value=["U-INS-001"]))
        self.patch(mock.patch.object(evaluation, "execution_for", return_value=self.cases))
        with redirect_stderr(io.StringIO()), pytest.raises(evaluation.EvaluationError, match="--model-policy"):
            evaluation.execute(args)

    def test_preview_locks_normalized_source_diagnosis_policy(self, capsys):
        args = types.SimpleNamespace(source=self.contract["source_id"], case=["U-INS-001"], mode="full",
                                     executor="api", review="ai", model=None, model_policy=str(self.policy),
                                     compare_to=None, dry_run=True)
        self.patch(mock.patch.object(evaluation, "resolve", return_value=self.contract))
        self.patch(mock.patch.object(evaluation, "load_evaluation", return_value={}))
        self.patch(mock.patch.object(evaluation, "select_case_ids", return_value=["U-INS-001"]))
        self.patch(mock.patch.object(evaluation, "execution_for", return_value=self.cases))
        plans = []
        for mode in (None, "always", "on-failure"):
            if mode:
                args.source_diagnosis = mode
            assert evaluation.execute(args) == 0
            plans.append(json.loads(capsys.readouterr().out))
        default, forced, on_failure = plans
        assert [plan["source_diagnosis"] for plan in plans] == ["always", "always", "on-failure"]
        assert default["inputs_sha256"] == forced["inputs_sha256"] != on_failure["inputs_sha256"]

    @pytest.mark.parametrize("executor,review", [("browser", "none"), ("api", "none")])
    def test_on_failure_source_diagnosis_requires_api_business_review(self, executor, review):
        args = types.SimpleNamespace(source=self.contract["source_id"], case=[], mode="fast",
                                     executor=executor, review=review, dry_run=True, source_diagnosis="on-failure")
        with mock.patch.object(evaluation, "resolve") as resolve, pytest.raises(ValueError, match="仅用于 API 执行与 AI 业务复核"):
            evaluation.execute(args)
        resolve.assert_not_called()

    def test_business_evaluation_retains_environment_preflight_without_legacy_validation(self):
        args = types.SimpleNamespace(source=self.contract["source_id"], case=["U-INS-001"], mode="fast",
                                     executor="api", review="none", model="MiMo-V2.6-Flash",
                                     model_policy=str(self.policy), compare_to=None, dry_run=False)
        self.patch(mock.patch.object(evaluation, "resolve", return_value=self.contract))
        self.patch(mock.patch.object(evaluation, "load_evaluation", return_value={}))
        self.patch(mock.patch.object(evaluation, "select_case_ids", return_value=["U-INS-001"]))
        self.patch(mock.patch.object(evaluation, "execution_for", return_value=self.cases))
        run = self.patch(mock.patch.object(evaluation, "execute_owned_run", return_value=0))
        self.patch(mock.patch.object(evaluation, "emit_result"))
        with mock.patch.dict(os.environ, {**self.runtime_env, "XIAOMI_TOKEN_PLAN_CN_API_KEY": "fixture-key"}, clear=True), \
                redirect_stderr(io.StringIO()):
            assert (evaluation.execute(args)) == (2)
        run.assert_not_called()
        progress = io.StringIO()
        with mock.patch.dict(os.environ, {**self.runtime_env, "XIAOMI_TOKEN_PLAN_CN_API_KEY": "fixture-key", "OPS_MCP_URL": "http://tools"}, clear=True), \
                redirect_stderr(progress):
            assert evaluation.execute(args) == 0
        assert "Experiment 前置校验" not in progress.getvalue()
        run.assert_called_once()

    def test_expected_model_and_policy_identity_must_match_before_run(self):
        with pytest.raises(evaluation.EvaluationError, match="--model 与实例默认模型不一致"):
            evaluation.dry_run_payload(self.contract, self.cases, "api", "fast", "explicit", "none",
                                       str(self.policy), "other-model")
        with pytest.raises(evaluation.EvaluationError, match="--model 与实例默认模型不一致"):
            evaluation.dry_run_payload(self.contract, self.cases, "api", "fast", "explicit", "none",
                                       expected_model="other-model")
        wrong_agent = dict(self.contract, agent_id="another-agent")
        with redirect_stderr(io.StringIO()), pytest.raises(evaluation.EvaluationError, match="模型策略不可用"):
            evaluation.dry_run_payload(wrong_agent, self.cases, "api", "fast", "explicit", "none",
                                       str(self.policy))


class TestEvaluationInterpreter:
    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        temporary = tempfile.TemporaryDirectory(prefix="dsh eval interpreter ")
        self.pytest_request.addfinalizer(temporary.cleanup)
        self.root = Path(temporary.name)
        (self.root / "config").mkdir()
        (self.root / "config/sites.json").write_text(json.dumps({"platform": "/hep/", "assistant": "/assistant/"}))
        binary = self.root / "bin"
        binary.mkdir()
        fallback = binary / "python3"
        fallback.write_text("#!/bin/sh\necho unavailable-python3 >&2\nexit 77\n")
        fallback.chmod(0o755)
        environment = dict(os.environ, PATH=str(binary) + os.pathsep + os.environ["PATH"],
                           HEP_PYTHON=sys.executable, HARNESS_PYTHON=sys.executable, HEP_TEST_INSTANCE_REGISTRY="file")
        environment.pop("DSH_EVAL_DSH_DEV", None)
        self.patch(mock.patch.dict(os.environ, environment, clear=True))
        self.patch(mock.patch.object(evaluation, "REPO", self.root))

    def patch(self, patcher):
        self.pytest_request.addfinalizer(patcher.stop)
        return patcher.start()

    def children(self):
        for key, name in (("RUN_RECORD", "run_record.py"), ("DSH_DEV", "dsh-dev")):
            script = self.root / name
            script.write_text(CHILD)
            self.patch(mock.patch.object(evaluation, key, script))

    def calls(self):
        return [json.loads(line) for line in (self.root / "calls.jsonl").read_text().splitlines()]

    def test_run_lifecycle_and_default_instance_children_keep_parent_python(self):
        self.children()
        run_id = evaluation.initialize_run("fixture", [{"case_id": "U-BASIC-001"}], "api", "explicit", "none")
        evaluation.record_trial(run_id, "U-BASIC-001", {
            "execution_status": "completed", "verdict": "passed", "observation": "模拟状态正常",
            "evidence_ref": "evidence/U-BASIC-001/checks.json",
        })
        evaluation.finalize_run(run_id, "completed")
        evaluation.start_instance("fixture", "fixture")
        evaluation.authentication_url("fixture")
        assert (evaluation.stop_instance("fixture"))
        calls = self.calls()
        assert ([row["script"] for row in calls]) == ([
            "run_record.py", "run_record.py", "run_record.py", "dsh-dev", "dsh-dev", "dsh-dev",
        ])
        assert calls[0]["args"][:3] == ["--repo", str(self.root), "init"]
        assert ({row["python"] for row in calls}) == ({sys.executable})
        assert ([row["args"][0] for row in calls[-3:]]) == (["up", "url", "stop"])

    def test_review_and_custom_non_python_instance_entry_preserve_execution_semantics(self):
        self.children()
        import scenario_analysis
        self.patch(mock.patch.object(scenario_analysis, "ADAPTER", self.root))
        self.patch(mock.patch.object(scenario_analysis, "_locked_harness", return_value=[]))
        self.patch(mock.patch.object(scenario_analysis, "_target_route", return_value={}))
        self.patch(mock.patch.object(scenario_analysis, "_review_driver", side_effect=RuntimeError("fixture-driver-stop")))
        override = self.root / "custom-entry"
        override.write_text(f"#!/bin/sh\nexec {shlex.quote(sys.executable)} {shlex.quote(str(self.root / 'dsh-dev'))} \"$@\"\n")
        override.chmod(0o755)
        for custom in (False, True):
            if custom:
                os.environ["DSH_EVAL_DSH_DEV"] = str(override)
                evaluation.start_instance("fixture", "fixture")
                evaluation.authentication_url("fixture")
                assert (evaluation.stop_instance("fixture"))
            run = self.root / "evolution/runs" / str(custom)
            scenario_analysis.review_full(run, [], {"run_id": "run-fixture", "source_id": "fixture", "evaluation_cases": [], "case_catalog": []},
                                          model_policy_path=str(self.root / "model-policy.json") if custom else None)
        calls = self.calls()
        assert ([row["args"][0] for row in calls]) == (["up", "url", "stop"] * 3)
        assert ({row["python"] for row in calls}) == ({sys.executable})
        assert (calls[6]["args"][-2:]) == (["--model-policy", str(self.root / "model-policy.json")])

    def test_run_child_failure_keeps_exit_status_and_safe_diagnostic(self):
        self.children()
        os.environ["FIXTURE_API_KEY"] = "fixture-private-value"
        failure = "import sys\nprint('RuntimeError: fixture-private-value token=fixture-secret', file=sys.stderr)\nsys.exit(17)\n"
        evaluation.RUN_RECORD.write_text(failure)
        with pytest.raises(evaluation.EvaluationError, match="退出码 17.*RuntimeError: <redacted> token=<redacted>") as error:
            evaluation.initialize_run("fixture", [{"case_id": "U-BASIC-001"}], "api", "explicit", "none")
        assert "fixture-private-value" not in str(error.value)
        assert "fixture-secret" not in str(error.value)


class TestSeparateReview:
    ROUTE = {"provider": "fixture-review", "model": "review-model", "reasoningEffort": "off"}

    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        import scenario_analysis
        self.analysis = scenario_analysis
        temporary = tempfile.TemporaryDirectory()
        self.pytest_request.addfinalizer(temporary.cleanup)
        self.root = Path(temporary.name)
        self.run = self.root / "evolution/runs/run-audit"
        self.evidence = self.run / "evidence/U-ONE-001"
        self.evidence.mkdir(parents=True)
        self.inputs = {"run_id": "run-audit", "source_id": "business:audit", "review_mode": "ai",
                       "evaluation_cases": [{"case_id": "U-ONE-001", "inputs": ["第一轮", "第二轮"], "expected_behavior": "保留编号并返回真实产物"}],
                       "case_catalog": [{"case_id": "U-ONE-001", "scene": "业务场景"}],
                       "harness_trees": {"managed": {"files": [{"path": "guard.ts", "sha256": "c" * 64, "size": 100}]}},
                       "harness_review": {"schema_version": 1, "generated": [], "sources": [{"origin": "platform", "path": "sdk.ts", "sha256": "d" * 64, "content": "SOURCE-BODY-ONLY" * 12000}]}}
        self.rows = [{"input_id": "U-ONE-001", "execution_status": "completed", "verdict": "inconclusive", "evidence_ref": "evidence/U-ONE-001/checks.json"}]
        for name, content in {"response.json": {"assistant_texts": ["第一轮编号A", "第二轮保留A"], "turns": [{"input": "第一轮"}, {"input": "第二轮"}]},
                              "checks.json": {"trace_available": True, "preset_matches": True, "workspace_matches": True}}.items():
            (self.evidence / name).write_text(json.dumps(content, ensure_ascii=False))
        (self.evidence / "tools.jsonl").write_text(json.dumps({"event": {"type": "tool/result", "data": {"arguments": {"id": "A"}, "result": {"id": "A", "value": 70}}}}) + "\n")
        (self.evidence / "trace.jsonl").write_text(json.dumps({"session_log": "root", "event": {"type": "turn/end", "seq": 9, "data": {"turn": 2}}}) + "\n")
        (self.run / "results.jsonl").write_text(json.dumps(self.rows[0]) + "\n")
        loader = SourceFileLoader("separate_review_fixture_dev", str(Path(__file__).with_name("dsh-dev")))
        module_spec = importlib.util.spec_from_loader(loader.name, loader)
        dev = importlib.util.module_from_spec(module_spec)
        loader.exec_module(dev)
        raw_policy = {"agent_id": "audit", "manifest_sha256": "a" * 64, "business_model_revision": "b" * 64,
                      "allowed": [{"provider": self.ROUTE["provider"], "model": self.ROUTE["model"]}], "default": self.ROUTE,
                      "patch": [{"id": "agent-default-model", "config": self.ROUTE}], "credential_refs": []}
        policy = dev.analysis_model_policy("audit", dev._model_policy(raw_policy, "audit", source="platform", manifest_sha256="a" * 64))
        policy_path = self.run / "evidence/analysis/model-policy.json"
        policy_path.parent.mkdir()
        policy_path.write_text(json.dumps(raw_policy))
        self.inputs["review_contract"] = {"schema_version": 1, "effect_scope": "business-evidence", "source_scope": "frozen-harness",
                                         "model_route": self.ROUTE, "model_policy_sha256": policy["sha256"],
                                         "model_policy_snapshot": {"path": "evidence/analysis/model-policy.json", "sha256": hashlib.sha256(policy_path.read_bytes()).hexdigest()}}
        self.write_inputs()
        self.lock_before = (self.run / "inputs.lock.json").read_bytes()
        self.source_files = [{"tree": "managed", "path": "guard.ts", "sha256": "c" * 64,
                              "content": "SOURCE-BODY-ONLY" * 12000, "classification": "source"}]
        self.tasks = []
        self.partial = set()
        self.effect_verdict = "passed"
        self.same_session = False
        self.source_error = None
        self.unknown_source_route = False
        self.first_source_part_complete = False

    def write_inputs(self):
        (self.run / "inputs.lock.json").write_text(json.dumps(self.inputs, ensure_ascii=False))

    def driver(self, prompts, _url, _image, route, _timeout, _root, concurrency=1):
        results = []
        for prompt in prompts:
            value = json.loads(prompt["prompt"])
            task = value["review_task"]
            self.tasks.append(task)
            accesses = []
            for index, item in enumerate(value["required_evidence"]):
                lines = list(range(1, item["total_lines"] + 1))
                if task in self.partial and not (task == "source" and self.first_source_part_complete and index == 0):
                    lines = lines[:-1]
                accesses.append({"name": "read", "arguments": {"file_path": item["path"]},
                                 "result": {"is_error": False, "read": {"path": item["path"], "offset": 1, "line_numbers": lines, "total_lines": item["total_lines"]}}})
            output = {"findings": []}
            if task == "effect":
                output["case_reviews"] = [{"case_id": case["case_id"], "reviewed_verdict": self.effect_verdict,
                                           "reason": "已按冻结预期核对业务执行证据"} for case in value["cases"]]
                assert ("inputs.lock.json") not in (value["evidence_sources"])
                assert ("evidence/analysis/harness.json") not in (value["evidence_sources"])
                projection = self.analysis._safe_json(self.run / "evidence/analysis/effect-inputs.json")
                assert ("SOURCE-BODY-ONLY") not in (json.dumps(projection))
                assert (projection["inputs"]["harness_review"]["sources"][0]["sha256"]) == ("d" * 64)
                assert ("evidence/U-ONE-001/trace.jsonl") in (value["evidence_sources"])
            raw = {"scene_id": prompt["scene_id"], "session_id": "effect-scene-01" if self.same_session else f"{task}-{prompt['scene_id']}",
                   "route": route, "text": json.dumps(output), "tool_names": self.analysis.ANALYSIS_TOOLS,
                   "tool_accesses": accesses}
            if task == "source" and self.source_error:
                raw.update({"error": self.source_error, "evidence_partial": True,
                            "tool_issues": [{"kind": "failed", "name": "grep", "error_code": "SEARCH_INVALID_PATTERN"}]})
                if self.unknown_source_route:
                    raw["route"] = None
            results.append(raw)
        return {"operation": "review", "results": results}

    def review(self, *, source_error=None):
        def run(command, **_kwargs):
            if "up" in command:
                assert (str((self.run / "evidence/analysis/model-policy.json").resolve())) in (command)
                return json.dumps({"image_ref": "sha256:" + "1" * 64})
            return "http://127.0.0.1:3081/?token=fixture-only" if "url" in command else ""
        with mock.patch.object(self.analysis, "_run", side_effect=run), \
                mock.patch.object(self.analysis, "_locked_harness", side_effect=source_error, return_value=self.source_files), \
                mock.patch.object(self.analysis, "_target_route", side_effect=AssertionError("新方法不能从业务模型猜评审路由")), \
                mock.patch.object(self.analysis, "_review_driver", side_effect=self.driver):
            result = self.analysis.review_full(self.run, self.rows, self.inputs)
            self.analysis.validate_analysis(result, self.run, self.rows, self.inputs)
        assert ((self.run / "inputs.lock.json").read_bytes()) == (self.lock_before)
        return result

    def test_source_incomplete_does_not_erase_complete_effect_and_true_read_scope(self):
        self.partial = {"source"}
        result = self.review()
        assert (self.tasks) == (["effect", "source"])
        assert (result["schema_version"]) == ("3.0")
        assert (result["review_status"]) == ("completed")
        assert (self.analysis.summarize_review(result)["overall_verdict"]) == ("passed")
        source = result["source_diagnosis"]
        assert ((source["status"], source["conclusion"])) == (("incomplete", "inconclusive"))
        assert (any(item["read_ranges"] for item in source["scope"]))
        assert (any(not item["complete"] for item in source["scope"]))
        assert (source["findings"]) == ([])
        assert (source["analysis_session"]["session_id"]) != (result["scenes"][0]["analysis_session"]["session_id"])

    def test_source_complete_is_scoped_no_findings_not_code_passed(self):
        result = self.review()
        assert (result["source_diagnosis"]["conclusion"]) == ("no_findings")
        summary = self.analysis.summarize_source_diagnosis(result)
        assert (summary["status"]) == ("completed")
        assert (summary["required_parts"]) == (summary["read_parts"])

    def set_source_diagnosis(self, mode):
        self.inputs.update(executor="api", source_diagnosis_mode=mode)
        self.write_inputs()
        self.lock_before = (self.run / "inputs.lock.json").read_bytes()

    def test_on_failure_uses_complete_independent_verdict_without_scanning_sources(self):
        self.set_source_diagnosis("on-failure")
        result = self.review(source_error=AssertionError("业务独立复核通过时不应读取源码"))
        assert self.tasks == ["effect"]
        assert result["review_status"] == "completed"
        assert self.analysis.summarize_review(result)["overall_verdict"] == "passed"
        assert result["source_diagnosis"] == self.analysis._empty_source_diagnosis("not_requested", self.analysis.SOURCE_DIAGNOSIS_SKIPPED)
        assert not (self.run / "evidence/analysis/source-diagnosis").exists()
        assert not (self.run / "evidence/analysis/harness.json").exists()
        (self.run / "evidence/analysis/source-diagnosis").mkdir()
        with pytest.raises(ValueError, match="source-diagnosis-skip-evidence-invalid"):
            self.analysis.validate_analysis(result, self.run, self.rows, self.inputs)

    @pytest.mark.parametrize("outcome", ["failed", "inconclusive", "unread-evidence", "unfinished-trial"])
    def test_on_failure_scans_sources_after_review_or_execution_gaps(self, outcome):
        self.set_source_diagnosis("on-failure")
        if outcome == "unread-evidence":
            self.partial = {"effect"}
        elif outcome == "unfinished-trial":
            self.rows[0]["execution_status"] = "error"
            (self.run / "results.jsonl").write_text(json.dumps(self.rows[0]) + "\n")
        else:
            self.effect_verdict = outcome
        result = self.review()
        assert "source" in self.tasks
        assert result["source_diagnosis"]["status"] == "completed"
        assert all(item["complete"] for item in result["source_diagnosis"]["scope"])
        result["source_diagnosis"] = self.analysis._empty_source_diagnosis("not_requested", self.analysis.SOURCE_DIAGNOSIS_SKIPPED)
        with pytest.raises(ValueError, match="source-diagnosis-mode-invalid"):
            self.analysis.validate_analysis(result, self.run, self.rows, self.inputs)

    def test_always_forces_source_scan_after_success(self):
        self.set_source_diagnosis("always")
        result = self.review()
        assert self.tasks == ["effect", "source"]
        assert result["source_diagnosis"]["status"] == "completed"

    def test_source_completion_cannot_upgrade_unread_effect(self):
        self.partial = {"effect"}
        result = self.review()
        assert (result["review_status"]) == ("failed")
        assert (result["source_diagnosis"]["status"]) == ("completed")
        assert (result["reviewed_case_count"]) == (0)

    def test_missing_source_bytes_only_mark_source_unknown(self):
        result = self.review(source_error=ValueError("harness-lock-digest-mismatch"))
        assert (self.tasks) == (["effect"])
        assert (result["review_status"]) == ("completed")
        assert (result["source_diagnosis"]["status"]) == ("incomplete")
        assert (result["source_diagnosis"]["scope"]) == ([])

    def test_shared_session_is_rejected_without_changing_effect(self):
        self.same_session = True
        result = self.review()
        assert (result["review_status"]) == ("completed")
        assert (result["source_diagnosis"]["status"]) == ("incomplete")
        assert (result["source_diagnosis"]["analysis_session"]) is None

    def test_failed_effect_session_also_cannot_be_reused_for_source(self):
        self.same_session = True
        self.partial = {"effect"}
        result = self.review()
        assert (result["review_status"]) == ("failed")
        assert (result["source_diagnosis"]["status"]) == ("incomplete")
        assert (result["source_diagnosis"]["analysis_session"]) is None

    def test_forged_source_coverage_or_effect_verdict_is_rejected(self):
        result = self.review()
        result["source_diagnosis"]["scope"][0]["read_ranges"] = []
        with pytest.raises(ValueError, match="scope-mismatch"):
            self.analysis.validate_analysis(result, self.run, self.rows, self.inputs)
        result["source_diagnosis"]["scope"][0]["read_ranges"] = [[1, result["source_diagnosis"]["scope"][0]["total_lines"]]]
        result["scenes"][0]["case_reviews"][0]["reviewed_verdict"] = "failed"
        with pytest.raises(ValueError, match="effect-review-output-mismatch"):
            self.analysis.validate_analysis(result, self.run, self.rows, self.inputs)

    def test_snapshot_missing_or_marker_invalid_never_falls_back_to_target(self):
        path = self.run / self.inputs["review_contract"]["model_policy_snapshot"]["path"]
        path.unlink()
        with pytest.raises(ValueError, match="snapshot-missing"):
            self.analysis._review_route(self.run, self.inputs)
        self.inputs["review_contract"]["schema_version"] = True
        with pytest.raises(ValueError, match="review-contract-invalid"):
            self.analysis._review_route(self.run, self.inputs)

    def test_actual_artifact_is_required_and_tampering_is_not_effect_success(self):
        artifact = self.run / "artifacts/U-ONE-001/report.md"
        artifact.parent.mkdir(parents=True)
        artifact.write_text("实际报告A，金额70元。")
        index = {"schema_version": "1.0", "artifacts": [{"case_id": "U-ONE-001", "path": "artifacts/U-ONE-001/report.md", "sha256": hashlib.sha256(artifact.read_bytes()).hexdigest(), "size": artifact.stat().st_size}]}
        (self.run / "artifacts/index.json").write_text(json.dumps(index))
        result = self.review()
        assert (result["review_status"]) == ("completed")
        projected = self.analysis._safe_json(self.run / "evidence/analysis/business-artifacts.json")
        assert (projected["artifacts"][0]["content"]) == (artifact.read_text())
        artifact.write_text("伪造产物")
        with pytest.raises(ValueError, match="mismatch"):
            self.analysis.validate_analysis(result, self.run, self.rows, self.inputs)

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_manifest_cannot_omit_required_execution_or_harness_sources(self, case_index_1):
        result = self.review()
        manifest_path = self.run / 'evidence/analysis/readable/manifest.json'
        original = manifest_path.read_bytes()
        (bundle, source) = tuple([('scene-01', 'evidence/U-ONE-001/trace.jsonl'), ('source-diagnosis', 'evidence/analysis/harness.json')])[case_index_1]
        manifest = json.loads(original)
        group = next((item for item in manifest['groups'] if item['bundle'] == bundle))
        group['sources'] = [item for item in group['sources'] if item['source'] != source]
        manifest_path.write_text(json.dumps(manifest))
        with pytest.raises(ValueError, match='source-coverage-invalid'):
            self.analysis.validate_analysis(result, self.run, self.rows, self.inputs)
        manifest_path.write_bytes(original)

    def test_none_mode_has_two_explicit_not_requested_states(self):
        self.inputs["review_mode"] = "none"
        self.write_inputs()
        result = self.analysis.analyze(self.run, self.rows, self.inputs, status="completed")
        self.analysis.validate_analysis(result, self.run, self.rows, self.inputs)
        assert (result["review_status"]) == ("not_requested")
        assert (result["source_diagnosis"]["status"]) == ("not_requested")

    def test_source_timeout_preserves_original_reason_and_verified_partial_coverage(self):
        self.source_error = "case-hard-timeout"
        self.partial = {"source"}
        self.first_source_part_complete = True
        result = self.review()
        source = result["source_diagnosis"]
        assert (result["review_status"]) == ("completed")
        assert (source["status"]) == ("incomplete")
        assert (source["diagnostic"]["reason"]) == ("case-hard-timeout")
        assert ("源码诊断超过时限") in (source["reason"])
        assert (sum(item["complete"] for item in source["scope"])) == (1)
        assert (any(item["read_ranges"] for item in source["scope"] if not item["complete"]))
        raw = self.analysis._safe_json(self.run / source["analysis_session"]["evidence_ref"])
        assert (raw["tool_issues"][0]["error_code"]) == ("SEARCH_INVALID_PATTERN")

    def test_failed_source_route_stays_unknown_instead_of_using_expected_route(self):
        self.source_error = "case-hard-timeout"
        self.unknown_source_route = True
        result = self.review()
        source = result["source_diagnosis"]
        assert (source["status"]) == ("incomplete")
        assert (source["analysis_session"]["route"]) is None
        assert (all(item["complete"] for item in source["scope"]))
        assert (source["diagnostic"]["reason"]) == ("case-hard-timeout")

    def test_timeout_cannot_become_complete_even_when_every_part_and_json_exist(self):
        self.source_error = "case-hard-timeout"
        result = self.review()
        source = result["source_diagnosis"]
        assert (all(item["complete"] for item in source["scope"]))
        assert (source["conclusion"]) == ("inconclusive")
        assert (source["findings"]) == ([])
        source.update({"status": "completed", "conclusion": "no_findings", "diagnostic": None})
        with pytest.raises(ValueError, match="source-diagnosis-incomplete"):
            self.analysis.validate_analysis(result, self.run, self.rows, self.inputs)
