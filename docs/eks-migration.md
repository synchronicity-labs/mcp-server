# MCP migration to Product EKS

This change adds a manual staging workflow. Live dev acceptance, public cutover
and Porter retirement are separate operations.

Use Product AWS account `428519446578`, the existing `sync-api` namespace, and
these targets.

| Workflow environment | Cluster | AWS region |
| --- | --- | --- |
| `dev` | `sync-eks-dev-blue` | `us-east-1` |
| `production` | `sync-eks-prod` | `us-east-1` |
| `production-usw1` | `sync-eks-prod-usw1` | `us-west-1` |

Each target runs two MCP replicas with a rolling update, a PodDisruptionBudget
requiring one healthy replica during voluntary disruption, and a preference
for separate nodes. The [headless peer service](multi-replica.md) routes sessions
and upload grants to their owning pod within the cluster. Losing that pod still
requires a new session or grant. Stage East and West separately and use a single
public origin until cross-region recovery has its own acceptance.

## Prerequisites

| Component | Required configuration |
| --- | --- |
| Namespace | Confirm the existing `sync-api` namespace in each target. Argo owns only the MCP workload and its resources in that namespace, including its Services and non-privileged service account. Verify pod-to-pod TCP 3002 and cluster DNS for the internal headless peer Service. |
| Image delivery | Use the ECR repository `428519446578.dkr.ecr.us-east-1.amazonaws.com/sync-product/mcp-server`. Verify node pull access and use the existing scoped GitHub OIDC process for publication and delivery verification. Builds publish a unique tag per run attempt and deployments use the verified image digest. |
| GitHub environments | Configure `eks-dev` and `eks-production` to accept only `main` and require reviewers. Prevent self-review for production. Set `EKS_PUBLISH_ROLE_ARN` for the dev/image workflow and `EKS_READ_ROLE_ARN` for deployment. The read role needs ECR reads and target group discovery for West. Bind the OIDC trust to this repo and environment. |
| Argo | Use the private `argocd.ops.sync-internal.com` endpoint through the existing CI Tailscale identity (`TS_OAUTH_CLIENT_ID`, `TS_OAUTH_SECRET`, `tag:ci`). Verify the endpoint is reachable from the protected workflow. Use the existing scoped deployment credential mechanism for `ARGOCD_AUTH_TOKEN` and limit it to the MCP applications, intended destinations and repository. |
| Dev networking | Set `EKS_TEST_HOSTNAME` to the approved dev host under `dev.sync-internal.com`. The dev Ingress uses the ALB controller and ExternalDNS. |
| East networking | Argo deploys the `sync-mcp-origin` Service and the AWS Load Balancer Controller creates the NLB and its IP target group, following the Product API pattern. Set `EKS_CERTIFICATE_ARN` in `eks-production` to an issued ACM certificate in Product `us-east-1` covering `mcp.sync.so`. The Service terminates TLS on 443, checks `/health` on the pods and restricts public ingress to the same Cloudflare IPv4 ranges as the API. Cloudflare uses Full (strict) TLS and the hostname is managed separately. |
| West networking | Argo binds the Service to the existing Terraform-managed IP target group. Set `EKS_USW1_TARGET_GROUP_ARN` for the HTTP target group with `/health`, a 60-second drain and ALB-to-pod TCP 3002 access. The HTTPS listener uses a certificate covering `mcp.sync.so` in `us-west-1` with Cloudflare Full (strict) TLS and Cloudflare-only public ingress. |
| Runtime configuration | Provision `sync-mcp-config` with only `DOPPLER_TOKEN`, using a service token for the matching MCP Doppler configuration. The pod fetches its runtime configuration on startup, preserving deployment-owned settings. Match the active Porter OAuth, app, upload and telemetry settings privately. Verify DNS and HTTPS egress to Doppler, the Sync API, storage and required providers. |
| Observability | Verify MCP logs arrive in Better Stack and the workload is visible in Grafana/Container Insights. Test alert delivery for readiness, restarts/OOM, latency and HTTP errors. Review CPU, memory and ephemeral storage during the soak and verify that the EKS upload limits cover the supported production flow. |
| Readiness records | Set `EKS_READINESS_RECORD` in dev and production and `EKS_USW1_READINESS_RECORD` for West. Each record links to the reviewed evidence for the corresponding target. Include origin ownership, the East certificate ARN or West target group ARN, TLS/staging route, configuration and monitoring. The workflow checks the reference format and regional resource identifier. Operators verify the actual evidence and certificate hostname. |

For read-only discovery, use the exact Product kubeconfig and credentials.

```sh
python3 -m venv .cache/eks-python
.cache/eks-python/bin/python -m pip install -r scripts/eks/requirements.txt
.cache/eks-python/bin/python scripts/eks/preflight.py --environment dev --kubeconfig /path/to/kubeconfig
```

## Build, validate and stage

1. Merge the reviewed PR. The existing Porter release workflow still runs on
   merge to `main`. EKS workflows run only when dispatched from `main`.
2. Run **MCP EKS image** for the full source SHA. Save the successful workflow
   run ID, immutable index digest and image receipt. The build uses native amd64
   and arm64, checks the packaged UI, Doppler launcher and revision, and combines
   the verified architecture digests. To retry a partial build, rerun all jobs
   so both architecture results come from the same attempt.
3. Run **MCP EKS deployment** with environment `dev`, the accepted source and digest,
   the image build run ID, and the reviewed manifest SHA. Deployment verifies
   the receipt from the successful main-branch image run and checks that ECR
   still maps the recorded tag to that digest. The current main workflow verifies
   and renders the selected manifest, including when an operator selects an
   older reviewed manifest SHA that targets `sync-api`. Verify the exact pod image, TLS, readiness,
   configuration, upstream API and monitoring. Use an authenticated private
   ChatGPT connector at the dev host. Dev uses `dev-api.sync.so`.
4. Exercise login, token refresh, tool calls, uploads, and two-user isolation
   through both replicas. Confirm the replicas are on separate nodes, session and
   upload requests reach their owner through either pod, and the surviving replica
   keeps serving during a rollout or pod loss. Confirm clients can initialize a
   new session and obtain new upload grants when their owner is replaced. Never
   retry a paid call whose outcome is unknown. Soak for at least 24 hours and record
   resource use, restarts, memory and latency. Keep credentials and session
   identifiers out of logs and evidence.
5. Review and commit `deploy/eks-dev-acceptance.json` with the same immutable
   source, digest and delivery fingerprint reported by the dev deployment. Use
   this shape and fill the fields with real evidence.

   ```json
   {
     "source_sha": "<full source commit>",
     "image_digest": "sha256:<immutable digest>",
     "delivery_sha256": "<dev receipt fingerprint>",
     "checks": {
       "chatgpt": "passed",
       "refresh": "passed",
       "uploads": "passed",
       "isolation": "passed",
       "rollout": "passed",
       "pod_loss": "passed",
       "no_paid_replay": "passed",
       "resources": "passed",
       "memory": "passed"
     },
     "soak_started_at": "<UTC timestamp>",
     "soak_finished_at": "<UTC timestamp>",
     "reviewed_by": "<reviewer>",
     "evidence_url": "<HTTPS evidence URL>"
   }
   ```

6. Stage East and West with the same digest after dev acceptance. Changes to the
   delivery configuration invalidate the receipt. For East, select a manifest
   revision containing `sync-mcp-origin`. After sync, get the NLB hostname from
   that Service's load balancer status. Confirm the production hostname still
   serves from Porter and validate each staging origin
   through the agreed TLS and host-routing test path. Confirm authenticated
   requests, health and the exact revision; the public issuer stays
   `https://mcp.sync.so` and the upstream stays `https://api.sync.so`. Before
   switching, verify the intended Cloudflare path succeeds and direct access to
   the public origin from outside the allowlist is rejected.

## Cutover and rollback

Capture the current Cloudflare record, proxy/TLS settings and Porter revision
before the switch. Keep the Porter deployment ready for rollback and pause
Porter releases during the observation window so the fallback revision stays
known. During a separate cutover, update only the existing `mcp.sync.so` origin
to the verified East origin. Route the full hostname to one origin. Existing
clients may have to reinitialize their sessions.

Check the published ChatGPT connector, token refresh, widgets, read-only tools
and uploads. Monitor status codes, latency, memory and restarts. If those
critical flows fail or recurring session errors are unexplained, restore the
recorded Porter origin and verify the same flows. After 48 healthy hours,
retire Porter in a separately reviewed change.
