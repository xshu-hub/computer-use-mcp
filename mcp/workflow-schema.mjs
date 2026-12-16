// Tool discovery only needs these declarations. Load the workflow executor
// when a request actually uses a case or the saved workflow index.
export const MAX_WORKFLOW_STEPS = 100;

const label = { type: 'string', minLength: 1, maxLength: 200 };
const actions = ['click', 'invoke', 'set_value', 'expect', 'expectText', 'clickText'];
export const MAX_WORKFLOW_ALIASES = 12;
export const MAX_ALIAS_LENGTH = 40;
export const WORKFLOW_OPERATIONS = Object.freeze([
  'list',
  'show',
  'save',
  'run',
  'start_record',
  'stop_record',
  'save_draft',
  'discard_draft',
  'list_drafts',
  'import_devtools'
]);

export const windowRegionSchema = {
  type: 'array',
  minItems: 4,
  maxItems: 4,
  items: { type: 'number', minimum: 0, maximum: 1 }
};
export const caseStepSchema = {
  type: 'array',
  minItems: 1,
  maxItems: 20,
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'name'],
    properties: {
      action: { type: 'string', enum: actions },
      name: label,
      region: windowRegionSchema,
      controlType: label,
      automationId: label,
      parameter: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]{0,39}$' }
    }
  }
};
const workflowRefField = { type: 'string', pattern: '^wcu-ref-[a-f0-9]{32,64}$' };
export const testCaseSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['operation'],
  properties: {
    operation: { type: 'string', enum: [...WORKFLOW_OPERATIONS] },
    name: label,
    description: { type: 'string', maxLength: 500 },
    draftId: { type: 'string', pattern: '^[A-Za-z0-9_-]{4,80}$' },
    importRef: workflowRefField,
    valuesRef: workflowRefField,
    intentRef: workflowRefField,
    stepIndices: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_WORKFLOW_STEPS,
      items: { type: 'integer', minimum: 1, maximum: MAX_WORKFLOW_STEPS }
    },
    parameters: { type: 'object', additionalProperties: true },
    steps: caseStepSchema,
    values: { type: 'object', additionalProperties: true },
    replace: { type: 'boolean' },
    aliases: {
      type: 'array',
      maxItems: MAX_WORKFLOW_ALIASES,
      items: { type: 'string', minLength: 1, maxLength: MAX_ALIAS_LENGTH }
    }
  }
};
