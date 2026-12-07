import assert from 'node:assert/strict';
import test from 'node:test';
import { runtimeEnvironment } from './run-with-doppler.mjs';

await test('Doppler supplies secrets only to the selected workload', async () => {
  const result = await runtimeEnvironment(
    { DOPPLER_TOKEN: 'fixture-token', GIT_SHA: 'deployed', SYNC_BASE_URL: 'https://api.example' },
    async (url, options) => {
      assert.equal(new URL(url).origin, 'https://api.doppler.com');
      assert.equal(options.headers.authorization, 'Bearer fixture-token');
      return Response.json({
        OAUTH_REGISTRATION_SECRET: 'fixture-oauth',
        SYNC_BASE_URL: 'stale',
        GIT_SHA: 'stale',
        PORTER_TAG: 'stale',
        DOPPLER_TOKEN: 'stale',
        SYNC_API_KEY: 'shared',
      });
    },
  );
  assert.deepEqual(result, {
    OAUTH_REGISTRATION_SECRET: 'fixture-oauth',
    GIT_SHA: 'deployed',
    SYNC_BASE_URL: 'https://api.example',
  });
});

await test('Doppler failure prevents startup', async () => {
  await assert.rejects(runtimeEnvironment({}), /DOPPLER_TOKEN/);
  const env = { DOPPLER_TOKEN: 'fixture-token' };
  await assert.rejects(
    runtimeEnvironment(env, async () => new Response('fixture', { status: 403 })),
    /download failed/,
  );
  await assert.rejects(
    runtimeEnvironment(env, async () => Response.json({ SECRET: { invalid: true } })),
    /Invalid Doppler configuration entry/,
  );
});
