import { z } from 'zod';
import { resolveChatgptRelease } from './chatgpt-release.js';
import { DEFAULT_SKILLS_DIRECTORY } from './skill-resources.js';
import { parseSpendConfirmation } from './spend-confirmation.js';
import { resolveTelemetry } from './telemetry/index.js';
import { parseToolsets, type Toolset } from './toolsets.js';
import { parseUpdateCheck } from './update-check.js';

export type SyncMcpConfig = {
  apiKey?: string;
  baseUrl: string;
  oauthAuthorizationUrl?: string;
  transport: 'stdio' | 'http';
  port: number;
  /** False when the operator pre-approved spending; see spend-confirmation.ts. */
  spendConfirmation?: boolean;
  /** stdio only: false skips the daily npm check for a newer version; see update-check.ts. */
  updateCheck?: boolean;
  /** stdio only: which tools to list; undefined lists the default set. See toolsets.ts. */
  toolsets?: Toolset[];
  /** False sends no usage events; see docs/telemetry.md. */
  telemetry?: boolean;
  /** stdio only: optional directory attribution; see docs/telemetry.md. */
  referralSource?: string;
  /**
   * Hosted only: serve OpenAI MCP Events (generation.completed) to ChatGPT sessions.
   * Off unless SYNC_MCP_EVENTS is true; see docs/mcp-events.md.
   */
  events?: boolean;
  /** The skills bundle served as skill:// resources (src/skill-resources.ts); unset serves none. */
  skillsDirectory?: string;
  chatgptApp?: {
    directory: string;
    previousDirectories?: string[];
    domain: string;
    resourceDomains: string[];
    connectDomains?: string[];
    uploadStorageOrigin?: string;
    uploadOrigins?: string[];
  };
};

export const DEFAULT_CONFIG: SyncMcpConfig = {
  baseUrl: 'https://api.sync.so',
  transport: 'stdio',
  port: 3002,
};

const OAuthAuthorizationUrlSchema = z
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  }, 'OAuth authorization URL must use HTTP(S) without credentials, query or fragment')
  .optional();

/** The ChatGPT UI release to serve, from the release catalog or the legacy directory settings. */
function resolveChatgptAppRelease():
  | { directory: string; previousDirectories: string[] }
  | undefined {
  const legacyDirectory = process.env.SYNC_CHATGPT_APP_DIR;
  const catalogPath = process.env.SYNC_CHATGPT_APP_RELEASES;
  if (!legacyDirectory && !(catalogPath && process.env.SYNC_CHATGPT_APP_DOMAIN)) return undefined;
  const previous = z
    .array(z.string().min(1))
    .parse(JSON.parse(process.env.SYNC_CHATGPT_APP_PREVIOUS_DIRS ?? '[]'));
  return catalogPath
    ? resolveChatgptRelease(catalogPath, [
        ...previous,
        ...(legacyDirectory ? [legacyDirectory] : []),
      ])
    : { directory: legacyDirectory as string, previousDirectories: previous };
}

export function resolveConfig(overrides: Partial<SyncMcpConfig> = {}): SyncMcpConfig {
  const referralSource = resolveReferralSource(overrides);
  const release = overrides.chatgptApp ? undefined : resolveChatgptAppRelease();
  return {
    apiKey: overrides.apiKey ?? process.env.SYNC_API_KEY,
    baseUrl: overrides.baseUrl ?? process.env.SYNC_BASE_URL ?? DEFAULT_CONFIG.baseUrl,
    oauthAuthorizationUrl: OAuthAuthorizationUrlSchema.parse(
      overrides.oauthAuthorizationUrl ?? process.env.SYNC_OAUTH_AUTHORIZATION_URL,
    ),
    transport: overrides.transport ?? DEFAULT_CONFIG.transport,
    port: overrides.port ?? DEFAULT_CONFIG.port,
    spendConfirmation:
      overrides.spendConfirmation ??
      parseSpendConfirmation(process.env.SYNC_MCP_SPEND_CONFIRMATION) ??
      true,
    updateCheck:
      overrides.updateCheck ?? parseUpdateCheck(process.env.SYNC_MCP_UPDATE_CHECK) ?? true,
    toolsets: overrides.toolsets ?? parseToolsets(process.env.SYNC_MCP_TOOLSETS),
    telemetry: resolveTelemetry(overrides.telemetry, process.env),
    referralSource,
    skillsDirectory: resolveSkillsDirectory(overrides),
    events: resolveEvents(overrides),
    chatgptApp:
      overrides.chatgptApp ??
      (release
        ? {
            ...release,
            domain: process.env.SYNC_CHATGPT_APP_DOMAIN ?? '',
            uploadStorageOrigin: process.env.SYNC_APP_UPLOAD_STORAGE_ORIGIN,
            uploadOrigins: process.env.SYNC_APP_UPLOAD_ORIGINS
              ? JSON.parse(process.env.SYNC_APP_UPLOAD_ORIGINS)
              : undefined,
            connectDomains: JSON.parse(process.env.SYNC_CHATGPT_APP_CONNECT_DOMAINS ?? '[]'),
            resourceDomains: JSON.parse(process.env.SYNC_CHATGPT_APP_RESOURCE_DOMAINS ?? '[]'),
          }
        : undefined),
  };
}

function resolveSkillsDirectory(overrides: Partial<SyncMcpConfig>): string {
  return overrides.skillsDirectory ?? process.env.SYNC_MCP_SKILLS_DIR ?? DEFAULT_SKILLS_DIRECTORY;
}

function resolveReferralSource(overrides: Partial<SyncMcpConfig>): string | undefined {
  return overrides.referralSource ?? process.env.SYNC_MCP_REFERRAL;
}

/** Only an explicit "true" or "1" turns MCP Events on. */
export function parseEventsFlag(value: string | undefined): boolean {
  return ['true', '1'].includes((value ?? '').trim().toLowerCase());
}

function resolveEvents(overrides: Partial<SyncMcpConfig>): boolean {
  return overrides.events ?? parseEventsFlag(process.env.SYNC_MCP_EVENTS);
}
