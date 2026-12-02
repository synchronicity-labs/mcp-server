# Team invitations

Ask: "Invite ana@example.com to our Sync team as an admin."

The API's `Invitations` operations become four generated tools, in the active
organization (`account_get-context` names it; `organizations_select` changes it):

- `invitations_list` (`GET /v2/invitations`, optional `status`) lists invitations in
  every status, without the code that accepts one. Any member can list them.
- `invitations_create` (`POST /v2/invitations`, `{ invitations: [{ email, role }] }`)
  emails each address a link that works for seven days, as `member` or `admin`. Up to
  100 addresses a call, 30 calls an hour.
- `invitations_resend` (`POST /v2/invitations/{id}/resend`) emails one again and gives
  it seven more days, including an expired one. 10 an hour.
- `invitations_delete` (`DELETE /v2/invitations/{id}`) cancels one, so its link stops
  working. It does not remove someone who already joined.

Inviting, resending and cancelling are for owners and admins. An API key needs the
`members:write` permission with admin access, which only an admin can turn on, and its
invitations come from the member who owns the key. Nothing is sent when any address is
already a member or already has an invitation in any status; the error names them. An
earlier invitation is resent when its role is the one wanted, or cancelled and created
again to change the role: a resend keeps the stored role, and the public API cannot
change it. `team_seat_limit_reached`
means the plan has no seat for another member. On a plan that buys seats, accepting an
invitation when every seat is taken adds a paid seat, and that includes an expired one
brought back by a resend. A partial send fails with a message
naming the addresses that were not emailed. The API deletes those invitations and keeps
the ones it sent, so the agent invites only the failed addresses again.

The tool descriptions tell the agent to confirm addresses, roles and the organization
before an invite or a resend, and to warn about the paid seat when the team is full.
All four tools are listed on the hosted server to every client except the ChatGPT app,
and locally in the `admin` toolset. Codex gets all four.

The ChatGPT app lists only `invitations_list` and `invitations_delete`. The December
2026 publisher scan held `invitations_create` and `invitations_resend` with one blocking
finding each. Their annotations were already `readOnlyHint: false`,
`destructiveHint: true` and `openWorldHint: true`, so a rewording was unlikely to clear
it. What those two have and the others lack is email sent to people outside the chat,
plus the paid-seat warning. Inviting teammates is account administration, not part of
making videos in ChatGPT, so the app leaves those two out rather than wait on review. They
stay callable by name, like the other tools the app does not list. To bring them back,
read the finding in the publisher (**Copy findings**), fix that cause, remove them from
`INVITATION_SEND_TOOLS` in `src/server.ts`, then rescan
(see [the plugin notes](chatgpt-plugin.md#after-a-deploy-that-changes-tools)).
Argument telemetry records the shape of `invitations`, never the addresses.
