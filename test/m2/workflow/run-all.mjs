// Runs all M2 Batch 2 Workflow F offline tests in isolated Node processes.
// Zero desktop interaction; safe under concurrent agents.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const SUITES = [
  'management-handlers.mjs',
  'activity-frames.mjs',
  'replay-lease.mjs',
  'multi-session-state.mjs'
];

function runSuite(file) {
  const fullPath = path.join(DIR, file);
  const started = Date.now();
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [fullPath],
      {
        env: { ...process.env, WCU_RUN_LIVE_DESKTOP: '0', WCU_COMPUTER_USE_ENABLED: '0' },
        timeout: 60000,
        windowsHide: true
      },
      (err, stdout, stderr) => {
        const durationMs = Date.now() - started;
        if (err) {
          reject(
            Object.assign(new Error(`Suite ${file} failed (exit ${err.code ?? 1}):\n${stderr || stdout}`), {
              file,
              stdout,
              stderr
            })
          );
          return;
        }
        let parsed = null;
        try {
          parsed = JSON.parse(String(stdout ?? '').trim().split('\n').at(-1));
        } catch {}
        resolve({ file, durationMs, result: parsed });
      }
    );
  });
}

const startedAll = Date.now();
const results = [];
for (const file of SUITES) {
  const res = await runSuite(file);
  results.push(res);
}
console.log(
  JSON.stringify(
    {
      ok: true,
      suite: 'm2/workflow/run-all',
      passed: results.length,
      total: SUITES.length,
      durationMs: Date.now() - startedAll,
      suites: results.map((r) => ({ file: r.file, durationMs: r.durationMs, checks: r.result?.checks ?? null }))
    },
    null,
    2
  )
);
