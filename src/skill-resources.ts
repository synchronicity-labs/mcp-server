import { existsSync, readFileSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

// Serves a directory of Agent Skills as MCP resources, the way Figma's server does:
// skill://<namespace>/<skill>/SKILL.md, one resource per bundled file, and skill://index.json in
// the Agent Skills discovery format. It knows nothing about Sync, so another server can serve
// its own skills from a bundle laid out the same way (scripts/package-skills.mjs writes one).

export const SKILL_INDEX_URI = 'skill://index.json';
const DISCOVERY_SCHEMA = 'https://schemas.agentskills.io/discovery/0.2.0/schema.json';

/** Where the packaged bundle sits beside dist/ in the image and the npm package. */
export const DEFAULT_SKILLS_DIRECTORY = fileURLToPath(new URL('../skills-dist/', import.meta.url));

const skillName = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(64);
// Relative, forward-slash paths inside the skill; never `..` or absolute.
const bundledFile = z.string().regex(/^(?!.*(?:^|\/)\.\.?(?:\/|$))[\w.-]+(?:\/[\w.-]+)*$/);
const manifestSchema = z.object({
  repository: z.string().min(1),
  commit: z.string().min(1),
  skills: z
    .array(
      z.object({
        name: skillName,
        description: z.string().min(1).max(1024),
        files: z.array(bundledFile).refine((files) => files.includes('SKILL.md'), {
          message: 'every skill bundles SKILL.md',
        }),
      }),
    )
    .min(1),
});

export type SkillResource = {
  name: string;
  uri: string;
  title: string;
  description: string;
  mimeType: string;
  size: number;
  text: string;
  /** Unset for the index. */
  skill?: string;
  /** The file inside the skill, such as SKILL.md or references/api.md; unset for the index. */
  file?: string;
};

export type SkillBundle = {
  namespace: string;
  repository: string;
  commit: string;
  skills: { name: string; description: string; uri: string }[];
  /** SKILL.md files first, in listing order, then each skill's other files. */
  resources: SkillResource[];
  index: SkillResource;
};

const MIME_TYPES: Record<string, string> = {
  '.md': 'text/markdown',
  '.py': 'text/x-python',
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.sh': 'text/x-shellscript',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.ts': 'text/x-typescript',
  '.csv': 'text/csv',
};
const mimeTypeOf = (file: string) => MIME_TYPES[extname(file).toLowerCase()] ?? 'text/plain';

/**
 * Reads the bundle in `directory` (manifest.json plus skills/<name>/<file>) once, into memory
 * shared by every session. Returns undefined without a directory, or when it holds no bundle,
 * as in a source checkout that has not run `pnpm run package:skills`.
 */
export function loadSkillBundle(
  namespace: string,
  directory: string | undefined,
): SkillBundle | undefined {
  if (!directory) return undefined;
  const manifestPath = join(directory, 'manifest.json');
  if (!existsSync(manifestPath)) return undefined;
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
  const root = resolve(directory, 'skills');
  const skillUri = (skill: string, file: string) => `skill://${namespace}/${skill}/${file}`;
  const read = (skill: string, file: string) => {
    const path = resolve(root, skill, file);
    // relative() rather than a prefix check, so Windows separators pass too.
    const within = relative(root, path);
    if (!within || isAbsolute(within) || within.split(/[\\/]/)[0] === '..')
      throw new Error(`${skill}/${file} is outside the bundle.`);
    return readFileSync(path, 'utf8');
  };
  const entry = (
    name: string,
    uri: string,
    title: string,
    description: string,
    text: string,
    mimeType = mimeTypeOf(uri),
    location: { skill?: string; file?: string } = {},
  ): SkillResource => ({
    name,
    uri,
    title,
    description,
    mimeType,
    size: Buffer.byteLength(text),
    text,
    ...location,
  });

  const skillFiles = manifest.skills.map((skill) =>
    entry(
      skill.name,
      skillUri(skill.name, 'SKILL.md'),
      `Skill: ${skill.name}`,
      skill.description,
      read(skill.name, 'SKILL.md'),
      undefined,
      { skill: skill.name, file: 'SKILL.md' },
    ),
  );
  const references = manifest.skills.flatMap((skill) =>
    skill.files
      .filter((file) => file !== 'SKILL.md')
      .map((file) =>
        entry(
          `${skill.name}/${file}`,
          skillUri(skill.name, file),
          `${skill.name}: ${file}`,
          `Part of the ${skill.name} skill. Read ${skillUri(skill.name, 'SKILL.md')} first; it says when to use this file.`,
          read(skill.name, file),
          undefined,
          { skill: skill.name, file },
        ),
      ),
  );
  const skills = manifest.skills.map((skill) => ({
    name: skill.name,
    description: skill.description,
    uri: skillUri(skill.name, 'SKILL.md'),
  }));
  const index = entry(
    'skill-index',
    SKILL_INDEX_URI,
    'Skill index',
    `Every ${namespace} skill this server serves, with when to use it.`,
    `${JSON.stringify(
      {
        $schema: DISCOVERY_SCHEMA,
        skills: skills.map(({ name, description, uri }) => ({
          name,
          type: 'skill-md',
          description,
          url: uri,
        })),
      },
      null,
      2,
    )}\n`,
    'application/json',
  );
  return {
    namespace,
    repository: manifest.repository,
    commit: manifest.commit,
    skills,
    resources: [...skillFiles, ...references],
    index,
  };
}

type RegisterResource = (
  name: string,
  uri: string,
  metadata: { title: string; description: string; mimeType: string; _meta: { size: number } },
  read: () => { contents: { uri: string; mimeType: string; text: string }[] },
) => unknown;

/**
 * Registers the index and every skill file; returns their resources/list entries. `onRead`
 * hears each read, such as for usage events; it must not throw.
 */
export function registerSkillResources(
  bundle: SkillBundle,
  register: RegisterResource,
  onRead?: (resource: SkillResource) => void,
) {
  return [bundle.index, ...bundle.resources].map((resource) => {
    const { name, uri, title, description, mimeType, size, text } = resource;
    const metadata = { title, description, mimeType, _meta: { size } };
    register(name, uri, metadata, () => {
      onRead?.(resource);
      return { contents: [{ uri, mimeType, text }] };
    });
    return { name, uri, size, ...metadata };
  });
}

/**
 * The pointer the server instructions carry, for a model that can read resources. It names
 * no skill: clients cut long instructions, and the index lists every skill and when to use it.
 */
export function skillInstruction(bundle: SkillBundle): string {
  return `Read a workflow's skill first: skill://${bundle.namespace}/<name>/SKILL.md, listed in ${SKILL_INDEX_URI}.`;
}
