from copy import deepcopy
from datetime import datetime, timedelta, timezone
import json
import shutil
import subprocess
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import yaml
import release

SOURCE = 'a' * 40
REVISION = 'b' * 40
DIGEST = 'sha256:' + 'c' * 64
BUILD_RUN = '1234'
BUILD_ATTEMPT = 2
IMAGE_TAG = f'sha-{SOURCE}-{BUILD_RUN}-{BUILD_ATTEMPT}'


def acceptance():
    end = datetime.now(timezone.utc) - timedelta(minutes=1)
    return {'source_sha': SOURCE, 'image_digest': DIGEST,
            'delivery_sha256': release.delivery_fingerprint(),
            'checks': dict.fromkeys(release.CHECKS, 'passed'),
            'soak_started_at': (end - timedelta(hours=24)).isoformat(),
            'soak_finished_at': end.isoformat(), 'reviewed_by': 'fixture reviewer',
            'evidence_url': 'https://example.com/acceptance'}


def target_group(region):
    return f'arn:aws:elasticloadbalancing:{region}:428519446578:targetgroup/mcp-test/0123456789abcdef'


def app(env='dev', **kwargs):
    if env == 'dev':
        kwargs.setdefault('host', 'mcp.dev.sync-internal.com')
    else:
        kwargs.setdefault('target_group', target_group(
            'us-west-1' if env == 'production-usw1' else 'us-east-1'))
    return release.application(env, SOURCE, DIGEST, REVISION, 'https://example.com/readiness', **kwargs)


class ReleaseTests(unittest.TestCase):
    def test_release_cli_renders_available_replicas_in_shared_namespace(self):
        for env, cluster in release.CLUSTERS.items():
            with self.subTest(env=env):
                with tempfile.TemporaryDirectory() as temp:
                    output = Path(temp)
                    command = [sys.executable, str(release.ROOT / 'scripts/eks/release.py'), 'render',
                               '--environment', env, '--source', SOURCE, '--digest', DIGEST,
                               '--revision', REVISION, '--readiness', 'https://example.com/readiness',
                               '--output', temp]
                    if env == 'dev':
                        command += ['--host', 'mcp.dev.sync-internal.com']
                    else:
                        evidence = output / 'acceptance.json'
                        evidence.write_text(json.dumps(acceptance()))
                        region = 'us-west-1' if env == 'production-usw1' else 'us-east-1'
                        command += ['--target-group', target_group(region), '--acceptance', str(evidence)]
                    result = subprocess.run(command, text=True, capture_output=True)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    application = yaml.safe_load((output / 'application.yaml').read_text())
                    docs = list(yaml.safe_load_all((output / 'rendered.yaml').read_text()))
                deployment = next(x for x in docs if x['kind'] == 'Deployment')
                container = deployment['spec']['template']['spec']['containers'][0]
                variables = {x['name']: x.get('value') for x in container['env']}
                self.assertEqual(container['image'], release.IMAGE + '@' + DIGEST)
                maximum_upload_bytes = int(variables['MCP_UPLOAD_MAX_BYTES']) * int(variables['MCP_UPLOAD_CONCURRENCY'])
                tmp = next(v for v in deployment['spec']['template']['spec']['volumes'] if v['name'] == 'tmp')['emptyDir']
                self.assertGreater(int(tmp['sizeLimit'].removesuffix('Gi')) * 1024 ** 3, maximum_upload_bytes)
                self.assertEqual(container['resources']['requests']['ephemeral-storage'], tmp['sizeLimit'])
                self.assertEqual(deployment['spec']['replicas'], 2)
                self.assertEqual(deployment['spec']['strategy'], {
                    'type': 'RollingUpdate', 'rollingUpdate': {'maxSurge': 1, 'maxUnavailable': 0},
                })
                selector = deployment['spec']['selector']['matchLabels']
                budget = next(x for x in docs if x['kind'] == 'PodDisruptionBudget')
                self.assertEqual(budget['spec'], {
                    'minAvailable': 1, 'selector': {'matchLabels': selector},
                })
                peer = next(x for x in docs if x['metadata']['name'] == 'sync-mcp-peers')
                self.assertEqual(peer['kind'], 'Service')
                self.assertEqual(peer['spec']['clusterIP'], 'None')
                self.assertTrue(peer['spec']['publishNotReadyAddresses'])
                self.assertEqual(peer['spec']['selector'], selector)
                self.assertEqual(variables['MCP_REPLICA_SERVICE'],
                                 'sync-mcp-peers.sync-api.svc.cluster.local')
                self.assertEqual(peer['spec']['ports'][0]['port'], int(variables['MCP_REPLICA_PORT']))
                self.assertEqual(variables['GIT_SHA'], SOURCE)
                self.assertEqual(variables['SYNC_BASE_URL'], 'https://dev-api.sync.so' if env == 'dev' else 'https://api.sync.so')
                self.assertEqual(variables['MCP_ISSUER_URL'], 'https://mcp.dev.sync-internal.com' if env == 'dev' else 'https://mcp.sync.so')
                self.assertEqual(container['command'], ['node', 'scripts/run-with-doppler.mjs'])
                self.assertNotIn('envFrom', container)
                self.assertEqual([x for x in container['env'] if 'valueFrom' in x], [
                    {'name': 'DOPPLER_TOKEN', 'valueFrom': {
                        'secretKeyRef': {'name': 'sync-mcp-config', 'key': 'DOPPLER_TOKEN'}}},
                    {'name': 'MCP_REPLICA_IP', 'valueFrom': {'fieldRef': {'fieldPath': 'status.podIP'}}},
                ])
                self.assertTrue(all(x['metadata']['namespace'] == 'sync-api' for x in docs))
                self.assertFalse(any(x['kind'] in ('Namespace', 'Secret') for x in docs))
                if env == 'dev':
                    ingress = next(x for x in docs if x['kind'] == 'Ingress')
                    self.assertEqual(ingress['metadata']['annotations']['external-dns.alpha.kubernetes.io/hostname'], 'mcp.dev.sync-internal.com')
                    self.assertFalse(any(x['kind'] == 'TargetGroupBinding' for x in docs))
                else:
                    binding = next(x for x in docs if x['kind'] == 'TargetGroupBinding')
                    self.assertEqual(binding['spec'], {
                        'targetGroupARN': target_group('us-west-1' if env == 'production-usw1' else 'us-east-1'),
                        'serviceRef': {'name': 'sync-mcp', 'port': 80}, 'targetType': 'ip',
                    })
                    self.assertFalse(any(x['kind'] == 'Ingress' or
                                         x['spec'].get('type') == 'LoadBalancer' for x in docs if 'spec' in x))
                self.assertEqual(application['spec']['destination']['name'], cluster)
                self.assertEqual(application['spec']['destination']['namespace'], 'sync-api')
                self.assertNotIn('automated', application['spec']['syncPolicy'])

    def test_production_requires_a_regional_target_group_and_no_hostname(self):
        for arn in ['', target_group('us-east-1'),
                    target_group('us-west-1').replace('428519446578', '111111111111')]:
            with self.subTest(arn=arn), self.assertRaisesRegex(ValueError, 'target group'):
                app('production-usw1', target_group=arn, acceptance=acceptance())
        with self.assertRaisesRegex(ValueError, 'hostnames are managed outside'):
            app('production-usw1', host='mcp.prod.sync-internal.com', acceptance=acceptance())

    def test_target_group_must_use_ip_targets_and_mcp_health_check(self):
        arn = target_group('us-east-1')
        group = {'TargetGroupArn': arn, 'TargetType': 'ip', 'Protocol': 'HTTP', 'HealthCheckPath': '/health'}
        with patch('release.run', return_value=json.dumps({'TargetGroups': [group]})) as command:
            release.validate_target_group(arn)
            command.assert_called_once_with('aws', 'elbv2', 'describe-target-groups',
                                            '--region', 'us-east-1', '--target-group-arns', arn)
        for key, value in [('TargetType', 'instance'), ('Protocol', 'TCP'), ('HealthCheckPath', '/')]:
            with patch('release.run', return_value=json.dumps({'TargetGroups': [{**group, key: value}]})):
                with self.assertRaisesRegex(ValueError, 'target group'):
                    release.validate_target_group(arn)

    def test_prod_refuses_missing_or_stale_acceptance(self):
        with self.assertRaises(ValueError):
            app('production')
        for field, value in [('source_sha', 'd' * 40), ('image_digest', 'sha256:' + 'e' * 64),
                             ('reviewed_by', ''),
                             ('delivery_sha256', '0' * 64),
                             ('soak_started_at', datetime.now(timezone.utc).isoformat())]:
            with self.subTest(field=field):
                record = acceptance()
                record[field] = value
                with self.assertRaises(ValueError):
                    app('production', acceptance=record)
        for check in release.CHECKS:
            record = acceptance()
            record['checks'][check] = 'pending'
            with self.assertRaises(ValueError):
                app('production', acceptance=record)

    def test_refuses_public_host_wrong_environment_and_non_digest_image(self):
        for host in ['mcp.sync.so', 'mcp.prod.sync-internal.com', 'bad.dev.sync-internal.com.evil.test']:
            with self.assertRaises(ValueError):
                release.application('dev', SOURCE, DIGEST, REVISION, 'https://example.com', host=host)
        with self.assertRaises(ValueError):
            release.application('dev', SOURCE, 'latest', REVISION, 'https://example.com', host='mcp.dev.sync-internal.com')

    def test_registry_uses_trusted_image_receipt_and_exact_digest_with_mutable_tags(self):
        build = {'id': int(BUILD_RUN), 'path': '.github/workflows/eks-image.yml@refs/heads/main',
                 'head_repository': {'full_name': release.GITHUB_REPO}, 'head_branch': 'main',
                 'event': 'workflow_dispatch', 'status': 'completed', 'conclusion': 'success',
                 'run_attempt': BUILD_ATTEMPT}
        receipt = {'source_sha': SOURCE, 'image': release.IMAGE + '@' + DIGEST,
                   'image_tag': IMAGE_TAG}
        repository = {'repositories': [
            {'imageTagMutability': 'MUTABLE', 'repositoryUri': release.IMAGE},
        ]}
        image = {'imageDetails': [{'imageDigest': DIGEST}]}

        def command(*args):
            if args[:2] == ('gh', 'api'):
                self.assertEqual(args[2], f'repos/{release.GITHUB_REPO}/actions/runs/{BUILD_RUN}')
                return json.dumps(build)
            if args[:3] == ('gh', 'run', 'download'):
                self.assertEqual(args[3:-1], (BUILD_RUN, '--repo', release.GITHUB_REPO,
                                              '--name', f'mcp-eks-image-{SOURCE}-{BUILD_ATTEMPT}',
                                              '--dir'))
                (Path(args[-1]) / 'image-receipt.json').write_text(json.dumps(receipt))
                return ''
            if args[:3] == ('aws', 'ecr', 'describe-repositories'):
                return json.dumps(repository)
            self.assertEqual(args[:3], ('aws', 'ecr', 'describe-images'))
            self.assertIn(f'imageTag={IMAGE_TAG}', args)
            return json.dumps(image)

        with patch('release.run', side_effect=command):
            self.assertEqual(release.validate_image(SOURCE, DIGEST, BUILD_RUN), {
                **receipt, 'build_run_id': BUILD_RUN, 'build_run_attempt': BUILD_ATTEMPT,
            })
            for mapping, field, value in [
                (build, 'path', '.github/workflows/verify.yml'),
                (build, 'head_repository', {'full_name': 'another/mcp-server'}),
                (build, 'head_branch', 'dev'),
                (build, 'event', 'pull_request'),
                (build, 'status', 'in_progress'),
                (build, 'conclusion', 'failure'),
                (receipt, 'source_sha', 'd' * 40),
                (receipt, 'image', release.IMAGE + '@sha256:' + 'e' * 64),
                (receipt, 'image_tag', f'sha-{SOURCE}-{BUILD_RUN}-1'),
                (repository['repositories'][0], 'repositoryUri', 'other-account/repository'),
                (image['imageDetails'][0], 'imageDigest', 'sha256:' + 'e' * 64),
            ]:
                with self.subTest(field=field, value=value), patch.dict(mapping, {field: value}):
                    with self.assertRaises(ValueError):
                        release.validate_image(SOURCE, DIGEST, BUILD_RUN)
            for run_id in ('', 'refs/heads/main', '--all'):
                with self.subTest(run_id=run_id), self.assertRaisesRegex(ValueError, 'run ID'):
                    release.validate_image(SOURCE, DIGEST, run_id)

    def test_selected_manifest_tree_does_not_supply_release_tooling(self):
        with tempfile.TemporaryDirectory() as directory:
            selected = Path(directory)
            shutil.copytree(release.ROOT / 'infra/k8s', selected / 'infra/k8s')
            old_tool = selected / 'scripts/eks/release.py'
            old_tool.parent.mkdir(parents=True)
            old_tool.write_text('raise RuntimeError("old release tool")\n')

            self.assertEqual(release.delivery_fingerprint(selected), release.delivery_fingerprint())
            deploy_manifest = selected / 'infra/k8s/base/deployment.yaml'
            deploy_manifest.write_text(deploy_manifest.read_text().replace('replicas: 2', 'replicas: 3'))
            result = release.render(app(), selected)
            deployment = next(x for x in yaml.safe_load_all(result) if x['kind'] == 'Deployment')
            self.assertEqual(deployment['spec']['replicas'], 3)
            with self.assertRaisesRegex(ValueError, 'Delivery configuration changed'):
                release.validate_acceptance(acceptance(), SOURCE, DIGEST, selected)
            dev_overlay = selected / 'infra/k8s/overlays/dev/kustomization.yaml'
            dev_overlay.write_text(dev_overlay.read_text().replace('namespace: sync-api', 'namespace: sync-mcp'))
            with self.assertRaisesRegex(ValueError, 'must deploy in the sync-api namespace'):
                release.render(app(), selected)

    def test_deployment_prunes_retired_resources_and_writes_receipt(self):
        previous = app()
        previous['spec']['source']['path'] = 'previous-manifests'
        selected = app()
        synced = False
        def command(*args):
            nonlocal synced
            if args[:3] == ('argocd', 'app', 'list'):
                return json.dumps([previous])
            if args[:3] == ('argocd', 'app', 'sync'):
                synced = '--prune' in args
            if args[:3] == ('argocd', 'app', 'wait'):
                self.assertTrue(synced, 'Retired resources remain OutOfSync without pruning')
            if args[:3] == ('argocd', 'app', 'get'):
                return json.dumps({'spec': selected['spec'], 'status': {
                    'sync': {'revision': REVISION},
                    'summary': {'images': [release.IMAGE + '@' + DIGEST]}}})
            return ''
        with tempfile.TemporaryDirectory() as temp, patch('release.run', side_effect=command):
            release.deploy(selected, Path(temp))
            receipt = json.loads((Path(temp) / 'release-receipt.json').read_text())
            self.assertEqual(receipt['application'], selected)

    def test_deploy_refuses_existing_app_owned_by_other_repository(self):
        existing = deepcopy(app())
        existing['spec']['source']['repoURL'] = 'https://example.com/other.git'
        with tempfile.TemporaryDirectory() as temp, patch('release.run', return_value=json.dumps([existing])) as command:
            with self.assertRaises(ValueError):
                release.deploy(app(), Path(temp))
            self.assertEqual(command.call_count, 1)

class EnvironmentTests(unittest.TestCase):
    def test_requires_reviewers_main_only_and_production_self_review_protection(self):
        settings = {'protection_rules': [{'type': 'required_reviewers', 'reviewers': [{'id': 1}],
                                         'prevent_self_review': True}],
                    'deployment_branch_policy': {'custom_branch_policies': True, 'protected_branches': False}}
        branches = {'branch_policies': [{'name': 'main', 'type': 'branch'}]}
        with patch('release.run', side_effect=[json.dumps(settings), json.dumps(branches)]):
            release.validate_environment('production')
        for changed in [{}, {**settings, 'protection_rules': []},
                        {**settings, 'protection_rules': [{'type': 'required_reviewers', 'reviewers': [{'id': 1}]}]}]:
            with patch('release.run', return_value=json.dumps(changed)):
                with self.assertRaises(ValueError):
                    release.validate_environment('production')
        branches['branch_policies'].append({'name': '*', 'type': 'tag'})
        with patch('release.run', side_effect=[json.dumps(settings), json.dumps(branches)]):
            with self.assertRaises(ValueError):
                release.validate_environment('dev')


if __name__ == '__main__':
    unittest.main()
