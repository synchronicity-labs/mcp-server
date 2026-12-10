"""Render and deploy an explicitly selected MCP release; never change public DNS."""
import argparse
from datetime import datetime, timezone
import json
import hashlib
import os
from pathlib import Path
import re
import subprocess
import tempfile
from urllib.parse import urlparse

import yaml

ROOT = Path(__file__).resolve().parents[2]
GITHUB_REPO = 'synchronicity-labs/mcp-server'
REPO = f'https://github.com/{GITHUB_REPO}.git'
IMAGE = '428519446578.dkr.ecr.us-east-1.amazonaws.com/sync-product/mcp-server'
NAMESPACE = 'sync-api'
CLUSTERS = {'dev': 'sync-eks-dev-blue', 'production': 'sync-eks-prod',
            'production-usw1': 'sync-eks-prod-usw1'}
CHECKS = ('chatgpt', 'refresh', 'uploads', 'isolation', 'rollout', 'pod_loss',
          'no_paid_replay', 'resources', 'memory')


def require(condition, message):
    if not condition:
        raise ValueError(message)


def run(*args):
    return subprocess.check_output(args, text=True, cwd=ROOT).strip()


def sha(value):
    require(bool(re.fullmatch('[0-9a-f]{40}', value)), 'Use a full lowercase commit SHA')
    return value


def https_url(value):
    url = urlparse(value)
    require(url.scheme == 'https' and url.hostname and not url.username and not url.password,
            'An HTTPS evidence URL without credentials is required')
    return value


def delivery_fingerprint(manifest_root=ROOT):
    files = [(manifest_root, path) for path in sorted((manifest_root / 'infra/k8s').rglob('*.yaml'))]
    files.extend((ROOT, ROOT / name) for name in (
        'scripts/eks/release.py', 'scripts/eks/requirements.txt',
        '.github/workflows/eks-image.yml', '.github/workflows/eks-deploy.yml',
    ))
    digest = hashlib.sha256()
    for root, path in files:
        digest.update(str(path.relative_to(root)).encode() + b'\0' + path.read_bytes() + b'\0')
    return digest.hexdigest()


def validate_acceptance(record, source, digest, manifest_root):
    require(record['delivery_sha256'] == delivery_fingerprint(manifest_root),
            'Delivery configuration changed since dev acceptance')
    require(record['source_sha'] == source and record['image_digest'] == digest,
            'Acceptance must cover the selected image and source')
    require(all(record['checks'].get(k) == 'passed' for k in CHECKS),
            'All real-client acceptance checks must pass')
    start = datetime.fromisoformat(record['soak_started_at'].replace('Z', '+00:00'))
    end = datetime.fromisoformat(record['soak_finished_at'].replace('Z', '+00:00'))
    require(start.tzinfo and end.tzinfo, 'Soak timestamps must include timezone')
    require((end - start).total_seconds() >= 86400 and end <= datetime.now(timezone.utc),
            'A completed 24-hour dev soak is required')
    require(bool(record['reviewed_by'].strip()), 'Acceptance reviewer is required')
    https_url(record['evidence_url'])


def application(env, source, digest, revision, readiness, *, host='', acceptance=None,
                target_group='', certificate_arn='', manifest_root=ROOT):
    require(env in CLUSTERS, 'Unknown environment')
    sha(source)
    sha(revision)
    require(bool(re.fullmatch('sha256:[0-9a-f]{64}', digest)), 'Use an immutable SHA256 digest')
    https_url(readiness)
    if env == 'dev':
        require(bool(re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.dev\.sync-internal\.com', host)),
                'Only a dev staging hostname is allowed')
        require(not target_group and not certificate_arn, 'Dev creates its own ALB')
        edge = {'apiVersion': 'networking.k8s.io/v1', 'kind': 'Ingress',
                'metadata': {'name': 'sync-mcp', 'annotations': {
                    'external-dns.alpha.kubernetes.io/hostname': host}},
                'spec': {'tls': [{'hosts': [host]}], 'rules': [{'host': host, 'http': {'paths': [
                    {'path': '/', 'pathType': 'Prefix', 'backend': {
                        'service': {'name': 'sync-mcp', 'port': {'number': 80}}}}]}}]}}
    else:
        require(not host, 'Production hostnames are managed outside the application')
        require(acceptance is not None, 'Production staging requires recorded dev acceptance')
        validate_acceptance(acceptance, source, digest, manifest_root)
    if env == 'production':
        require(not target_group, 'East creates its own target group')
        require(bool(re.fullmatch(
            r'arn:aws:acm:us-east-1:428519446578:certificate/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}',
            certificate_arn)), 'East requires a Product ACM certificate ARN in us-east-1')
        edge = {'apiVersion': 'v1', 'kind': 'Service',
                'metadata': {'name': 'sync-mcp-origin', 'annotations': {
                    'service.beta.kubernetes.io/aws-load-balancer-ssl-cert': certificate_arn}}}
    elif env == 'production-usw1':
        require(not certificate_arn, 'West uses its provisioned HTTPS listener')
        require(bool(re.fullmatch(
            r'arn:aws:elasticloadbalancing:us-west-1:428519446578:targetgroup/[A-Za-z0-9-]+/[0-9a-f]{16}',
            target_group)), 'Production target group must match the selected region and account')
        edge = {'apiVersion': 'elbv2.k8s.aws/v1beta1', 'kind': 'TargetGroupBinding',
                'metadata': {'name': 'sync-mcp'}, 'spec': {'targetGroupARN': target_group}}
    env_values = {
        'GIT_SHA': source,
        'MCP_ISSUER_URL': f'https://{host}' if env == 'dev' else 'https://mcp.sync.so',
        'SYNC_BASE_URL': 'https://dev-api.sync.so' if env == 'dev' else 'https://api.sync.so',
    }
    deployment = {'apiVersion': 'apps/v1', 'kind': 'Deployment', 'metadata': {'name': 'sync-mcp'},
                  'spec': {'template': {'spec': {'containers': [{'name': 'mcp', 'env': [
                      {'name': key, 'value': value} for key, value in env_values.items()]}]}}}}
    kustomize = {'images': [f'MCP_IMAGE={IMAGE}@{digest}'],
                'patches': [{'patch': yaml.safe_dump(resource, sort_keys=False)}
                            for resource in [deployment, edge]]}
    path = f'infra/k8s/overlays/{env}'
    return {'apiVersion': 'argoproj.io/v1alpha1', 'kind': 'Application',
            'metadata': {'name': f'sync-mcp-{env}', 'namespace': 'argocd',
                         'annotations': {'sync.so/readiness': readiness, 'sync.so/source-sha': source}},
            'spec': {'project': 'default', 'source': {'repoURL': REPO, 'path': path,
                     'targetRevision': revision, 'kustomize': kustomize},
                     'destination': {'name': CLUSTERS[env], 'namespace': NAMESPACE},
                     'syncPolicy': {'syncOptions': ['FailOnSharedResource=true']}}}


def render(app, manifest_root):
    source = app['spec']['source']
    # Render the same Kustomize input Argo will receive, without editing tracked files.
    cache = manifest_root / '.cache'
    cache.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=cache) as temp:
        directory = Path(temp)
        customization = {'apiVersion': 'kustomize.config.k8s.io/v1beta1', 'kind': 'Kustomization',
                         'resources': [os.path.relpath(manifest_root / source['path'], directory)],
                         **source['kustomize']}
        # Argo's image override shorthand is translated by its Kustomize adapter.
        image = source['kustomize']['images'][0].split('=', 1)[1]
        name, digest = image.split('@', 1)
        customization['images'] = [{'name': 'MCP_IMAGE', 'newName': name, 'digest': digest}]
        (directory / 'kustomization.yaml').write_text(yaml.safe_dump(customization))
        rendered = run('kubectl', 'kustomize', str(directory))
        resources = [resource for resource in yaml.safe_load_all(rendered) if resource]
        require(resources and all(resource.get('metadata', {}).get('namespace') == NAMESPACE
                                  for resource in resources),
                'Selected MCP manifests must deploy in the sync-api namespace')
        return rendered


def validate_environment(environment):
    name = 'eks-production' if environment != 'dev' else 'eks-dev'
    repository = 'repos/synchronicity-labs/mcp-server'
    settings = json.loads(run('gh', 'api', f'{repository}/environments/{name}'))
    rules = [x for x in settings.get('protection_rules', []) if x['type'] == 'required_reviewers']
    require(any(x.get('reviewers') for x in rules), 'GitHub environment needs required reviewers')
    if environment != 'dev':
        require(all(x.get('prevent_self_review') for x in rules), 'Production must prevent self-review')
    policy = settings.get('deployment_branch_policy') or {}
    require(policy.get('custom_branch_policies') and not policy.get('protected_branches'),
            'GitHub environment must explicitly allow only main')
    branches = json.loads(run('gh', 'api', f'{repository}/environments/{name}/deployment-branch-policies'))
    policies = branches.get('branch_policies', [])
    require(len(policies) == 1 and policies[0]['name'] == 'main' and
            policies[0].get('type', 'branch') == 'branch', 'Environment allows a non-main ref')


def validate_image(source, digest, build_run):
    require(bool(re.fullmatch(r'[1-9][0-9]*', build_run or '')), 'Use a GitHub image build run ID')
    build = json.loads(run('gh', 'api', f'repos/{GITHUB_REPO}/actions/runs/{build_run}'))
    require(str(build.get('id')) == build_run and
            build.get('path', '').partition('@')[0] == '.github/workflows/eks-image.yml' and
            (build.get('head_repository') or {}).get('full_name') == GITHUB_REPO and
            build.get('head_branch') == 'main' and build.get('event') == 'workflow_dispatch' and
            build.get('status') == 'completed' and build.get('conclusion') == 'success',
            'Use a successful MCP EKS image run from main in this repository')
    attempt = build.get('run_attempt')
    require(type(attempt) is int and attempt > 0, 'Invalid image build attempt')
    artifact = f'mcp-eks-image-{source}-{attempt}'
    tag = f'sha-{source}-{build_run}-{attempt}'
    with tempfile.TemporaryDirectory() as directory:
        run('gh', 'run', 'download', build_run, '--repo', GITHUB_REPO,
            '--name', artifact, '--dir', directory)
        receipt = json.loads((Path(directory) / 'image-receipt.json').read_text())
    require(isinstance(receipt, dict) and receipt.get('source_sha') == source and
            receipt.get('image') == IMAGE + '@' + digest and receipt.get('image_tag') == tag,
            'Build receipt does not match the selected source, digest and image tag')
    response = json.loads(run('aws', 'ecr', 'describe-repositories', '--region', 'us-east-1',
                              '--repository-names', 'sync-product/mcp-server'))
    require(response['repositories'][0]['repositoryUri'] == IMAGE, 'Registry account or repository mismatch')
    image = json.loads(run('aws', 'ecr', 'describe-images', '--region', 'us-east-1',
                          '--repository-name', 'sync-product/mcp-server', '--image-ids',
                          f'imageTag={tag}'))
    require(image['imageDetails'][0]['imageDigest'] == digest, 'Digest does not match the published image tag')
    return {**receipt, 'build_run_id': build_run, 'build_run_attempt': attempt}


def validate_target_group(arn):
    region = arn.split(':')[3]
    response = json.loads(run('aws', 'elbv2', 'describe-target-groups', '--region', region,
                              '--target-group-arns', arn))
    groups = response['TargetGroups']
    require(len(groups) == 1 and groups[0]['TargetGroupArn'] == arn and
            groups[0]['TargetType'] == 'ip' and groups[0]['Protocol'] == 'HTTP' and
            groups[0].get('HealthCheckPath') == '/health',
            'Use the provisioned MCP IP target group with HTTP and /health')

def deploy(app, output, manifest_root=ROOT):
    name = app['metadata']['name']
    # A scoped Argo token must permit list/read/create/update/sync only for these MCP apps.
    existing = json.loads(run('argocd', 'app', 'list', '-o', 'json'))
    previous = next((x for x in existing if x['metadata']['name'] == name), None)
    if previous:
        spec = previous['spec']
        require(spec['destination'] == app['spec']['destination'] and
                spec.get('source', {}).get('repoURL') == REPO and not spec.get('sources') and
                spec['project'] == 'default' and
                'automated' not in spec.get('syncPolicy', {}),
                'Existing Argo app has unexpected ownership or automated sync')
        (output / 'previous-application.json').write_text(json.dumps(previous, indent=2))
    filename = output / 'application.yaml'
    run('argocd', 'app', 'create', '--file', str(filename), '--upsert')
    run('argocd', 'app', 'sync', name, '--prune', '--revision', app['spec']['source']['targetRevision'], '--timeout', '600')
    run('argocd', 'app', 'wait', name, '--health', '--sync', '--operation', '--timeout', '600')
    current = json.loads(run('argocd', 'app', 'get', name, '--refresh', '-o', 'json'))
    require(current['status']['sync']['revision'] == app['spec']['source']['targetRevision'],
            'Argo revision changed during deployment')
    require(current['spec']['source'] == app['spec']['source'], 'Argo source changed during deployment')
    expected_image = app['spec']['source']['kustomize']['images'][0].split('=', 1)[1]
    require(current['status'].get('summary', {}).get('images') == [expected_image],
            'Argo runtime image summary does not match the selected digest')
    (output / 'release-receipt.json').write_text(json.dumps({
        'application': app, 'completed_at': datetime.now(timezone.utc).isoformat(),
        'delivery_sha256': delivery_fingerprint(manifest_root), 'status': current['status']}, indent=2))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['render', 'deploy'])
    parser.add_argument('--environment', required=True, choices=CLUSTERS)
    parser.add_argument('--source', required=True)
    parser.add_argument('--digest', required=True)
    parser.add_argument('--build-run')
    parser.add_argument('--revision', required=True)
    parser.add_argument('--manifest-root', type=Path, default=ROOT)
    parser.add_argument('--host', default='')
    parser.add_argument('--readiness', required=True)
    parser.add_argument('--acceptance', type=Path)
    parser.add_argument('--target-group', default='')
    parser.add_argument('--certificate-arn', default='')
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    manifest_root = args.manifest_root.resolve()
    acceptance = json.loads(args.acceptance.read_text()) if args.acceptance else None
    app = application(args.environment, args.source, args.digest, args.revision,
                      args.readiness, host=args.host, acceptance=acceptance, target_group=args.target_group,
                      certificate_arn=args.certificate_arn, manifest_root=manifest_root)
    if args.action == 'deploy':
        require(os.environ.get('GITHUB_REF') == 'refs/heads/main', 'Deploy only from the main workflow')
        require(os.environ.get('GITHUB_REPOSITORY') == GITHUB_REPO, 'Wrong repository')
        trusted_revision = sha(os.environ.get('GITHUB_SHA', ''))
        require(run('git', 'rev-parse', 'HEAD') == trusted_revision, 'Checkout must match the workflow revision')
        require(run('git', '-C', str(manifest_root), 'rev-parse', 'HEAD') == args.revision,
                'Manifest checkout must match the selected revision')
        for commit in [args.source, args.revision]:
            run('git', 'merge-base', '--is-ancestor', commit, trusted_revision)
        validate_environment(args.environment)
        image_receipt = validate_image(args.source, args.digest, args.build_run)
        if args.environment == 'production-usw1':
            validate_target_group(args.target_group)
    args.output.mkdir(parents=True, exist_ok=True)
    (args.output / 'application.yaml').write_text(yaml.safe_dump(app, sort_keys=False))
    (args.output / 'rendered.yaml').write_text(render(app, manifest_root))
    if args.action == 'deploy':
        (args.output / 'verified-image-receipt.json').write_text(json.dumps(image_receipt, indent=2) + '\n')
        deploy(app, args.output, manifest_root)
    print(f'{args.action}: {app["metadata"]["name"]}; public DNS unchanged')


if __name__ == '__main__':
    main()
