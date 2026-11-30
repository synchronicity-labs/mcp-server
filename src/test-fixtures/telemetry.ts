import type { JsonSchema } from '../openapi/types.js';

/** The collector's request schema as the API publishes it, by default with every event. */
export function referralCollectorSchema(
  events = ['mcp_session_initialized', 'mcp_tool_called', 'mcp_skill_read'],
  referral: JsonSchema = { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,31}$' },
  required?: string[],
) {
  return {
    type: 'object',
    properties: {
      events: {
        type: 'array',
        items: {
          oneOf: events.map((event) => ({
            type: 'object',
            properties: {
              event: { const: event },
              properties: {
                type: 'object',
                properties: { referral_source: referral },
                ...(required && { required }),
              },
            },
          })),
        },
      },
    },
  };
}
