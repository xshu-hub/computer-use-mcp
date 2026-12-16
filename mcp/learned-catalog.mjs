// Static MCP discovery metadata. Keep the on-disk learning index out of startup.
export const LEARNED_RECALL_PROMPT_NAME = 'learned-recall';
export const LEARNED_RECALL_RESOURCE_URI = 'wcu://learned-recall';

export function learnedRecallPromptDefinition() {
  return {
    name: LEARNED_RECALL_PROMPT_NAME,
    description: 'Query local saved workflow and app-note pointers relevant to a task (returns 1–3 sanitized pointers only, never raw note text or workflow steps).',
    arguments: [
      {
        name: 'query',
        description: 'Task description, application name, or site domain to match against local learned pointers.',
        required: false
      }
    ]
  };
}

export function learnedRecallResourceDefinition() {
  return {
    uri: LEARNED_RECALL_RESOURCE_URI,
    name: LEARNED_RECALL_PROMPT_NAME,
    description: 'Bounded pointers to saved local workflows and app notes (optional ?query=<text> filter).',
    mimeType: 'text/plain'
  };
}
