import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import yaml

import release
from test_release import DIGEST, EAST_CERTIFICATE, REVISION, SOURCE, acceptance, target_group


class ManifestTests(unittest.TestCase):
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
                        command += ['--acceptance', str(evidence)]
                        if env == 'production':
                            command += ['--certificate-arn', EAST_CERTIFICATE]
                        else:
                            command += ['--target-group', target_group('us-west-1')]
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
                origins = [x for x in docs if x['kind'] == 'Service' and x['spec'].get('type') == 'LoadBalancer']
                if env == 'dev':
                    ingress = next(x for x in docs if x['kind'] == 'Ingress')
                    self.assertEqual(ingress['metadata']['annotations']['external-dns.alpha.kubernetes.io/hostname'], 'mcp.dev.sync-internal.com')
                    self.assertFalse(any(x['kind'] == 'TargetGroupBinding' for x in docs))
                    self.assertEqual(origins, [])
                elif env == 'production':
                    self.assertFalse(any(x['kind'] in ('Ingress', 'TargetGroupBinding') for x in docs))
                    self.assertEqual(len(origins), 1)
                    origin = origins[0]
                    self.assertEqual(origin['metadata']['name'], 'sync-mcp-origin')
                    self.assertEqual(origin['spec']['selector'], selector)
                    self.assertEqual(origin['spec']['ports'], [
                        {'name': 'https', 'port': 443, 'targetPort': 'http', 'protocol': 'TCP'},
                    ])
                    self.assertFalse(origin['spec']['allocateLoadBalancerNodePorts'])
                    self.assertEqual(len(origin['spec']['loadBalancerSourceRanges']), 15)
                    self.assertNotIn('0.0.0.0/0', origin['spec']['loadBalancerSourceRanges'])
                    annotations = origin['metadata']['annotations']
                    self.assertEqual(annotations['external-dns.alpha.kubernetes.io/controller'], 'terraform')
                    self.assertNotIn('external-dns.alpha.kubernetes.io/hostname', annotations)
                    for key, value in {
                        'type': 'external', 'nlb-target-type': 'ip', 'scheme': 'internet-facing',
                        'ssl-cert': EAST_CERTIFICATE, 'ssl-ports': '443',
                        'ssl-negotiation-policy': 'ELBSecurityPolicy-TLS13-1-2-2021-06',
                        'healthcheck-protocol': 'HTTP', 'healthcheck-path': '/health',
                    }.items():
                        self.assertEqual(annotations[f'service.beta.kubernetes.io/aws-load-balancer-{key}'], value)
                    attributes = annotations['service.beta.kubernetes.io/aws-load-balancer-target-group-attributes']
                    self.assertEqual(set(attributes.split(',')), {
                        'deregistration_delay.timeout_seconds=60',
                        'load_balancing.cross_zone.enabled=true',
                        'preserve_client_ip.enabled=true',
                    })
                else:
                    binding = next(x for x in docs if x['kind'] == 'TargetGroupBinding')
                    self.assertEqual(binding['spec'], {
                        'targetGroupARN': target_group('us-west-1'),
                        'serviceRef': {'name': 'sync-mcp', 'port': 80}, 'targetType': 'ip',
                    })
                    self.assertFalse(any(x['kind'] == 'Ingress' for x in docs))
                    self.assertEqual(origins, [])
                self.assertEqual(application['spec']['destination']['name'], cluster)
                self.assertEqual(application['spec']['destination']['namespace'], 'sync-api')
                self.assertNotIn('automated', application['spec']['syncPolicy'])
