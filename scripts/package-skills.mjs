// Builds skills-dist/, the skills the server serves as skill:// resources (src/skill-resources.ts).
// They come from the same pinned commit of synchronicity-labs/skills as the plugin package, so
// a skill reaches clients when a merge that bumps chatgpt-plugin/skills.source.json deploys.
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchCommit, loadSource, planSkills, ROOT } from './package-plugin.mjs';

const DEFAULT_OUT = 'skills-dist';
// Codex interface metadata; MCP clients have no use for it.
const PLUGIN_ONLY = (file) => file.startsWith('agents/');

/**
 * Writes each shipped skill's files and a manifest.json naming the pinned commit to `out`.
 * Output depends only on the inputs, so two builds of one pin are byte-identical.
 */
export function packageSkills({ root = ROOT, checkout, out = resolve(root, DEFAULT_OUT) }) {
  const source = loadSource(root);
  const plan = planSkills(source, checkout);
  rmSync(out, { recursive: true, force: true });
  const skills = plan.map(({ name, folder, files, description }) => {
    const served = files.filter((file) => !PLUGIN_ONLY(file));
    for (const file of served) {
      const destination = join(out, 'skills', name, file);
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(join(folder, file), destination);
    }
    return { name, description, files: served };
  });
  const manifest = { repository: source.repository, commit: source.commit, skills };
  writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const source = loadSource();
  const checkout = fetchCommit(source.repository, source.commit);
  try {
    const manifest = packageSkills({ checkout });
    const files = manifest.skills.reduce((sum, skill) => sum + skill.files.length, 0);
    console.log(`Packaged ${manifest.skills.length} skills (${files} files) into ${DEFAULT_OUT}/`);
    console.log(`from ${manifest.repository}@${manifest.commit}`);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
}
