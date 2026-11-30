# Skills as MCP resources

The server serves the public sync. skills as MCP resources, the way Figma's
server serves its own, so a client that reads resources gets the current
skills without installing anything:

- `skill://index.json`: every skill with when to use it, in the
  [Agent Skills discovery](https://schemas.agentskills.io/discovery/0.2.0/schema.json) format.
- `skill://sync/<name>/SKILL.md`: one per skill, titled `Skill: <name>`, with
  the skill's frontmatter description.
- `skill://sync/<name>/<path>`: each file the skill links to, such as
  `references/api.md` or `scripts/sync_batch.py`. `agents/openai.yaml` is
  Codex plugin metadata and is not served.

Every client profile lists and reads them. For every client but the ChatGPT
app, whose model cannot read resources and which gets the same skills from the
plugin package, the instructions carry a 90-character pointer to them as the
first connection note. It names no skill: Claude Code keeps only 4,096
characters, and a local install with an update notice, the toolset note and
feedback leaves about 100 of them (`src/instruction-budget.test.ts`). The
index lists every skill and when to use it.

## One source

The skills come from `chatgpt-plugin/skills.source.json`, the same pinned
commit of [synchronicity-labs/skills](https://github.com/synchronicity-labs/skills)
the plugin package uses (`docs/chatgpt-plugin.md`). `pnpm run package:skills`
fetches that commit and writes `skills-dist/`: each shipped skill's files and a
`manifest.json` naming the repository, the commit, and each skill's
description and files. The image build and the npm publish run it, so:

1. Change the skill in the skills repository and merge it there.
2. Here, `pnpm run skills:update` and open a PR with the new pin.
3. Merging deploys it to `mcp.sync.so`; the next npm version carries it for stdio.

The server reads `skills-dist/` once at startup into memory every session
shares. Without it (a source checkout that hasn't run `package:skills`) the
server serves no skills and its instructions name none. `SYNC_MCP_SKILLS_DIR`
points it at another bundle. CI's `packaged-image` job fails when the image
serves no skills.

## Serving other skills

`src/skill-resources.ts` knows nothing about Sync. Another server can serve
its own skills by writing a bundle in the same layout
(`manifest.json` plus `skills/<name>/<file>`), then calling
`loadSkillBundle(namespace, directory)`, `registerSkillResources(bundle, register)`
and `skillInstruction(bundle)`.
