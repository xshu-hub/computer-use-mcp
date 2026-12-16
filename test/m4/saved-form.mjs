import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { packageRoot } from './tools-client.mjs';

export const flowName = 'Verify entry form';

export async function saveForm(env, url) {
  const load = name => import(pathToFileURL(path.join(packageRoot, 'mcp', name + '.mjs')));
  const { createDraftObject, writeDraft } = await load('workflow-recorder');
  const { saveDraftAsWorkflow } = await load('test-cases');
  const origin = new URL(url).origin;
  const draft = createDraftObject({ expectedOrigin: origin, expectedRoute: url, steps: [
    { type: 'wait_for', urlPrefix: url, origin, timeoutMs: 1500 },
    { type: 'wait_for', selector: '#entry', origin, timeoutMs: 1500 },
  ] });
  await writeDraft(draft, env);
  return saveDraftAsWorkflow({ draftId: draft.draftId, name: flowName,
    description: 'Check the matching page and wait for the Test entry field before filling. Does not submit.' }, env);
}
