"""Subprocess checks for stage gates, using only synthetic local evidence."""
import pytest
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile



CLI = Path(__file__).resolve().parents[1] / 'kev_trace.py'


def trace_rows(number, *, actual_user=True, corrupt=False):
    header = {'type': 'session', 'version': 4, 'id': f'synthetic-session-{number}'}
    events = [
        {'type': 'user/message', 'surfaceOp': 'append', 'data': {
            'role': 'user', 'source': {'kind': 'user' if actual_user else 'runtime-context'},
            'content': [{'type': 'text', 'text': f'Synthetic request {number}.'}],
        }},
        {'type': 'request/header', 'data': {'header': {
            'config': {'model': 'synthetic'},
            'tools': [{'name': 'lookup', 'description': 'Look up a fact',
                       'parameters': {'type': 'object'}}],
        }}},
        {'type': 'assistant/message', 'surfaceOp': 'append', 'data': {
            'turn': 1, 'step': 1, 'message': {
                'role': 'assistant', 'source': {'kind': 'model'},
                'content': [{'type': 'text', 'text': 'Synthetic response.'}],
            },
        }},
    ]
    if corrupt:
        events.insert(2, {'type': 'plugin/unknown-required-event', 'data': {}})
    return [header, *[dict(event, seq=index) for index, event in enumerate(events)]]


def ir_record(number, *, session=None, status='verified'):
    return {
        'schema_version': 'kev-decision-ir/v1', 'sample_id': f'synthetic-{number}',
        'decision_site_id': 'synthetic-choice', 'contract_version': 'synthetic/v1',
        'implementation': 'model', 'state': {'request': f'Synthetic request {number}'},
        'question': {'type': 'choice', 'instructions': 'Synthetic policy: choose respond.',
                     'criteria': {'respond': 'Respond', 'clarify': 'Ask for context'}},
        'label': {'status': status, 'value': 'respond' if status == 'verified' else None,
                  'source': 'synthetic-test-policy' if status == 'verified' else '',
                  'evidence_refs': ['synthetic-test-rule/v1'] if status == 'verified' else []},
        'provenance': {
            'trace_sha256': 'a' * 64, 'session_id': session or f'session-{number}',
            'source_group_id': f'source-{number}', 'decision_seq': 3, 'decision_line': 5,
            'state_builder_version': 'synthetic-state/v1',
            'candidate_builder_version': 'synthetic-candidates/v1',
            'state_evidence_refs': [{'kind': 'event', 'seq': 0, 'line': 2}],
            'candidate_evidence_refs': [{'kind': 'contract', 'contract_version': 'synthetic/v1'}],
        },
    }


class TestCliGate:
    @pytest.fixture(autouse=True)
    def setup(self, request):
        self.pytest_request = request
        self.temp = tempfile.TemporaryDirectory()
        self.pytest_request.addfinalizer(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def write_rows(self, name, rows):
        path = self.root / name
        path.write_text(''.join(json.dumps(row) + '\n' for row in rows), encoding='utf-8')
        return path

    def read_json(self, path):
        return json.loads(path.read_text(encoding='utf-8'))

    def read_rows(self, path):
        return [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines() if line]

    def run_stage(self, stage, *arguments, out_name=None, code=0):
        out = self.root / (out_name or stage)
        result = subprocess.run(
            [sys.executable, str(CLI), stage, *map(str, arguments), '--out', str(out)],
            cwd=self.root, capture_output=True, text=True, timeout=15,
            env={**os.environ, 'PYTHONDONTWRITEBYTECODE': '1'},
        )
        assert (result.returncode) == (code), result.stdout + result.stderr
        self.last_result = result
        gate = self.read_json(out / 'stage-status.json')
        assert (set(gate)) == ({'stage', 'status', 'reason_codes', 'next_allowed_stage'})
        assert (gate['stage']) == (stage)
        if code:
            assert (gate['status']) == ('blocked')
            assert (gate['next_allowed_stage']) is None
        assert ((out / 'report.md').is_file())
        if '--json' not in arguments:
            expected = {'completed':'完成当前检查', 'requires_review':'还需复核', 'blocked':'当前不能继续'}
            assert (expected[gate['status']]) in (result.stdout)
            assert (str(out / 'report.md')) in (result.stdout)
            assert not (result.stdout.lstrip().startswith('{')), result.stdout
            assert ('Traceback') not in (result.stdout + result.stderr)
        return out, gate

    def test_single_source_split_is_blocked_and_retains_compile(self):
        source = self.write_rows('single-source.jsonl', [
            ir_record(number, session='one-source-session') for number in range(6)
        ])
        compiled, _ = self.run_stage('compile', '--input', source)
        before = (compiled / 'compiled.jsonl').read_bytes()
        split, gate = self.run_stage('split', '--input', compiled / 'compiled.jsonl', code=2)
        manifest = self.read_json(split / 'split-manifest.json')
        assert (manifest['status']) == ('blocked')
        assert (manifest['independent_groups']) == (1)
        assert ('insufficient_independent_groups') in (gate['reason_codes'])
        assert not ((split / 'train.jsonl').exists())
        assert ((compiled / 'compiled.jsonl').read_bytes()) == (before)

    def test_compile_split_audit_preserve_physical_input_order(self):
        rows = [ir_record(index) for index in range(8)]
        for row in rows:
            row['state'] = {'z_request': row['state']['request'], 'a_background': {'z': 'first', 'a': 'second'}}
            row['question']['criteria'] = {'respond': 'Respond', 'clarify': 'Ask for context'}
        source = self.write_rows('ordered-source.jsonl', rows)
        compiled, _ = self.run_stage('compile', '--input', source)
        compiled_rows = self.read_rows(compiled / 'compiled.jsonl')
        assert (list(compiled_rows[0]['state'])) == (['z_request', 'a_background'])
        assert (list(compiled_rows[0]['questions']['synthetic-choice']['criteria'])) == (['respond', 'clarify'])
        split, _ = self.run_stage('split', '--input', compiled / 'compiled.jsonl')
        self.run_stage('audit-dataset', '--dataset-dir', split)

    def test_zero_compile_preserves_unlabeled_quarantine(self):
        source = self.write_rows('unlabeled.jsonl', [ir_record(1, status='unlabeled')])
        out, gate = self.run_stage('compile', '--input', source, code=2)
        report = self.read_json(out / 'compile-report.json')
        assert (report['status']) == ('blocked')
        assert (report['compiled_records']) == (0)
        assert (self.read_rows(out / 'compiled.jsonl')) == ([])
        assert (len(self.read_rows(out / 'quarantine.jsonl'))) == (1)
        assert ('label_unlabeled') in (gate['reason_codes'])

    def test_audit_structural_error_is_fatal_with_evidence(self):
        source = self.write_rows('corrupt-trace.jsonl', trace_rows(1, corrupt=True))
        out, gate = self.run_stage('audit', source, code=2)
        audit = self.read_json(out / 'trace-audit.json')
        assert ('unsupported_event') in (gate['reason_codes'])
        assert (any(issue['severity'] == 'error' for issue in audit['traces'][0]['issues']))
        assert ((out / 'request-snapshots.jsonl').exists())

    def test_extract_missing_user_is_blocked_without_inventing_samples(self):
        source = self.write_rows('context-only.jsonl', trace_rows(1, actual_user=False))
        out, gate = self.run_stage('extract', source, code=2)
        assert ('no_usable_samples') in (gate['reason_codes'])
        assert ('missing_actual_user_message') in (gate['reason_codes'])
        assert (self.read_json(out / 'extraction-report.json')['samples']) == (0)
        assert (self.read_rows(out / 'annotations.todo.jsonl')) == ([])

    def test_extract_partial_structural_failure_retains_unaffected_sample(self):
        good = self.write_rows('good.jsonl', trace_rows(1))
        bad = self.write_rows('bad.jsonl', trace_rows(2, corrupt=True))
        out, gate = self.run_stage('extract', good, bad, code=2)
        report = self.read_json(out / 'extraction-report.json')
        assert (report['samples']) == (1)
        assert (report['blocked'][0]['reason']) == ('trace_integrity')
        assert (len(self.read_rows(out / 'samples.jsonl'))) == (1)
        assert ('trace_audit_errors') in (gate['reason_codes'])

    def test_routing_profile_reports_later_responses_as_skipped_without_blocking(self):
        rows = trace_rows(1)
        rows.append({'type':'assistant/message', 'surfaceOp':'append', 'seq':3, 'data':{
            'turn':1, 'step':2, 'message':{'role':'assistant', 'source':{'kind':'model'},
                'content':[{'type':'text', 'text':'Synthetic follow-up, outside initial routing.'}]},
        }})
        source = self.write_rows('routing-with-follow-up.jsonl', rows)
        out, gate = self.run_stage('extract', source, '--profile', 'cybersecurity-routing-v1')
        report = self.read_json(out / 'extraction-report.json')
        assert (report['samples']) == (1)
        assert (report['blocked']) == ([])
        assert ([item['reason'] for item in report['skipped']]) == (['not_initial_routing_boundary'])
        assert ((gate['status'], gate['next_allowed_stage'])) == (('requires_review', 'annotate'))
        assert (self.read_rows(out / 'samples.jsonl')[0]['label']['status']) == ('unlabeled')
        assert ('跳过 1 个后续处理时点') in (self.last_result.stdout)
        discovery, _ = self.run_stage('discover', source, '--profile', 'cybersecurity-routing-v1')
        inventory = self.read_json(discovery / 'decision-inventory.json')
        assert (len(inventory['candidates'])) == (1)
        assert ('Pin target Skill version and decision-time loaded context; compare normative branches with observed coverage') in (inventory['candidates'][0]['next_evidence_needed'])
        assert (inventory['blocked']) == ([])
        assert (len(inventory['skipped'])) == (1)

    def test_annotate_unlabeled_is_nonfatal_and_requires_review(self):
        source = self.write_rows('unlabeled.jsonl', [ir_record(1, status='unlabeled')])
        annotations = self.write_rows('no-new-labels.jsonl', [])
        out, gate = self.run_stage('annotate', '--samples', source, '--annotations', annotations)
        assert (gate['status']) == ('requires_review')
        assert (gate['next_allowed_stage']) == ('annotate')
        assert ('no_default_export_eligible_labels') in (gate['reason_codes'])
        assert (self.read_json(out / 'annotation-report.json')['labels']) == ({'unlabeled': 1})

    def test_mixed_types_annotate_compile_split_and_audit_preserve_native_labels(self):
        rows, annotations = [], []
        definitions = (("choice", {"false": "字面否", "0": "字面零"}, "false"),
                       ("noul", {"false": "不成立", "true": "成立"}, False),
                       ("score", ["low", "high"], 0))
        for group in range(5):
            for kind, criteria, value in definitions:
                row = ir_record(f'{group}-{kind}', session=f'session-{group}', status='unlabeled')
                row['provenance']['source_group_id'] = f'source-{group}'
                row['state'] = {'request': f'Synthetic independent task {group}'}
                row['decision_site_id'] = f'synthetic-{kind}'
                row['question'] = {'type': kind, 'instructions': 'Synthetic typed question', 'criteria': criteria}
                rows.append(row)
                annotations.append({'sample_id': row['sample_id'], 'label': {
                    'status': 'verified', 'value': value, 'source': 'synthetic-ai-functional-review',
                    'evidence_refs': ['synthetic-review-only'],
                }})
        source = self.write_rows('typed-unlabeled.jsonl', rows)
        reviews = self.write_rows('typed-annotations.jsonl', annotations)
        annotated, _ = self.run_stage('annotate', '--samples', source, '--annotations', reviews)
        compiled, _ = self.run_stage('compile', '--input', annotated / 'samples.labeled.jsonl')
        exported = self.read_rows(compiled / 'compiled.jsonl')
        labels = {next(iter(row['questions'].values()))['type']: next(iter(row['questions'].values()))['label'] for row in exported}
        assert (labels['choice']) == ('false')
        assert (labels['noul']) is (False)
        assert (type(labels['score'])) is (int)
        assert (labels['score']) == (0)
        split, _ = self.run_stage('split', '--input', compiled / 'compiled.jsonl', '--fractions', '0.2,0.2,0.4,0.2')
        manifest = self.read_json(split / 'split-manifest.json')
        assert (manifest['partition_groups']['calibration']) == (2)
        audited, gate = self.run_stage('audit-dataset', '--dataset-dir', split)
        assert (gate['status']) == ('requires_review')
        assert (gate['next_allowed_stage']) == ('encoding-review')
        assert (self.read_json(audited / 'dataset-audit.json')['ok'])
        assert (self.read_rows(source)) == (rows)

    def test_annotate_rejects_integer_for_boolean_and_boolean_for_score(self):
        for kind, value in (('noul', 0), ('score', False)):
            row = ir_record(kind, status='unlabeled')
            row['question'] = {'type': kind, 'instructions': 'Synthetic typed question'}
            if kind == 'score':
                row['question']['criteria'] = ['low', 'high']
            source = self.write_rows(f'{kind}.jsonl', [row])
            reviews = self.write_rows(f'{kind}-review.jsonl', [{'sample_id': row['sample_id'], 'label': {
                'status': 'verified', 'value': value, 'source': 'synthetic-review', 'evidence_refs': ['synthetic'],
            }}])
            _, gate = self.run_stage('annotate', '--samples', source, '--annotations', reviews, out_name=f'{kind}-invalid', code=1)
            assert (gate['reason_codes']) == (['invalid_input'])

    def test_partial_compile_is_nonfatal_but_requires_review(self):
        source = self.write_rows('mixed-labels.jsonl', [ir_record(1), ir_record(2, status='unlabeled')])
        out, gate = self.run_stage('compile', '--input', source)
        assert (gate['status']) == ('requires_review')
        assert (gate['next_allowed_stage']) == ('split')
        assert (self.read_json(out / 'compile-report.json')['status']) == ('partial')
        assert (len(self.read_rows(out / 'compiled.jsonl'))) == (1)
        assert (len(self.read_rows(out / 'quarantine.jsonl'))) == (1)

    def test_malformed_input_gets_blocked_status_without_overwriting_input(self):
        source = self.root / 'malformed.jsonl'
        source.write_text('{broken json}\n', encoding='utf-8')
        before = source.read_bytes()
        out, gate = self.run_stage('audit', source, code=1)
        assert ('invalid_input') in (gate['reason_codes'])
        assert (source.read_bytes()) == (before)
        diagnostic = self.read_json(out / 'error-report.json')
        assert (diagnostic['error']['code']) == ('invalid_input')
        assert (str(source)) in (diagnostic['error']['message'])
        report = (out / 'report.md').read_text()
        assert ('排查明细') in (report)
        assert (diagnostic['error']['message']) in (report)

    def test_missing_input_and_invalid_shape_have_human_and_machine_diagnostics(self):
        missing, gate = self.run_stage('audit', self.root / 'missing.jsonl', code=1, out_name='missing')
        assert (gate['reason_codes']) == (['io_error'])
        assert (self.read_json(missing / 'error-report.json')['error']['type']) == ('FileNotFoundError')
        invalid = self.write_rows('scalar.jsonl', [None])
        shaped, gate = self.run_stage('audit', invalid, code=1, out_name='bad-shape')
        assert (gate['reason_codes']) == (['invalid_input'])
        assert (self.read_json(shaped / 'error-report.json')['error']['message'])

    def test_existing_output_is_not_overwritten_and_failure_json_is_explicit(self):
        source = self.write_rows('trace.jsonl', trace_rows(1))
        out = self.root / 'existing'
        out.mkdir()
        marker = out / 'keep.txt'
        marker.write_text('keep this existing result', encoding='utf-8')
        command = [sys.executable, str(CLI), 'audit', str(source), '--out', str(out)]
        result = subprocess.run(command, capture_output=True, text=True, timeout=15)
        assert (result.returncode) == (1)
        assert ('当前不能继续') in (result.stdout)
        assert ('output_not_empty') in (result.stdout)
        assert ('未保存新的可读报告') in (result.stdout)
        assert ([path.name for path in out.iterdir()]) == (['keep.txt'])
        machine = subprocess.run(command + ['--json'], capture_output=True, text=True, timeout=15)
        payload = json.loads(machine.stdout)
        assert (machine.returncode) == (1)
        assert (payload['error']['code']) == ('output_not_empty')
        assert (marker.read_text()) == ('keep this existing result')

    def test_unwritable_destination_reports_io_failure_without_claiming_a_report(self):
        source = self.write_rows('trace.jsonl', trace_rows(1))
        parent = self.root / 'parent-is-a-file'
        parent.write_text('keep', encoding='utf-8')
        destination = parent / 'output'
        result = subprocess.run([sys.executable, str(CLI), 'audit', str(source), '--out', str(destination)],
                                capture_output=True, text=True, timeout=15)
        assert (result.returncode) == (1)
        assert ('io_error') in (result.stdout)
        assert ('未保存新的可读报告') in (result.stdout)
        assert ('原始诊断') in (result.stdout)
        assert ('Traceback') not in (result.stdout + result.stderr)
        assert not (destination.exists())
        assert (parent.read_text()) == ('keep')

    def test_json_mode_preserves_data_and_existing_machine_reports(self):
        source = self.write_rows('reviewed.jsonl', [ir_record(1), ir_record(2, status='unlabeled')])
        human, human_gate = self.run_stage('compile', '--input', source, out_name='human-compile')
        human_stdout = self.last_result.stdout
        machine, machine_gate = self.run_stage('compile', '--input', source, '--json', out_name='machine-compile')
        payload = json.loads(self.last_result.stdout)
        assert (payload['compiled']) == (1)
        assert (payload['quarantine']) == (1)
        assert (payload['report']) == (self.read_json(machine / 'compile-report.json'))
        assert (human_gate) == (machine_gate)
        for name in ['compiled.jsonl', 'quarantine.jsonl', 'compile-report.json', 'stage-status.json', 'report.md']:
            assert ((human / name).read_bytes()) == ((machine / name).read_bytes()), name
        assert ('共检查 2 条样本，编译通过 1 条，隔离 1 条') in (human_stdout)
        assert ('尚未检查编码长度，也未运行训练') in (human_stdout)
        assert ('a' * 64) not in (human_stdout)
        assert (self.read_rows(human / 'compiled.jsonl')[0]['_meta']['label_status']) == ('verified')
        assert (self.read_rows(human / 'quarantine.jsonl')[0]['record']['label']['status']) == ('unlabeled')

    def test_global_json_flag_and_failure_payload_are_parseable(self):
        invalid = self.root / 'invalid.jsonl'
        invalid.write_text('{bad}\n', encoding='utf-8')
        out = self.root / 'global-json'
        result = subprocess.run([sys.executable, str(CLI), '--json', 'audit', str(invalid), '--out', str(out)],
                                capture_output=True, text=True, timeout=15)
        assert (result.returncode) == (1)
        payload = json.loads(result.stdout)
        assert (payload['reason_codes']) == (['invalid_input'])
        assert (payload) == (self.read_json(out / 'error-report.json'))
        assert ((out / 'report.md').is_file())

    def test_dataset_audit_rejects_cross_partition_overlap(self):
        source = self.write_rows('independent.jsonl', [ir_record(number) for number in range(4)])
        compiled, _ = self.run_stage('compile', '--input', source)
        split, _ = self.run_stage('split', '--input', compiled / 'compiled.jsonl')
        with (split / 'test.jsonl').open('a', encoding='utf-8') as handle:
            handle.write((split / 'train.jsonl').read_text(encoding='utf-8'))
        out, gate = self.run_stage('audit-dataset', '--dataset-dir', split, code=2)
        assert not (self.read_json(out / 'dataset-audit.json')['ok'])
        assert ('cross_partition_overlap') in (gate['reason_codes'])

    def test_dataset_audit_rejects_an_empty_partition(self):
        source = self.write_rows('independent.jsonl', [ir_record(number) for number in range(4)])
        compiled, _ = self.run_stage('compile', '--input', source)
        split, _ = self.run_stage('split', '--input', compiled / 'compiled.jsonl')
        (split / 'test.jsonl').write_text('', encoding='utf-8')
        out, gate = self.run_stage('audit-dataset', '--dataset-dir', split, code=2)
        audit = self.read_json(out / 'dataset-audit.json')
        assert not (audit['ok'])
        assert (audit['partition_counts']['test']) == (0)
        assert (audit['records']) == (3)
        assert ('empty_partition') in (gate['reason_codes'])
        assert ('独立测试 0 条') in (self.last_result.stdout)

    def test_valid_flow_stops_before_encoding_or_training_claims(self):
        traces = [self.write_rows(f'trace-{number}.jsonl', trace_rows(number)) for number in range(4)]
        _, audit = self.run_stage('audit', *traces)
        assert ((audit['status'], audit['next_allowed_stage'])) == (('completed', 'discover'))
        _, discovery = self.run_stage('discover', *traces)
        assert ((discovery['status'], discovery['next_allowed_stage'])) == (('requires_review', 'contract-review'))
        extracted, extraction = self.run_stage('extract', *traces)
        assert ((extraction['status'], extraction['next_allowed_stage'])) == (('requires_review', 'annotate'))
        report = self.read_json(extracted / 'extraction-report.json')
        assert not (report['ready_for_training'])
        assert (report['token_budget']) == ('not_checked')
        samples = self.read_rows(extracted / 'samples.jsonl')
        assert ({row['label']['status'] for row in samples}) == ({'unlabeled'})
        annotations = self.write_rows('synthetic-reviewed-labels.jsonl', [
            {'sample_id': row['sample_id'], 'label': {
                'status': 'verified', 'value': 'respond', 'source': 'synthetic-test-policy',
                'evidence_refs': ['synthetic-test-rule/v1'],
            }} for row in samples
        ])
        annotated, annotation = self.run_stage('annotate', '--samples', extracted / 'samples.jsonl',
                                                '--annotations', annotations)
        assert ((annotation['status'], annotation['next_allowed_stage'])) == (('requires_review', 'compile'))
        compiled, compilation = self.run_stage('compile', '--input', annotated / 'samples.labeled.jsonl')
        assert (compilation['next_allowed_stage']) == ('split')
        split, splitting = self.run_stage('split', '--input', compiled / 'compiled.jsonl')
        assert (splitting['next_allowed_stage']) == ('audit-dataset')
        assert (self.read_json(split / 'split-manifest.json')['independent_groups']) == (4)
        audited, dataset = self.run_stage('audit-dataset', '--dataset-dir', split)
        assert ((dataset['status'], dataset['next_allowed_stage'])) == (('requires_review', 'encoding-review'))
        final = self.read_json(audited / 'dataset-audit.json')
        assert (final['ok'])
        assert (final['training_handoff']['token_budget']) == ('not_checked')
        assert (final['training_handoff']['runtime_equivalence']) == ('not_evaluated')
