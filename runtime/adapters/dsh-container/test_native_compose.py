"""原生 Harness 没有工作区 .env 时仍可启动，只挂载实际存在的文件。"""
import pytest

import importlib.util
import contextlib
import io
from importlib.machinery import SourceFileLoader
from pathlib import Path
from tempfile import TemporaryDirectory

from unittest import mock
import yaml


ADAPTER = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_loader("native_compose", SourceFileLoader("native_compose", str(ADAPTER / "dsh-dev")))
dev = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(dev)


class TestNativeCompose:
    @pytest.mark.parametrize('project_workspace', [False, True])
    def test_native_home_mounts_only_declared_assets_and_task_workspace(self, project_workspace):
        template = (ADAPTER / 'verification.compose.yaml').read_text()
        bundle = '/var/lib/dsh/profiles/web/harness-bundle'
        rendered = dev.render_compose(template, mode='verification', name='native', project='dsh-dev-native',
                                      port=3081, project_workspace=project_workspace, native_task='/example/project',
                                      native_home={'mounts': [{'source': '/source/bundle', 'target': bundle}]})
        compose = yaml.safe_load(rendered)['services']
        service = compose['dsh']
        assert 'DSH_NATIVE_HARNESS_HOME=1' in compose['home-init']['environment']
        mounts = {item['target']: item for item in service['volumes']}
        assert mounts[bundle]['read_only']
        assert not {'/opt/dsh-managed', '/opt/dsh-presets', '/work/harness/workspace'} & mounts.keys()
        target = '/work/project' if project_workspace else '/work/task'
        assert service['working_dir'] == target
        assert mounts[target]['read_only'] is not project_workspace
        assert not any('DSH_MANAGED_PATCH' in argument for argument in service['command'])

    def test_deleted_instance_can_reuse_home_and_asset_cache(self):
        with TemporaryDirectory() as directory:
            target = Path(directory)
            home = target / "dsh-home"
            home.mkdir()
            session = home / "session.json"
            session.write_text('{"session":"preserved"}')
            cache = target / "asset-file-cache.json"
            cache.write_text('{"files":[]}')
            (target / "instance.json").write_text('{}')
            (target / "compose.yaml").write_text('services: {}')
            manifest = {"home_directory": str(home), "project": "dsh-dev-native"}
            with mock.patch.object(dev, "instance_dir", return_value=target), \
                 mock.patch.object(dev.InstanceRegistry, "postgres", False), \
                 mock.patch.object(dev, "require_docker_registration"), \
                 mock.patch.object(dev, "project_containers", return_value=[]):
                assert (dev.delete_instance("native", manifest)["deleted"])
                assert (dev.existing_instance("native")) is None
                assert (session.read_text()) == ('{"session":"preserved"}')
                assert (cache.read_text()) == ('{"files":[]}')
                (target / "unknown-registration").touch()
                with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
                    dev.existing_instance("native")

    @pytest.mark.parametrize('case_index_1', range(2))
    def test_only_existing_workspace_environment_is_masked(self, case_index_1):
        template = (ADAPTER / 'verification.compose.yaml').read_text()
        for exists in (False, True):
            analysis = tuple((False, True))[case_index_1]
            rendered = dev.render_compose(template, mode='verification', name='native', project='dsh-dev-native', port=3081, workspace_env=exists, analysis_workspace=analysis)
            compose = yaml.safe_load(rendered)
            mounts = compose['services']['dsh']['volumes']
            targets = [mount.get('target') for mount in mounts if isinstance(mount, dict)]
            assert ('/work/harness/workspace/.env' in targets) == (exists and (not analysis))
            assert '/var/lib/dsh/.env' in targets
            assert 'HOME=/var/lib/dsh' in compose['services']['dsh']['environment']
