import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, matchesGlob } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import ts from 'typescript';
import { expect, test } from 'vitest';
import { digestsFile, download, releaseOf } from '../src/prebuilt.mjs';
import { checkCommitMessage } from './check/commit-message.ts';
import { androidAbis, declare, iosTargets, pack, stamp, versionMessage, webFiles } from './release.ts';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

/** Serves the files of `dir` as a release, counting requests per file name. */
async function serve(dir: string, edit: (name: string, body: Buffer) => Buffer = (_, body) => body) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const name = basename(request.url ?? '');
    requests.push(name);
    try {
      response.end(edit(name, readFileSync(join(dir, name))));
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    requests,
    [Symbol.asyncDispose]: () => new Promise<void>((done) => server.close(() => done())),
  };
}

function release() {
  const sources = mkdtempSync(join(tmpdir(), 'syncline-binaries-'));
  writeFileSync(join(sources, 'a'), 'first binary');
  writeFileSync(join(sources, 'b'), 'second binary');
  const dir = mkdtempSync(join(tmpdir(), 'syncline-release-'));
  return { dir, ...pack(dir, { 'one.a': join(sources, 'a'), 'two.so': join(sources, 'b') }) };
}

test('a release packs gzipped binaries with the digests downloads check them against, writing them back byte for byte', async () => {
  const { dir, assets, digests } = release();
  expect(assets.map((path) => basename(path))).toEqual(['one.a.gz', 'two.so.gz']);
  await using server = await serve(dir);
  const out = mkdtempSync(join(tmpdir(), 'syncline-install-'));
  const binaries: [string, string][] = [
    ['one.a', join(out, 'nested/one.a')],
    ['two.so', join(out, 'two.so')],
  ];
  await download(server.base, digests, binaries);
  expect(readFileSync(join(out, 'nested/one.a'), 'utf8')).toBe('first binary');
  expect(readFileSync(join(out, 'two.so'), 'utf8')).toBe('second binary');
  // Binaries already written were verified then; later builds work offline.
  await download(server.base, digests, binaries);
  expect(server.requests).toEqual(['one.a.gz', 'two.so.gz']);
});

test('a release asset replaced by another binary, whose digest differs from the one the package records, writes nothing', async () => {
  const { dir, digests } = release();
  await using server = await serve(dir, (name, body) => (name === 'one.a.gz' ? gzipSync('another binary') : body));
  const out = mkdtempSync(join(tmpdir(), 'syncline-install-'));
  await expect(download(server.base, digests, [['one.a', join(out, 'one.a')]])).rejects.toThrow(
    /one\.a\.gz has SHA-256 \w+, but this package records \w+/,
  );
  // An asset the package records no digest for is refused the same way.
  await expect(download(server.base, {}, [['two.so', join(out, 'two.so')]])).rejects.toThrow(
    /two\.so\.gz has SHA-256 \w+, but this package records undefined/,
  );
  expect(readdirSync(out)).toEqual([]);
});

test('an asset that fails to write leaves no file behind, so a later install downloads it again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'syncline-release-'));
  writeFileSync(join(dir, 'one.a.gz'), 'not gzip');
  await using server = await serve(dir);
  const out = mkdtempSync(join(tmpdir(), 'syncline-install-'));
  const digests = { 'one.a.gz': createHash('sha256').update('not gzip').digest('hex') };
  await expect(download(server.base, digests, [['one.a', join(out, 'one.a')]])).rejects.toThrow('incorrect header check');
  expect(readdirSync(out)).toEqual([]);
});

test('a release stamps its version and digests where an install reads them, and the reset after it stamps a version without digests', () => {
  const root = mkdtempSync(join(tmpdir(), 'syncline-tree-'));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'package.json'), read('package.json'));
  const { digests } = release();
  expect(stamp(root, '1.2.3', digests)).toEqual(['package.json', 'src/prebuilt.json']);
  expect(releaseOf(root)).toEqual({ base: 'https://github.com/hht/syncline/releases/download/v1.2.3', digests });
  stamp(root, '0.0.0', {});
  expect(releaseOf(root)).toEqual({ base: 'https://github.com/hht/syncline/releases/download/v0.0.0', digests: {} });
  // This tree records digests too, none outside a release, and installs carry the file: none of the package's exclusions match it.
  expect(Object.values(releaseOf(fileURLToPath(new URL('..', import.meta.url))).digests).join()).toMatch(/^([0-9a-f]{64},?)*$/);
  const { files }: { files: string[] } = JSON.parse(read('package.json'));
  expect(files).toContain('src');
  expect(files.filter((pattern) => pattern.startsWith('!') && matchesGlob(digestsFile, pattern.slice(1)))).toEqual([]);
});

test('the commits stamping a version pass the commit message gate, naming the protected package.json in their body', () => {
  expect(checkCommitMessage(versionMessage('chore: release v0.9.0', '0.9.0'), ['package.json', digestsFile])).toEqual([]);
  expect(checkCommitMessage('chore: release v0.9.0', ['package.json', digestsFile])).toHaveLength(1);
});

test('a version without a release, which records no digests, tells to install a release tag', async () => {
  await using server = await serve(mkdtempSync(join(tmpdir(), 'syncline-empty-')));
  await expect(download(server.base, {}, [['one.a', join(tmpdir(), 'unused')]])).rejects.toThrow(
    /one\.a\.gz failed with HTTP 404\. .*install a release tag/,
  );
});

test('the build wrappers download the assets a release publishes', () => {
  const ios = read('ios/build-rust.sh');
  expect([...ios.matchAll(/targets\+=\(([\w-]+)\)/g)].map(([, target]) => target)).toEqual(iosTargets);
  expect(ios).toMatch(/"libsyncline_native-\$\{targets\[\$i\]\}\.a"/);
  const android = read('android/build.gradle');
  expect(android.match(/reactNativeArchitectures"\) \?: "([^"]+)"/)?.[1]?.split(',')).toEqual(androidAbis);
  expect(android).toMatch(/"libsyncline_native-\$\{it\}\.so"/);
  expect(read('metro.cjs')).toContain(`[${webFiles.map((file) => `'${file}'`).join(', ')}]`);
});

/**
 * Installs this package as a release carries it, beside every package this repository installs, into a new project, and returns the
 * project's directory.
 */
function installed() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  // The compiler names files by their real paths.
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'syncline-integrator-')));
  const modules = join(project, 'node_modules');
  mkdirSync(join(modules, 'syncline'), { recursive: true });
  for (const name of readdirSync(join(root, 'node_modules'))) symlinkSync(join(root, 'node_modules', name), join(modules, name));
  for (const path of ['package.json', 'src']) cpSync(join(root, path), join(modules, 'syncline', path), { recursive: true });
  declare(root, join(modules, 'syncline/types'));
  return { root, project, [Symbol.dispose]: () => rmSync(project, { recursive: true }) };
}

/** Options stricter than this repository's, without allowImportingTsExtensions, which the declarations must type-check under. */
const strictest: ts.CompilerOptions = {
  strict: true,
  noImplicitReturns: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
  noImplicitOverride: true,
  noFallthroughCasesInSwitch: true,
  noPropertyAccessFromIndexSignature: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
  verbatimModuleSyntax: true,
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.Preserve,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  noEmit: true,
};

/** Type-checks `files` in the project, returning the errors in them and in Syncline, and the Syncline files the compiler read. */
function typecheck(project: string, files: string[], options: ts.CompilerOptions) {
  const program = ts.createProgram(files, { ...strictest, ...options });
  const ours = (file: string) => !file.includes('/node_modules/') || file.includes('/node_modules/syncline/');
  const errors = ts
    .getPreEmitDiagnostics(program)
    .filter((error) => error.file === undefined || ours(error.file.fileName))
    .map((error) => `${error.file?.fileName.replace(`${project}/`, '')}: ${ts.flattenDiagnosticMessageText(error.messageText, '\n')}`);
  const read = program
    .getSourceFiles()
    .map((file) => file.fileName)
    .filter((file) => file.includes('/node_modules/syncline/'))
    .map((file) => file.slice(file.indexOf('/node_modules/syncline/') + '/node_modules/syncline/'.length).replace(/\/.*/, ''));
  return { errors, read: [...new Set(read)] };
}

test('a release declares every entry, so an integrator compiling under stricter options than its own reads no source', () => {
  using installation = installed();
  const { root, project } = installation;
  const app = join(project, 'app.ts');
  writeFileSync(
    app,
    [
      "export * as expo from 'syncline/expo';",
      "export * as react from 'syncline/react';",
      "export * as background from 'syncline/expo/background';",
    ].join('\n'),
  );
  // Only the type packages an app has, not the ones this repository's tools install.
  const device = { jsx: ts.JsxEmit.ReactJSX, lib: ['lib.esnext.d.ts', 'lib.dom.d.ts'], types: ['react'] };
  expect(typecheck(project, [app], { ...device, customConditions: ['react-native'] })).toEqual({ errors: [], read: ['types'] });
  expect(typecheck(project, [app], { ...device, customConditions: ['browser'] })).toEqual({ errors: [], read: ['types'] });
  const worker = join(project, 'worker.ts');
  writeFileSync(
    worker,
    ["export * as cloudflare from 'syncline/cloudflare';", "export * as jwt from 'syncline/cloudflare/jwt';"].join('\n'),
  );
  // The lowest lib the README asks for, with the Workers runtime types wrangler generates, without the test Worker's bindings, which import
  // the repository's source.
  const generated = readFileSync(join(root, 'test/worker/worker-configuration.d.ts'), 'utf8');
  const runtime = join(project, 'runtime.d.ts');
  writeFileSync(runtime, generated.slice(generated.indexOf('// Begin runtime types')));
  expect(typecheck(project, [runtime, worker], { lib: ['lib.es2024.d.ts'], types: [] })).toEqual({ errors: [], read: ['types'] });
});
