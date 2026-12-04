// A local Supabase stack (Docker) for the integration and browser tests, so that no test
// touches the real Supabase project.
//
//   pnpm stack:start    starts the stack and writes .env.rehearsal (git-ignored)
//   pnpm stack:reset    rebuilds the database from supabase/migrations
//   pnpm stack:stop     stops the stack and throws its data away
//   pnpm test:local     runs the integration test and the browser tests against it
//                       (with arguments, only the browser tests, e.g. `pnpm test:local tests/e2e/host.spec.ts --project=phone`)
//
// `test:local` starts its own dev server on port 3100 with ONLY the values from
// .env.rehearsal (nothing from .env.local), and refuses to run when SUPABASE_URL is not a
// localhost address. No command here prints a key.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'dotenv';
import { assertLocalOrAllowed, isLocalSupabaseUrl } from './local-guard.mjs';

export { assertLocalOrAllowed, isLocalSupabaseUrl };

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ENV_FILE = '.env.rehearsal';
const PORT = 3100;
const APP_URL = `http://localhost:${PORT}`;
// Services the tests do not need. Auth, Storage, the REST API, the database and the mail catcher stay.
const EXCLUDED = 'studio,imgproxy,logflare,vector,edge-runtime,realtime,supavisor,postgres-meta';

function fail(message) {
  console.error(message);
  process.exit(1);
}

/** Runs a command to completion in the project folder. stdout is 'inherit', 'ignore' or 'pipe' (read from result.stdout). */
function run(command, args, { env = process.env, stdout = 'inherit' } = {}) {
  const result = spawnSync(command, args, { cwd: ROOT, env, encoding: 'utf8', stdio: ['ignore', stdout, 'inherit'] });
  if (result.error) fail(`Could not run "${command}": ${result.error.message}`);
  return result;
}

function startStack() {
  // `supabase start` ends by printing every key; only its progress (on stderr) is shown.
  const started = run('supabase', ['start', '-x', EXCLUDED], { stdout: 'ignore' });
  if (started.status !== 0) fail('supabase start failed. Is Docker running?');

  const status = run('supabase', ['status', '-o', 'env'], { stdout: 'pipe' });
  if (status.status !== 0) fail('supabase status failed.');
  const values = parse(status.stdout);
  const url = values.API_URL;
  const anonKey = values.ANON_KEY;
  const serviceKey = values.SERVICE_ROLE_KEY;
  if (!isLocalSupabaseUrl(url) || !anonKey || !serviceKey) fail('supabase status did not report a local API URL and keys.');

  const lines = [
    '# Written by `pnpm stack:start` for the local Supabase stack. Git-ignored; safe to delete.',
    `SUPABASE_URL=${url}`,
    `SUPABASE_ANON_KEY=${anonKey}`,
    `SUPABASE_SERVICE_ROLE_KEY=${serviceKey}`,
    `APP_URL=${APP_URL}`,
    `E2E_BASE_URL=${APP_URL}`,
    'BILLPLZ_API_KEY=local-rehearsal-not-a-real-key',
    'BILLPLZ_COLLECTION_ID=local-rehearsal-collection',
    'BILLPLZ_X_SIGNATURE_KEY=local-rehearsal-not-a-real-signature-key',
    'BILLPLZ_SANDBOX=true',
    'EMAIL_DELIVERY=log',
    'CRON_SECRET=local-rehearsal-cron-secret-0123456789',
    'MAPS_FAKE=1',
    '',
  ];
  writeFileSync(new URL(`../${ENV_FILE}`, import.meta.url), lines.join('\n'));
  console.log(`\nWrote ${ENV_FILE} for the local stack at ${new URL(url).host}. Run \`pnpm test:local\` next.`);
}

/** Env files Next.js loads in development (besides .env.rehearsal, which the script passes in itself). */
const NEXT_ENV_FILES = ['.env.example', '.env.local', '.env', '.env.development', '.env.development.local'];

/** The variable names (never the values) found in the given env files; a missing file counts as empty. */
function namesInEnvFiles(files) {
  return files.flatMap((file) => {
    const path = resolve(ROOT, file);
    return existsSync(path) ? Object.keys(parse(readFileSync(path))) : [];
  });
}

/**
 * The environment for the dev server and the tests: this process's environment, then every name found in
 * .env.example, .env.local, .env, .env.development and .env.development.local set to an empty string, then
 * the values of the rehearsal file, then the app's own address and the switch that turns the dev server's Turbopack cache off
 * (next.config.ts explains why). Next.js reads those files too, but it never
 * replaces a value that is already set (even an empty one), so nothing of the real project gets through,
 * not even a variable that was added to .env.local and never to .env.example.
 */
export function rehearsalEnv(fileValues, files = NEXT_ENV_FILES) {
  const blank = Object.fromEntries(namesInEnvFiles(files).map((name) => [name, '']));
  return { ...process.env, ...blank, ...fileValues, APP_URL, E2E_BASE_URL: APP_URL, ENV_FILE, NODE_ENV: 'development', DEV_FILESYSTEM_CACHE: 'off' };
}

/**
 * Deletes the `.next` folder, so the dev server starts from nothing. A production build left there (`pnpm build`) can
 * make a dev server print "Compiled in 1ms" after every request, and each of those reloads the page under the test
 * (net::ERR_ABORTED, timeouts at sign-in). The dev server's own cache is switched off for the run (rehearsalEnv).
 */
export function clearNextOutput(root = ROOT) {
  try {
    rmSync(join(root, '.next'), { recursive: true, force: true });
  } catch (error) {
    // A dev server that is running from this folder holds files in there.
    fail(`Could not clear .next (${error.code ?? 'error'}). Is another dev server running from this folder? Stop it and try again.`);
  }
}

/** Resolves true when nothing is listening on the port (an unknown server must never be reused). */
function portIsFree(port) {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, () => probe.close(() => resolve(true)));
  });
}

function stopTree(child) {
  if (child.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGTERM');
}

async function waitForHealth(child, exited) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (exited()) fail('The dev server stopped before it was ready.');
    try {
      const response = await fetch(`${APP_URL}/api/health?deep=1`);
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  stopTree(child);
  fail('The dev server did not answer /api/health?deep=1 within 3 minutes.');
}

async function runLocalTests() {
  if (!existsSync(new URL(`../${ENV_FILE}`, import.meta.url))) fail(`${ENV_FILE} is missing. Run \`pnpm stack:start\` first.`);
  const fileValues = parse(readFileSync(new URL(`../${ENV_FILE}`, import.meta.url)));
  if (!isLocalSupabaseUrl(fileValues.SUPABASE_URL)) {
    fail(`Refusing to run: SUPABASE_URL in ${ENV_FILE} is not a localhost or 127.0.0.1 address. These tests write data.`);
  }
  if (!(await portIsFree(PORT))) {
    fail(`Port ${PORT} is already in use. Stop whatever is running there (an earlier dev server?) and try again; test:local never reuses an unknown server.`);
  }

  clearNextOutput();
  const appEnv = rehearsalEnv(fileValues);
  const testEnv = { ...appEnv, RUN_SUPABASE_TESTS: '1' };

  console.log(`Starting the dev server on port ${PORT} against the local database at ${new URL(fileValues.SUPABASE_URL).host}...`);
  const nextBin = fileURLToPath(new URL('../node_modules/next/dist/bin/next', import.meta.url));
  // The dev server's output goes to a file: with its output discarded (or the pipe unread) Next.js stalls
  // while compiling on Windows, and shown in full it would drown the test results.
  const logPath = join(tmpdir(), 'bangicarrental-dev-server.log');
  const log = openSync(logPath, 'w');
  const server = spawn(process.execPath, [nextBin, 'dev', '-p', String(PORT)], { cwd: ROOT, env: appEnv, stdio: ['ignore', log, log] });
  closeSync(log);
  console.log(`Dev server output: ${logPath}`);
  let stopped = false;
  server.once('exit', () => (stopped = true));
  const cleanup = () => stopTree(server);
  process.once('exit', cleanup);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(130));

  let failed = false;
  try {
    await waitForHealth(server, () => stopped);
    console.log('Dev server is up and its database check passed.\n');
    const vitest = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url));
    const playwright = fileURLToPath(new URL('../node_modules/@playwright/test/cli.js', import.meta.url));
    // Extra arguments (`pnpm test:local tests/e2e/host.spec.ts --project=phone`) run only those browser tests.
    const only = process.argv.slice(3);
    for (const [label, args] of [
      ['Integration test', [vitest, 'run', 'tests/integration']],
      ['Browser tests', [playwright, 'test', ...only]],
    ].filter(([label]) => only.length === 0 || label === 'Browser tests')) {
      console.log(`== ${label}`);
      if (run(process.execPath, args, { env: testEnv }).status !== 0) failed = true;
    }
  } finally {
    cleanup();
  }
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const command = process.argv[2];
  if (command === 'start') startStack();
  else if (command === 'test') runLocalTests().catch((error) => fail(String(error?.message ?? error)));
  else fail('Usage: node scripts/local-stack.mjs <start|test>');
}
