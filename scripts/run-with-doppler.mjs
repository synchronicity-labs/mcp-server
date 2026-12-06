import { pathToFileURL } from 'node:url';

export async function runtimeEnvironment(env, download = fetch) {
  if (!env.DOPPLER_TOKEN) throw new Error('DOPPLER_TOKEN is required');
  const response = await download(
    'https://api.doppler.com/v3/configs/config/secrets/download?format=json',
    {
      headers: { authorization: `Bearer ${env.DOPPLER_TOKEN}` },
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!response.ok) throw new Error('Doppler download failed');
  const config = await response.json();
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Invalid Doppler configuration');
  }
  for (const [key, value] of Object.entries(config)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string') {
      throw new Error('Invalid Doppler configuration entry');
    }
  }
  const effective = { ...config, ...env };
  // The workload serves OAuth users and reports the exact deployed revision.
  delete effective.DOPPLER_TOKEN;
  delete effective.SYNC_API_KEY;
  delete effective.PORTER_TAG;
  return effective;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (!args.length) throw new Error('Node arguments are required');
    // Replace the launcher so Kubernetes signals reach the server directly.
    process.execve(
      process.execPath,
      [process.execPath, ...args],
      await runtimeEnvironment(process.env),
    );
  } catch {
    process.stderr.write('Runtime configuration failed; MCP was not started\n');
    process.exitCode = 1;
  }
}
