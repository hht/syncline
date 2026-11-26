/**
 * `pnpm e2e`: runs the web end-to-end tests with Argent against the app in e2e/web, which Metro bundles through Syncline's Metro config from this checkout,
 * in a Chromium browser installed on this machine. Each run starts the browser as a guest with an empty profile, so its OPFS holds no
 * databases and no account signs in, and removes the profile afterwards.
 * What this module must not know: what the tests check.
 * @see https://github.com/software-mansion/argent
 */

import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = join(import.meta.dirname, '../..');
const app = join(root, 'e2e/web');
// The tests open the app at this URL; e2e/web/opfs.yaml names it.
const appUrl = 'http://localhost:8099/';
const debugging = 9333;
const browsers = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
];

/** Whether `url` answers within two seconds. */
const answers = (url: string) =>
  fetch(url, { signal: AbortSignal.timeout(2000) }).then(
    (response) => response.ok,
    () => false,
  );

/** Resolves once `url` answers, or throws after `seconds`. */
async function answered(url: string, seconds: number) {
  for (let second = 0; second < seconds; second++) {
    if (await answers(url)) return;
    await delay(1000);
  }
  throw new Error(`${url} did not answer within ${seconds} seconds`);
}

const cdp = `http://127.0.0.1:${debugging}/json/version`;
const browser = process.env.SYNCLINE_E2E_BROWSER ?? browsers.find((path) => existsSync(path));
if (!browser) throw new Error(`no Chromium browser found; install one of ${browsers.join(', ')} or set SYNCLINE_E2E_BROWSER`);
// A server left on either port would answer in place of the ones started here.
for (const url of [appUrl, cdp]) if (await answers(url)) throw new Error(`${url} already answers: stop what serves it first`);
const profile = mkdtempSync(join(tmpdir(), 'syncline-e2e-'));
const children: { child: ChildProcess; ended: Promise<number | null> }[] = [];

/** Starts `command`, resolving with its exit code; listening from the start, so an early exit or a failed start is never missed. */
function start(command: string, args: string[], options: SpawnOptions) {
  const child = spawn(command, args, options);
  const ended = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', resolve);
  });
  children.push({ child, ended });
  return ended;
}

/** Resolves once `url` answers, throwing if the process meant to serve it ends first. */
const serving = (ended: Promise<number | null>, url: string, seconds: number) =>
  Promise.race([
    answered(url, seconds),
    ended.then((code) => {
      throw new Error(`exited with ${code} before ${url} answered`);
    }),
  ]);

try {
  // CI keeps Metro from watching files and prompting; its errors show, so a broken bundle does not surface only as a timeout.
  const metro = start(join(app, 'node_modules/.bin/expo'), ['start', '--web', '--port', new URL(appUrl).port], {
    cwd: app,
    env: { ...process.env, CI: '1' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  await serving(metro, appUrl, 300);
  // A mock keychain and a basic password store keep the browser off the login keychain.
  const args = [
    '--guest',
    `--remote-debugging-port=${debugging}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--use-mock-keychain',
    '--password-store=basic',
    appUrl,
  ];
  await serving(start(browser, args, { stdio: 'ignore' }), cdp, 60);
  const code = await start('argent', ['e2e', 'run', join(app, 'opfs.yaml'), '--device', `chromium-cdp-${debugging}`], { stdio: 'inherit' });
  process.exitCode = code ?? 1;
} finally {
  // The browser writes its profile until it exits; a process ignoring the request to stop is killed after 10 seconds.
  await Promise.all(
    children.map(async ({ child, ended }) => {
      const settled = ended.then(
        () => true,
        () => true,
      );
      child.kill();
      if (!(await Promise.race([settled, delay(10_000).then(() => false)]))) child.kill('SIGKILL');
      await settled;
    }),
  );
  rmSync(profile, { recursive: true, force: true });
}
