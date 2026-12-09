# MCP Events: `generation.completed` and `batch.completed` for ChatGPT

ChatGPT can subscribe to events from an MCP server and act on them in a chat
([OpenAI: MCP events](https://developers.openai.com/plugins/build/mcp-events)). This server
publishes two events, so a user can say "tell me when my dub is done" and ChatGPT picks
the result up when it is ready:

- `generation.completed`: one generation (lipsync, dub, talking photo, dialogue edit)
  finished.
- `batch.completed`: a batch from `batches_create` finished. Without it the user has to ask ChatGPT to
check.

## Turning it on

Off by default. `SYNC_MCP_EVENTS=true` on the hosted server turns it on. Even then, only
sessions whose client resolves to the `chatgpt` or `codex` profile (`src/client-profile.ts`)
get the `events` capability and the `events/*` methods. ChatGPT Work chats connect as
`openai-mcp (codex)`, the `codex` profile; the publisher's scan connects as `openai-mcp`.
Claude, Cursor, the generic profile and stdio never see them, and `tools/list` is the same
with the flag on or off.

OpenAI supports events only in Work chats on ChatGPT web, the desktop app with Cloud
selected, and dots.

## Protocol

| Method | What it does here |
| --- | --- |
| `events/list` | Returns both events. `generation.completed` takes optional `project_id` and `generation_id` (UUIDs); `batch.completed` takes an optional `batch_id`. Nothing else is accepted |
| `events/subscribe` | Checks the arguments, the `whsec_` secret (24 to 64 bytes) and the HTTPS callback, verifies the callback with a signed challenge, then stores the subscription |
| `events/unsubscribe` | Removes the subscription. Idempotent |

The subscription id is `sub_` plus a hash of the verified owner (user, OAuth client,
organization), callback URL, event name and canonical arguments. Subscribing again with
the same values is a refresh. A refresh updates the token and the secret, and keeps the
previous secret for one overlap so both signatures go out.

Deliveries follow Standard Webhooks: `webhook-id` (the `eventId`), `webhook-timestamp`,
`webhook-signature` (`v1,<HMAC-SHA256>` of `id.timestamp.body`) and
`X-MCP-Subscription-Id`. The body is `{eventId, name, timestamp, data, cursor}`. The
`eventId` comes from the subscription, generation and final status, so retries and
replays repeat it.

`data` has `generation_id`, `status` (`COMPLETED`, `FAILED`, `REJECTED` or `CANCELED`),
`model`, `project_id`, `output_url` (only when `COMPLETED`), `error`, `error_code` and
`created_at`. A `NO_OP` generation counts as `FAILED`, with its `error_code`, and its
unchanged input is not reported as an output.

For `batch.completed`, `data` has `batch_id`, `status` (`COMPLETED` or `FAILED`),
`total_generations`, `success_count`, `failed_count`, `output_url` (the JSONL result file)
and `created_at`. A `COMPLETED` batch can still contain failed generations.

## How completion is detected

The API's own generation webhooks are signed with the organization's secret, which this
server does not hold. So each subscription polls the API every 15 seconds with the
access token from its latest `events/subscribe` call:

- `GET /v2/generations?limit=50` (with `projectId` when filtered). Subscribe itself does
  the first read, so its cursor already lists what was running. Each later read pages back
  (`cursor`, up to 5 pages) to the last read, and announces generations that were running
  and have since finished, plus generations created since then that already finished.
- Pending generations missing from those pages are read one by one with
  `GET /v2/generate/{id}`, 10 per poll. A still-running one moves to the back of the
  queue, so every pending generation takes its turn.
- A `generation_id` subscription reads only that generation, and announces it even if it
  had already finished when the subscription started. With `project_id` as well, a
  generation in another project is never announced.
- Polls send the organization the conversation chose with `organizations_select`, as
  tool calls do; without a choice, the token's own organization.
- `batch.completed` works the same way with `GET /v2/batch?limit=50` (with
  `created_after` the last read instead of paging) and `GET /v2/batch/{id}`, and
  `batch_id` behaves like `generation_id`.

Each event is an `EventKind` (`src/events/event-kind.ts`): its definition, argument
schema, list and single reads, and payload. `src/events/kinds.ts` lists them. The
watching, cursor and delivery code is shared.

`refreshBefore` is the earliest of one hour, the requested `ttlMs`, and five minutes before
the access token expires. ChatGPT therefore brings a fresh token before the held one
expires. If the API answers 401 or 403, the subscription pauses until the next refresh.
A subscription with no refresh for 10 minutes after `refreshBefore` is dropped.

## Restarts and the cursor

Subscriptions are held in memory, like sessions (one replica; see `AGENTS.md`). The cursor
is the whole watch state: a watermark, the jobs still running, recent announcements,
and whether the first read has run. It is returned from `events/subscribe` and sent with
every delivery. When one read finishes several jobs, each delivery's cursor still lists
the ones not yet sent as pending, so a restart between them announces those again. After
a restart, ChatGPT's next refresh sends it back, and generations that finished while the
server was down are announced. A cursor the server cannot read comes back as
`truncated: true`, and watching starts fresh.

## Limits

- At most 10 subscriptions per owner, and 2,000 per process.
- Callbacks must be HTTPS. Connections go only to public addresses, checked inside the
  connection's DNS lookup, with no redirects and a 10-second timeout.
- Bodies are capped at 256 KiB.
- A delivery is retried after 1, 5 and 30 seconds on a network error, 429 or 5xx. A 410
  removes the subscription. Other 4xx answers and 413 are not retried.
- A successful callback verification is cached for 6 hours per owner and URL.

## Releasing

Turning the flag on adds events to the plugin page. Run **Rescan** in the OpenAI publisher
afterwards (`docs/chatgpt-plugin.md`). Tool definitions do not change.

Testing checklist, from OpenAI:

1. The `events` capability is advertised and `events/list` returns `generation.completed`.
2. The event shows on the plugin page next to the tools.
3. Subscribing to each event from a Work chat reaches `events/subscribe`, verification passes, and
   `mcp_event_subscribed` is logged.
4. A generation that finishes is delivered (`mcp_event_delivered`), and ChatGPT acts on it.
5. Stopping monitoring calls `events/unsubscribe` (`mcp_event_unsubscribed`).
