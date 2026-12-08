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

// Archives whose pnpm reports the pinned version, so only a checksum can reject them.
function fakeArchives(directory) {
  const binary = join(directory, 'binary');
  const npm = join(directory, 'npm', 'package');
  mkdirSync(binary);
  mkdirSync(join(npm, 'dist'), { recursive: true });
  const pnpm = `#!/bin/sh\necho ${version}\n`;
  writeFileSync(join(binary, 'pnpm'), pnpm, { mode: 0o755 });
  writeFileSync(join(npm, 'pnpm'), pnpm, { mode: 0o755 });
  writeFileSync(join(npm, 'dist', 'node-gyp'), '');
  const tar = (archive, cwd, ...paths) =>
    assert.equal(
      spawnSync('tar', ['-czf', join(directory, archive), '-C', cwd, ...paths]).status,
      0,
    );
  tar('github.tar.gz', binary, 'pnpm');
  tar('exe.tgz', join(npm, '..'), 'package/dist');
  tar('platform.tgz', join(npm, '..'), 'package/pnpm');
  return {
    github: join(directory, 'github.tar.gz'),
    exe: join(directory, 'exe.tgz'),
    platform: join(directory, 'platform.tgz'),
  };
}

/** Runs the action with GitHub Releases or, when it fails, the npm registry serving fakes. */
function install(source, checksums) {
  const root = mkdtempSync(join(tmpdir(), 'install-pnpm-'));
  const archives = fakeArchives(root);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'curl'),
    source === 'github'
      ? `#!/bin/sh\nwhile [ "$#" -gt 0 ]; do [ "$1" = --output ] && cp "${archives.github}" "$2"; shift; done\n`
      : '#!/bin/sh\nexit 22\n',
  );
  // npm pack writes @pnpm/<name>@<version> as pnpm-<name>-<version>.tgz in its directory.
  writeFileSync(
    join(bin, 'npm'),
    source === 'npm'
      ? `#!/bin/sh\nfor arg; do case "$arg" in @pnpm/exe@*) cp "${archives.exe}" "pnpm-exe-${version}.tgz" ;; @pnpm/*@*) name="\${arg#@pnpm/}"; cp "${archives.platform}" "pnpm-\${name%@*}-${version}.tgz" ;; esac; done\n`
      : '#!/bin/sh\nexit 1\n',
  );
  chmodSync(join(bin, 'curl'), 0o755);
  chmodSync(join(bin, 'npm'), 0o755);
  const githubPath = join(root, 'github-path');
  const checksumsFile = join(root, 'checksums.txt');
  writeFileSync(checksumsFile, checksums(archives));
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

const ZERO = '0'.repeat(64);
// The npm package the action tries first on this machine, as install-pnpm.sh maps it.
const npmPlatform = `exe.${process.platform}-${process.arch}`;
const npmPins = (exe, platform) =>
  `${exe}  v${version}/pnpm-exe-${version}.tgz\n${platform}  v${version}/pnpm-${npmPlatform}-${version}.tgz\n`;

void test('refuses a GitHub archive that does not match its pinned checksum', () => {
  const result = install('github', () => pinsFor(ZERO));
  assert.notEqual(result.status, 0, result.stdout);
  assert.equal(result.onPath, false);
});

void test('installs a GitHub archive that matches its pinned checksum', () => {
  const result = install('github', ({ github }) => pinsFor(sha256(github)));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.onPath, true);
});

void test('installs npm archives that match their pinned checksums', () => {
  const result = install('npm', ({ exe, platform }) => npmPins(sha256(exe), sha256(platform)));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.onPath, true);
});

void test('refuses an npm @pnpm/exe archive that does not match its pinned checksum', () => {
  const result = install('npm', ({ platform }) => npmPins(ZERO, sha256(platform)));
  assert.notEqual(result.status, 0, result.stdout);
  assert.equal(result.onPath, false);
});

void test('refuses an npm platform archive that does not match its pinned checksum', () => {
  const result = install('npm', ({ exe }) => npmPins(sha256(exe), ZERO));
  assert.notEqual(result.status, 0, result.stdout);
  assert.equal(result.onPath, false);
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
