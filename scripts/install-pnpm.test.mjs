import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const action = new URL('../.github/actions/install-pnpm/', import.meta.url);
const script = new URL('install-pnpm.sh', action).pathname;
const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  .packageManager.replace(/^pnpm@/, '')
  .split('+')[0];

// A pnpm archive that reports the pinned version, so only its checksum can reject it.
function fakeArchive(directory) {
  const content = join(directory, 'content');
  mkdirSync(content);
  writeFileSync(join(content, 'pnpm'), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
  const archive = join(directory, 'archive.tar.gz');
  assert.equal(spawnSync('tar', ['-czf', archive, '-C', content, 'pnpm']).status, 0);
  return archive;
}

function install(checksums) {
  const root = mkdtempSync(join(tmpdir(), 'install-pnpm-'));
  const archive = fakeArchive(root);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  // GitHub Releases serves the fake archive; the npm registry is unreachable.
  writeFileSync(
    join(bin, 'curl'),
    `#!/bin/sh\nwhile [ "$#" -gt 0 ]; do [ "$1" = --output ] && cp "${archive}" "$2"; shift; done\n`,
  );
  writeFileSync(join(bin, 'npm'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(bin, 'curl'), 0o755);
  chmodSync(join(bin, 'npm'), 0o755);
  const githubPath = join(root, 'github-path');
  const checksumsFile = join(root, 'checksums.txt');
  writeFileSync(checksumsFile, checksums(archive));
  const result = spawnSync('bash', [script], {
    cwd: new URL('..', import.meta.url).pathname,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      RUNNER_TEMP: root,
      GITHUB_PATH: githubPath,
      PNPM_CHECKSUMS_FILE: checksumsFile,
    },
  });
  return { ...result, onPath: existsSync(githubPath) && readFileSync(githubPath, 'utf8') !== '' };
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const assets = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'].map(
  (platform) => `pnpm-${platform}.tar.gz`,
);
const pinsFor = (hash) => assets.map((asset) => `${hash}  v${version}/${asset}\n`).join('');

void test('refuses a downloaded archive that does not match its pinned checksum', () => {
  const result = install(() => pinsFor('0'.repeat(64)));
  assert.notEqual(result.status, 0, result.stdout);
  assert.equal(result.onPath, false);
});

void test('installs a downloaded archive that matches its pinned checksum', () => {
  const result = install((archive) => pinsFor(sha256(archive)));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.onPath, true);
});

void test('pins every archive the action can download for the package.json version', () => {
  const pinned = readFileSync(new URL('checksums.txt', action), 'utf8');
  const npm = ['exe', 'exe.linux-x64', 'exe.linux-arm64', 'exe.darwin-x64', 'exe.darwin-arm64'];
  for (const name of [...assets, ...npm.map((pkg) => `pnpm-${pkg}-${version}.tgz`)])
    assert.match(
      pinned,
      new RegExp(`^[0-9a-f]{64}  v${version}/${name.replaceAll('.', '\\.')}$`, 'm'),
    );
});
