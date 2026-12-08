import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
const instructions = dockerfile
  .replace(/\\\n/g, ' ')
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith('#'));
const stages = instructions.reduce((all, line) => {
  if (/^FROM\s/i.test(line)) all.push([]);
  all.at(-1)?.push(line);
  return all;
}, []);

void test('every base image is pinned to a digest', () => {
  const unpinned = instructions
    .filter((line) => /^FROM\s/i.test(line))
    .filter((line) => !/@sha256:[0-9a-f]{64}(\s|$)/.test(line));
  assert.deepEqual(unpinned, []);
});

void test('the runtime stage runs as an unprivileged user', () => {
  const users = stages.at(-1).filter((line) => /^USER\s/i.test(line));
  assert.ok(users.length > 0, 'the runtime stage sets no USER');
  assert.doesNotMatch(users.at(-1), /^USER\s+(root|0)(:|\s|$)/i);
});
