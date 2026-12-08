import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Both release workflows can be started by hand, so each job that publishes must
// refuse to run from any ref but main.
const MAIN_ONLY = "if: github.ref == 'refs/heads/main'";

for (const [workflow, job] of [
  ['publish.yml', 'version'],
  ['publish.yml', 'publish'],
  ['publish-mcp-registry.yml', 'publish'],
]) {
  void test(`${workflow} job ${job} runs only from main`, () => {
    const text = readFileSync(new URL(`../.github/workflows/${workflow}`, import.meta.url), 'utf8');
    const body = text.split(/^jobs:\n/m)[1] ?? '';
    const block = body.split(/^ {2}(?=[a-z-]+:\n)/m).find((part) => part.startsWith(`${job}:\n`));
    assert.ok(block, `${workflow} has no ${job} job`);
    assert.ok(block.split('\n').includes(`    ${MAIN_ONLY}`), `${job} lacks ${MAIN_ONLY}`);
  });
}
