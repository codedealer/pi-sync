import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const packageName = '@earendil-works/pi-coding-agent';




async function fixture(t, { policy = 7, includePolicy = true, versions = ['1.2.0', '1.3.0'], managerBehavior = '', manager = 'npm' } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-sync-pi-update-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'setup');
  const agentDir = path.join(root, 'agent');
  const prefix = path.join(root, 'npm-prefix');
  const isWindows = process.platform === 'win32';
  const nestedPnpmRoot = manager === 'pnpm' && !isWindows;
  const globalRoot = isWindows ? path.join(prefix, 'node_modules') : nestedPnpmRoot ? path.join(prefix, 'global', 'v11') : path.join(prefix, 'lib', 'node_modules');
  // pnpm's global store is content-addressed: every install creates a new
  // store entry (version and generation in the path) and re-points a stable
  // node_modules link, so the package root moves on every install — even for
  // the same version.
  const pnpmStore = nestedPnpmRoot ? path.join(globalRoot, 'store', 'v11', 'links', ...packageName.split('/')) : null;
  const pnpmLink = nestedPnpmRoot ? path.join(globalRoot, 'node_modules', ...packageName.split('/')) : null;
  const packageRoot = nestedPnpmRoot ? pnpmLink : path.join(globalRoot, ...packageName.split('/'));
  const executableDir = isWindows ? prefix : path.join(prefix, 'bin');
  const fakeBin = path.join(root, 'fake-bin');
  const metadataPath = path.join(root, 'metadata.json');
  const log = path.join(root, 'manager.log');
  await fs.mkdir(repo, { recursive: true });
  await fs.mkdir(agentDir, { recursive: true });
  const packageDir = nestedPnpmRoot ? path.join(pnpmStore, '1.0.0', 'gen0') : packageRoot;
  await fs.mkdir(path.join(packageDir, 'dist'), { recursive: true });
  await fs.mkdir(executableDir, { recursive: true });
  await fs.mkdir(fakeBin, { recursive: true });
  const manifestPolicy = typeof policy === 'object' ? policy : { minimumReleaseAgeDays: policy };
  const manifest = { schemaVersion: 1, resources: [], dependencies: [], ...(includePolicy ? { policy: manifestPolicy } : {}) };
  const lock = { schemaVersion: 1, packages: [] };
  await fs.writeFile(path.join(repo, 'pi-sync.json'), JSON.stringify(manifest, null, 2) + '\n');
  await fs.writeFile(path.join(repo, 'pi-sync.lock.json'), JSON.stringify(lock, null, 2) + '\n');
  const originalRepoFiles = await snapshotRepo(repo);
  const cliContents = '#!/usr/bin/env node\n';
  await fs.writeFile(path.join(packageDir, 'dist', 'cli.js'), cliContents, { mode: 0o755 });
  const pkgJson = { name: packageName, version: '1.0.0', bin: { pi: 'dist/cli.js' } };
  await fs.writeFile(path.join(packageDir, 'package.json'), JSON.stringify(pkgJson));
  if (nestedPnpmRoot) {
    await fs.mkdir(path.dirname(pnpmLink), { recursive: true });
    await fs.symlink(packageDir, pnpmLink);
  }
  if (isWindows) {
    const relativeBin = path.relative(executableDir, path.join(packageRoot, 'dist', 'cli.js')).split(path.sep).join('\\');
    const shim = [
      '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0',
      'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"',
      '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', `"%_prog%" "%dp0%\\${relativeBin}" %*`,
    ].join('\r\n') + '\r\n';
    await fs.writeFile(path.join(executableDir, 'pi.cmd'), shim);
  } else if (manager === 'pnpm') {
    // pnpm's launcher is a generated script; its content is irrelevant to
    // manager-identity detection, so the fixture writes a plain script.
    await fs.writeFile(path.join(executableDir, 'pi'), '#!/bin/sh\n', { mode: 0o755 });
  } else {
    await fs.symlink(path.join(packageRoot, 'dist', 'cli.js'), path.join(executableDir, 'pi'));
  }
  const times = {};
  const packageVersions = {};
  const now = Date.now();
  for (const version of versions) {
    packageVersions[version] = { name: packageName, version };
    times[version] = new Date(now - (version === versions.at(-1) ? 1 : 9) * 24 * 60 * 60 * 1000).toISOString();
  }
  await fs.writeFile(metadataPath, JSON.stringify({ name: packageName, versions: packageVersions, time: times }));
  const managerScript = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.PI_MANAGER_LOG, args.join(' ') + '\\n');
const selectedPnpmBin = process.env.PNPM_HOME ? (process.platform === 'win32' ? process.env.PNPM_HOME : path.join(process.env.PNPM_HOME, 'bin')) : null;
const selectedBinOnPath = selectedPnpmBin ? (process.env.PATH || '').split(path.delimiter).includes(selectedPnpmBin) : false;
fs.appendFileSync(process.env.PI_MANAGER_ENV_LOG, JSON.stringify({ manager: path.basename(process.argv[1]).replace(/-script\\.cjs$/, ''), args, pnpmHome: process.env.PNPM_HOME || null, selectedBinOnPath }) + '\\n');
if (process.env.PNPM_HOME && process.env.PNPM_HOME !== process.env.PI_PREFIX) process.exit(1);
if (process.env.PNPM_HOME && !selectedBinOnPath) process.exit(1);
if (args[0] === 'root' && args[1] === '--global') { console.log(process.env.PI_GLOBAL_ROOT); process.exit(0); }
if (args[0] === 'list' && args[1] === '--global' && args[2] === '--depth' && args[3] === '0' && args[4] === '--json') { console.log(JSON.stringify([{ dependencies: { [${JSON.stringify(packageName)}]: { path: process.env.PI_PACKAGE_PATH } } }])); process.exit(0); }
if (args[0] === 'prefix' && args[1] === '--global') { console.log(process.env.PI_PREFIX); process.exit(0); }
if (args[0] === 'bin' && args[1] === '--global') { console.log(process.env.PI_GLOBAL_BIN); process.exit(0); }
if (args[0] !== process.env.PI_INSTALL_COMMAND || !args.includes('--global')) process.exit(3);
if (process.env.PI_READ_ONLY === '1') { console.error('EACCES: selected pnpm home is read-only'); process.exit(1); }
const spec = args.at(-1);
const version = spec.slice(spec.lastIndexOf('@') + 1);
let pkg;
let metadata;
if (process.env.PI_PNPM_STORE) {
  // Model the content-addressed store: a new entry per install, link re-pointed.
  const link = process.env.PI_PNPM_LINK;
  const genFile = process.env.PI_MANAGER_LOG + '.gen';
  const gen = Number(fs.existsSync(genFile) ? fs.readFileSync(genFile, 'utf8').trim() : '0') + 1;
  fs.writeFileSync(genFile, String(gen));
  pkg = path.join(process.env.PI_PNPM_STORE, version, 'gen' + gen);
  fs.cpSync(fs.realpathSync(link), pkg, { recursive: true });
  metadata = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8'));
  ${managerBehavior}
  metadata.version = version; fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify(metadata));
  fs.rmSync(link, { force: true }); fs.symlinkSync(pkg, link);
  process.exit(0);
}
pkg = process.env.PI_PACKAGE_ROOT;
metadata = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8'));
${managerBehavior}
metadata.version = version; fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify(metadata));
process.exit(0);
`;
  if (isWindows) {
    await fs.writeFile(path.join(fakeBin, `${manager}-script.cjs`), managerScript);
    await fs.writeFile(path.join(fakeBin, `${manager}.cmd`), `@ECHO off\r\nnode "%~dp0${manager}-script.cjs" %*\r\n`);
  } else {
    await fs.writeFile(path.join(fakeBin, manager), managerScript, { mode: 0o755 });
  }
  const preload = path.join(root, 'registry-hook.mjs');
  await fs.writeFile(preload, `import fs from 'node:fs';
const nativeFetch = globalThis.fetch;
let registryFetchCount = 0;
globalThis.fetch = async (url, options) => {
  if (!String(url).startsWith('https://registry.npmjs.org/')) return nativeFetch(url, options);
  if (process.env.PI_METADATA_FAIL) throw new Error('test registry unavailable');
  registryFetchCount++;
  if (process.env.PI_POLICY_CHANGE_FETCH === String(registryFetchCount)) {
    const manifest = JSON.parse(fs.readFileSync(process.env.PI_SETUP_MANIFEST, 'utf8'));
    manifest.policy.minimumReleaseAgeDays++;
    fs.writeFileSync(process.env.PI_SETUP_MANIFEST, JSON.stringify(manifest));
  }
  if (process.env.PI_PACKAGE_CHANGE_FETCH === String(registryFetchCount)) {
    const pkg = JSON.parse(fs.readFileSync(process.env.PI_PACKAGE_JSON, 'utf8'));
    pkg.version = '1.1.0';
    fs.writeFileSync(process.env.PI_PACKAGE_JSON, JSON.stringify(pkg));
  }
  if (process.env.PI_CANDIDATE_CHANGE_FETCH === String(registryFetchCount)) {
    const metadata = JSON.parse(fs.readFileSync(process.env.PI_METADATA, 'utf8'));
    metadata.time['1.3.0'] = new Date(Date.now() - 9 * 24 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(process.env.PI_METADATA, JSON.stringify(metadata));
  }
  return new Response(fs.readFileSync(process.env.PI_METADATA), { status: 200, headers: { 'content-type': 'application/json' } });
};
`);
  const env = {
    ...process.env,
    PATH: `${executableDir}${path.delimiter}${fakeBin}${path.delimiter}${process.env.PATH}`,
    PI_GLOBAL_ROOT: globalRoot,
    PI_PREFIX: prefix,
    PI_PACKAGE_PATH: packageRoot,
    PI_PACKAGE_ROOT: packageRoot,
    ...(nestedPnpmRoot ? { PI_PNPM_STORE: pnpmStore, PI_PNPM_LINK: pnpmLink } : {}),
    PI_GLOBAL_BIN: executableDir,
    PI_INSTALL_COMMAND: manager === 'npm' ? 'install' : 'add',
    PI_METADATA: metadataPath,
    PI_MANAGER_LOG: log,
    PI_MANAGER_ENV_LOG: path.join(root, 'manager-env.jsonl'),
    PNPM_HOME: undefined,
    PI_SETUP_MANIFEST: path.join(repo, 'pi-sync.json'),
    PI_PACKAGE_JSON: path.join(packageRoot, 'package.json'),
    PI_OTHER_ROOT: path.join(root, 'other-global-root'),
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
  };
  return { root, repo, agentDir, prefix, executableDir, packageRoot, originalRepoFiles, env, log, metadataPath, fakeBin, managerScript };
}

async function addFakeManager(f, manager) {
  if (process.platform === 'win32') {
    await fs.writeFile(path.join(f.fakeBin, `${manager}-script.cjs`), f.managerScript);
    await fs.writeFile(path.join(f.fakeBin, `${manager}.cmd`), `@ECHO off\r\nnode "%~dp0${manager}-script.cjs" %*\r\n`);
  } else {
    await fs.writeFile(path.join(f.fakeBin, manager), f.managerScript, { mode: 0o755 });
  }
}

async function snapshotRepo(repo) {
  const result = {};
  for (const name of ['pi-sync.json', 'pi-sync.lock.json']) result[name] = await fs.readFile(path.join(repo, name));
  return result;
}


function run(args, env) {
  const jsonArgs = args.includes('--json') ? args : [...args, '--json'];
  return spawnSync(process.execPath, [cli, ...jsonArgs], { encoding: 'utf8', env });
}

function runAsync(args, env) {
  return new Promise((resolve, reject) => {
    const jsonArgs = args.includes('--json') ? args : [...args, '--json'];
    const child = spawn(process.execPath, [cli, ...jsonArgs], { encoding: 'utf8', env });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function json(result) {
  assert.equal(result.error, undefined, result.error?.message);
  return JSON.parse(result.stdout);
}

async function managerCalls(log) {
  return (await fs.readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);
}



test('pi-update previews newest mature stable Pi version read-only', async (t) => {
  const f = await fixture(t);
  const result = run(['pi-update', '--dry-run', '--repo', f.repo, '--agent-dir', f.agentDir], f.env);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const output = json(result);
  assert.equal(output.command, 'pi-update');
  assert.equal(output.mode, 'preview');
  assert.equal(output.localVersion, '1.0.0');
  assert.equal(output.installationMethod, 'npm');
  assert.equal(output.minimumReleaseAgeDays, 7);
  assert.equal(output.policySource, 'setup repository pi-sync.json');
  assert.equal(output.candidate.version, '1.2.0');
  // The fixture publishes 1.2.0 at now − 9d, but the wall clock can step
  // between fixture creation and the CLI's Date.now(); assert with tolerance.
  assert.ok(output.candidate.ageDays > 8.9 && output.candidate.ageDays < 9.1, `ageDays ${output.candidate.ageDays} should be approximately 9`);
  assert.deepEqual(await snapshotRepo(f.repo), f.originalRepoFiles);
  assert.equal(await fs.readFile(path.join(f.packageRoot, 'package.json'), 'utf8').then((text) => JSON.parse(text).version), '1.0.0');
  assert.deepEqual(await managerCalls(f.log), ['root --global', 'prefix --global']);
});

test('pi-update accepts validated release-age exemptions without applying them to Pi eligibility', async (t) => {
  const f = await fixture(t, { policy: { minimumReleaseAgeDays: 7, releaseAgeExemptions: ['owner/repository'] } });
  const result = run(['pi-update', '--dry-run', '--repo', f.repo, '--agent-dir', f.agentDir], f.env);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const output = json(result);
  assert.equal(output.minimumReleaseAgeDays, 7);
  // 1.3.0 is only two days old; the GitHub exemption must not make it eligible.
  assert.equal(output.candidate.version, '1.2.0');
  assert.deepEqual(await snapshotRepo(f.repo), f.originalRepoFiles);
});

test('pi-update applies with minimum release age and release-age exemptions together', async (t) => {
  const f = await fixture(t, { policy: { minimumReleaseAgeDays: 7, releaseAgeExemptions: ['owner/repository'] } });
  const result = run(['pi-update', '--repo', f.repo, '--agent-dir', f.agentDir], f.env);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const output = json(result);
  assert.equal(output.mode, 'applied');
  assert.equal(output.minimumReleaseAgeDays, 7);
  assert.equal(output.installedVersion, '1.2.0');
  assert.equal(await fs.readFile(path.join(f.packageRoot, 'package.json'), 'utf8').then((text) => JSON.parse(text).version), '1.2.0');
  assert.equal((await managerCalls(f.log)).filter((call) => call.startsWith('install ')).length, 1);
  assert.deepEqual(await snapshotRepo(f.repo), f.originalRepoFiles);
});
test('pi-update defaults to a seven-day minimum when policy is absent', async (t) => {
  const f = await fixture(t, { includePolicy: false });
  const result = run(['pi-update', '--dry-run', '--repo', f.repo, '--agent-dir', f.agentDir], f.env);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(json(result).minimumReleaseAgeDays, 7);
  assert.deepEqual(await snapshotRepo(f.repo), f.originalRepoFiles);
});


test('pi-update rejects malformed release-age exemptions and unsupported policy keys closed', async (t) => {
  for (const policy of [
    { minimumReleaseAgeDays: 7, releaseAgeExemptions: ['not-an-identity'] },
    { minimumReleaseAgeDays: 7, releaseAgeExemptions: ['owner/repository', 'owner/repository'] },
    { minimumReleaseAgeDays: 7, releaseAgeExemptions: 'owner/repository' },
    { minimumReleaseAgeDays: 7, releaseAgeExemptions: ['owner/repo', 42] },
    { minimumReleaseAgeDays: 7, releaseAgeExemptions: [], unexpected: true },
  ]) {
    const f = await fixture(t, { policy });
    const result = run(['pi-update', '--dry-run', '--repo', f.repo, '--agent-dir', f.agentDir], f.env);
    assert.notEqual(result.status, 0);
    assert.match(json(result).error, /minimumReleaseAgeDays.*releaseAgeExemptions.*stopped closed/);
    assert.equal((await managerCalls(f.log)).some((call) => /^(install|add) /.test(call)), false);
    assert.deepEqual(await snapshotRepo(f.repo), f.originalRepoFiles);
  }
});

test('pi-update installs the exact rechecked version with scripts disabled', async (t) => {
  const f = await fixture(t);
  const result = run(['pi-update', '--repo', f.repo, '--agent-dir', f.agentDir], f.env);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const output = json(result);
  assert.equal(output.mode, 'applied');
  assert.equal(output.installedVersion, '1.2.0');
  assert.equal(await fs.readFile(path.join(f.packageRoot, 'package.json'), 'utf8').then((text) => JSON.parse(text).version), '1.2.0');
  const calls = await managerCalls(f.log);
  assert.equal(calls.filter((call) => call.startsWith('install ')).length, 1);
  assert.match(calls.find((call) => call.startsWith('install ')), /--ignore-scripts/);
  assert.match(calls.find((call) => call.startsWith('install ')), /@earendil-works\/pi-coding-agent@1\.2\.0$/);
  assert.doesNotMatch(calls.join('\n'), /pi update|--minimum-release-age|--age=0|--min-release-age=0/);
  assert.deepEqual(await snapshotRepo(f.repo), f.originalRepoFiles);
});

test('a too-young newest release is not proposed and a machine age override is rejected', async (t) => {
  const f = await fixture(t, { versions: ['1.2.0', '1.3.0'] });
  const preview = run(['pi-update', '--dry-run', '--repo', f.repo, '--agent-dir', f.agentDir], f.env);
  assert.equal(json(preview).candidate.version, '1.2.0');
  const noOverride = run(['pi-update', '--dry-run', '--minimum-release-age-days', '0', '--repo', f.repo], f.env);
  assert.notEqual(noOverride.status, 0);
  assert.match(json(noOverride).error, /Unknown option/);
  const f2 = await fixture(t, { versions: ['1.3.0'] });
  const onlyYoung = run(['pi-update', '--dry-run', '--repo', f2.repo, '--agent-dir', f2.agentDir], f2.env);
  assert.equal(json(onlyYoung).candidate, null);
});

test('missing or malformed publication timestamps stop discovery closed', async (t) => {
  const f = await fixture(t);
  const metadata = JSON.parse(await fs.readFile(f.metadataPath, 'utf8'));
  delete metadata.time['1.2.0'];
  await fs.writeFile(f.metadataPath, JSON.stringify(metadata));
  const result = run(['pi-update', '--dry-run', '--repo', f.repo, '--agent-dir', f.agentDir], f.env);
  assert.notEqual(result.status, 0);
  assert.match(json(result).error, /timestamp.*stopped closed/i);
  assert.deepEqual(await managerCalls(f.log), ['root --global', 'prefix --global']);
  assert.deepEqual(await snapshotRepo(f.repo), f.originalRepoFiles);
});

test('malformed, non-canonical, and future publication timestamps stop discovery closed', async (t) => {
  const invalidTimes = ['not-an-iso-date', '2024-02-31T12:00:00.000Z', new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()];
  for (const publishedAt of invalidTimes) {
    const f = await fixture(t);
    const metadata = JSON.parse(await fs.readFile(f.metadataPath, 'utf8'));
    metadata.time['1.2.0'] = publishedAt;
    await fs.writeFile(f.metadataPath, JSON.stringify(metadata));
    const result = run(['pi-update', '--dry-run', '--repo', f.repo, '--agent-dir', f.agentDir], f.env);
    assert.notEqual(result.status, 0);
    assert.match(json(result).error, /timestamp.*stopped closed/i);
    assert.equal((await managerCalls(f.log)).some((call) => /^(install|add) /.test(call)), false);
    assert.deepEqual(await snapshotRepo(f.repo), f.originalRepoFiles);
  }
});

test('registry transport errors fail closed with an operational error envelope', async (t) => {
  const f = await fixture(t);
  const result = run(['pi-update', '--dry-run', '--repo', f.repo, '--agent-dir', f.agentDir], { ...f.env, PI_METADATA_FAIL: '1' });
  assert.equal(result.status, 1);
  const output = json(result);
  assert.equal(output.errorCode, 'OPERATION_FAILED');
  assert.match(output.error, /Could not read official npm Pi release metadata.*update discovery stopped closed/);
  assert.equal((await managerCalls(f.log)).some((call) => /^(install|add) /.test(call)), false);
  assert.deepEqual(await snapshotRepo(f.repo), f.originalRepoFiles);
});

test('a failed install attempts and verifies rollback without modifying the setup repository', async (t) => {
  const behavior = `const marker = process.env.PI_MANAGER_LOG + '.first'; if (!fs.existsSync(marker)) { fs.writeFileSync(marker, '1'); metadata.version = version; fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify(metadata)); process.exit(9); }`;
  const f = await fixture(t, { managerBehavior: behavior });
  const result = run(['pi-update', '--repo', f.repo, '--agent-dir', f.agentDir], f.env);
  assert.notEqual(result.status, 0);
  assert.match(json(result).error, /previous Pi version 1\.0\.0 was restored and verified/);
  assert.equal(await fs.readFile(path.join(f.packageRoot, 'package.json'), 'utf8').then((text) => JSON.parse(text).version), '1.0.0');
  const calls = await managerCalls(f.log);
  assert.ok(calls.some((call) => call.endsWith('@earendil-works/pi-coding-agent@1.2.0')));
  assert.ok(calls.some((call) => call.endsWith('@earendil-works/pi-coding-agent@1.0.0')));
  assert.deepEqual(await snapshotRepo(f.repo), f.originalRepoFiles);
});

test('verifiable global pnpm installations use pnpm add with scripts disabled', async (t) => {
  const f = await fixture(t, { manager: 'pnpm' });
  const before = process.platform === 'win32' ? undefined : await fs.realpath(f.packageRoot);
  const result = run(['pi-update', '--repo', f.repo, '--agent-dir', f.agentDir], f.env);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const output = json(result);
  assert.equal(output.installationMethod, 'pnpm');
  assert.equal(output.installedVersion, '1.2.0');
  const calls = await managerCalls(f.log);
  if (process.platform !== 'win32') {
    assert.ok(calls.includes('list --global --depth 0 --json'), 'pnpm global package path is resolved from its nested virtual store');
    // The content-addressed store relocated the package; verification must
    // still pass because ownership, launcher, method, and version are intact.
    const after = await fs.realpath(f.packageRoot);
    assert.notEqual(after, before, 'pnpm store entry moved on install');
    assert.ok(after.includes(path.sep + '1.2.0' + path.sep), after);
    assert.equal(await fs.readFile(path.join(f.packageRoot, 'package.json'), 'utf8').then((text) => JSON.parse(text).version), '1.2.0');
  }
  assert.ok(calls.some((call) => call.startsWith('add --global --ignore-scripts')));
  assert.deepEqual(await snapshotRepo(f.repo), f.originalRepoFiles);
});
test('PI_SYNC_PI_PNPM_HOME scopes Pi Update discovery and apply to the selected pnpm installation', async (t) => {
  const f = await fixture(t, { manager: 'pnpm' });
  const originalPnpmHome = process.env.PNPM_HOME;
  const unrelatedBin = path.join(f.root, 'unrelated-bin');
  await fs.mkdir(unrelatedBin);
  await fs.writeFile(path.join(unrelatedBin, process.platform === 'win32' ? 'pi.cmd' : 'pi'), 'unrelated launcher');
  const incomingPath = f.env.PATH.split(path.delimiter).filter((entry) => entry !== f.executableDir).join(path.delimiter);
  const env = { ...f.env, PATH: `${unrelatedBin}${path.delimiter}${incomingPath}`, PI_SYNC_PI_PNPM_HOME: f.prefix };
  const preview = run(['pi-update', '--dry-run', '--repo', f.repo, '--agent-dir', f.agentDir], env);
  assert.equal(preview.status, 0, preview.stderr + preview.stdout);
  assert.equal(json(preview).localVersion, '1.0.0');
  assert.equal(json(preview).installationMethod, 'pnpm');
  const applied = run(['pi-update', '--repo', f.repo, '--agent-dir', f.agentDir], env);
  assert.equal(applied.status, 0, applied.stderr + applied.stdout);
  assert.equal(json(applied).installedVersion, '1.2.0');
  const calls = (await fs.readFile(path.join(f.root, 'manager-env.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(calls.length > 0);
  assert.ok(calls.every((call) => call.pnpmHome === f.prefix), JSON.stringify(calls));
  assert.ok(calls.every((call) => call.selectedBinOnPath), JSON.stringify(calls));
  assert.equal(process.env.PNPM_HOME, originalPnpmHome, 'the caller environment is not mutated');
});

test('PI_SYNC_PI_PNPM_HOME updates only its selected installation when another Pi is first on PATH', async (t) => {
  const selected = await fixture(t, { manager: 'pnpm' });
  const other = await fixture(t, { manager: 'npm' });
  const otherPackageBefore = await fs.readFile(path.join(other.packageRoot, 'package.json'), 'utf8');
  const otherLauncher = await fs.realpath(path.join(other.executableDir, process.platform === 'win32' ? 'pi.cmd' : 'pi'));
  const env = {
    ...selected.env,
    PATH: [other.executableDir, selected.executableDir, selected.fakeBin, other.fakeBin, process.env.PATH].join(path.delimiter),
    PI_SYNC_PI_PNPM_HOME: selected.prefix,
  };
  const result = run(['pi-update', '--repo', selected.repo, '--agent-dir', selected.agentDir], env);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(json(result).installedVersion, '1.2.0');
  assert.equal(await fs.readFile(path.join(selected.packageRoot, 'package.json'), 'utf8').then((text) => JSON.parse(text).version), '1.2.0');
  assert.equal(await fs.readFile(path.join(other.packageRoot, 'package.json'), 'utf8'), otherPackageBefore);
  assert.equal(await fs.realpath(path.join(other.executableDir, process.platform === 'win32' ? 'pi.cmd' : 'pi')), otherLauncher);
  const calls = (await fs.readFile(path.join(selected.root, 'manager-env.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(calls.length > 0);
  assert.ok(calls.every((call) => call.manager === 'pnpm' && call.pnpmHome === selected.prefix && call.selectedBinOnPath), JSON.stringify(calls));
});

test('PI_SYNC_PI_PNPM_HOME previews read-only home and apply fails without changing either installation', async (t) => {
  const selected = await fixture(t, { manager: 'pnpm' });
  const other = await fixture(t, { manager: 'npm' });
  const selectedBefore = await fs.readFile(path.join(selected.packageRoot, 'package.json'), 'utf8');
  const otherBefore = await fs.readFile(path.join(other.packageRoot, 'package.json'), 'utf8');
  const launcherName = process.platform === 'win32' ? 'pi.cmd' : 'pi';
  const selectedLauncherPath = path.join(selected.executableDir, launcherName);
  const otherLauncherPath = path.join(other.executableDir, launcherName);
  const selectedLauncherBefore = await fs.realpath(selectedLauncherPath);
  const otherLauncherBefore = await fs.realpath(otherLauncherPath);
  const env = { ...selected.env, PI_SYNC_PI_PNPM_HOME: selected.prefix, PI_READ_ONLY: '1' };
  const preview = run(['pi-update', '--dry-run', '--repo', selected.repo, '--agent-dir', selected.agentDir], env);
  assert.equal(preview.status, 0, preview.stderr + preview.stdout);
  assert.equal(json(preview).localVersion, '1.0.0');
  const applied = run(['pi-update', '--repo', selected.repo, '--agent-dir', selected.agentDir], env);
  assert.notEqual(applied.status, 0);
  assert.match(json(applied).error, /read-only/);
  assert.equal(await fs.readFile(path.join(selected.packageRoot, 'package.json'), 'utf8'), selectedBefore);
  assert.equal(await fs.readFile(path.join(other.packageRoot, 'package.json'), 'utf8'), otherBefore);
  assert.equal(await fs.realpath(selectedLauncherPath), selectedLauncherBefore);
  assert.equal(await fs.realpath(otherLauncherPath), otherLauncherBefore);
  const calls = (await fs.readFile(path.join(selected.root, 'manager-env.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(calls.some((call) => call.args[0] === 'add'));
  assert.ok(calls.every((call) => call.manager === 'pnpm' && call.pnpmHome === selected.prefix && call.selectedBinOnPath), JSON.stringify(calls));
});

test('PI_SYNC_PI_PNPM_HOME uses the selected home for update failure and rollback', async (t) => {
  if (process.platform === 'win32') return;
  const behavior = `const marker = process.env.PI_MANAGER_LOG + '.first'; if (!fs.existsSync(marker)) { fs.writeFileSync(marker, '1'); process.exit(9); }`;
  const selected = await fixture(t, { manager: 'pnpm', managerBehavior: behavior });
  const env = { ...selected.env, PI_SYNC_PI_PNPM_HOME: selected.prefix };
  const result = run(['pi-update', '--repo', selected.repo, '--agent-dir', selected.agentDir], env);
  assert.notEqual(result.status, 0);
  assert.match(json(result).error, /previous Pi version 1\.0\.0 was restored and verified/);
  assert.equal(await fs.readFile(path.join(selected.packageRoot, 'package.json'), 'utf8').then((text) => JSON.parse(text).version), '1.0.0');
  const calls = (await fs.readFile(path.join(selected.root, 'manager-env.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(calls.some((call) => call.args[0] === 'add' && call.args.at(-1).endsWith('@1.2.0')));
  assert.ok(calls.some((call) => call.args[0] === 'add' && call.args.at(-1).endsWith('@1.0.0')));
  assert.ok(calls.every((call) => call.manager === 'pnpm' && call.pnpmHome === selected.prefix && call.selectedBinOnPath), JSON.stringify(calls));
});

test('PI_SYNC_PI_PNPM_HOME rejects empty and relative paths before manager discovery', async (t) => {
  const f = await fixture(t, { manager: 'pnpm' });
  for (const value of ['', 'relative/pnpm']) {
    const result = run(['pi-update', '--dry-run', '--repo', f.repo, '--agent-dir', f.agentDir], { ...f.env, PI_SYNC_PI_PNPM_HOME: value });
    assert.notEqual(result.status, 0);
    assert.match(json(result).error, /PI_SYNC_PI_PNPM_HOME.*absolute path/);
  }
  const missingHome = path.join(f.root, 'missing-pnpm-home');
  const missing = run(['pi-update', '--dry-run', '--repo', f.repo, '--agent-dir', f.agentDir], { ...f.env, PI_SYNC_PI_PNPM_HOME: missingHome });
  assert.notEqual(missing.status, 0);
  assert.match(json(missing).error, /PI_SYNC_PI_PNPM_HOME.*existing readable pnpm home directory/);
  const unmanagedHome = path.join(f.root, 'unmanaged-pnpm-home');
  await fs.mkdir(unmanagedHome);
  const unmanaged = run(['pi-update', '--dry-run', '--repo', f.repo, '--agent-dir', f.agentDir], { ...f.env, PI_SYNC_PI_PNPM_HOME: unmanagedHome });
  assert.notEqual(unmanaged.status, 0);
  assert.match(json(unmanaged).error, /does not contain a verifiable global pnpm installation/);
  const calls = await managerCalls(f.log);
  assert.ok(calls.length > 0);
  assert.ok(calls.every((call) => call.startsWith('root --global') || call.startsWith('bin --global')));
});

test('pnpm rollback verifies when the content-addressed store relocates the same version', async (t) => {
  if (process.platform === 'win32') return;
  // The first install attempt dies after creating its store entry but before
  // re-pointing the link; the rollback then reinstalls the same version at a
  // brand-new store path. Verification must treat the moved path as valid.
  const behavior = `const marker = process.env.PI_MANAGER_LOG + '.first'; if (!fs.existsSync(marker)) { fs.writeFileSync(marker, '1'); process.exit(9); }`;
  const f = await fixture(t, { manager: 'pnpm', managerBehavior: behavior });
  const before = await fs.realpath(f.packageRoot);
  const result = run(['pi-update', '--repo', f.repo, '--agent-dir', f.agentDir], f.env);
  assert.notEqual(result.status, 0);
  assert.match(json(result).error, /previous Pi version 1\.0\.0 was restored and verified/);
  const after = await fs.realpath(f.packageRoot);
  assert.notEqual(after, before, 'rollback installed the same version at a new store path');
  assert.ok(after.includes(path.sep + '1.0.0' + path.sep), after);
  assert.equal(await fs.readFile(path.join(f.packageRoot, 'package.json'), 'utf8').then((text) => JSON.parse(text).version), '1.0.0');
  const calls = await managerCalls(f.log);
  assert.ok(calls.some((call) => call.endsWith('@earendil-works/pi-coding-agent@1.2.0')));
  assert.ok(calls.some((call) => call.endsWith('@earendil-works/pi-coding-agent@1.0.0')));
  assert.deepEqual(await snapshotRepo(f.repo), f.originalRepoFiles);
});

test('stripExtendedPrefix removes Windows extended-length prefixes and restores UNC form', async () => {
  const { stripExtendedPrefix } = await import('../dist/cli/commands/pi-update.js');
  assert.equal(stripExtendedPrefix('\\\\?\\C:\\Users\\me\\node_modules'), 'C:\\Users\\me\\node_modules');
  assert.equal(stripExtendedPrefix('\\\\?\\UNC\\server\\share\\pkg'), '\\\\server\\share\\pkg');
  assert.equal(stripExtendedPrefix('//?/C:/Users/me/pkg'), 'C:/Users/me/pkg');
  assert.equal(stripExtendedPrefix('//?/UNC/server/share/pkg'), '\\\\server/share/pkg');
  assert.equal(stripExtendedPrefix('C:\\Users\\me\\pkg'), 'C:\\Users\\me\\pkg');
  assert.equal(stripExtendedPrefix('/home/me/pkg'), '/home/me/pkg');
});

test('pnpm detection accepts an extended-length package path on Windows', async (t) => {
  if (process.platform !== 'win32') return; // pnpm emits \\?\ prefixed JSON paths only on Windows
  // pnpm reports the package with the extended-length prefix while pnpm root
  // --global resolves without it; the containment check must still see the
  // package as inside the root.
  const f = await fixture(t, { manager: 'pnpm' });
  const storePkg = path.join(f.env.PI_GLOBAL_ROOT, '1970-testgen', 'node_modules', ...packageName.split('/'));
  await fs.mkdir(path.dirname(storePkg), { recursive: true });
  await fs.rename(f.packageRoot, storePkg);
  const result = run(['pi-update', '--dry-run', '--repo', f.repo, '--agent-dir', f.agentDir], { ...f.env, PI_PACKAGE_PATH: `\\\\?\\${storePkg}` });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const output = json(result);
  assert.equal(output.mode, 'preview');
  assert.equal(output.installationMethod, 'pnpm');
  assert.equal(output.localVersion, '1.0.0');
  assert.ok((await managerCalls(f.log)).includes('list --global --depth 0 --json'), 'package path is resolved from pnpm JSON output');

  // The containment check is preserved: a prefixed path outside the global
  // root is still not verifiably managed.
  const f2 = await fixture(t, { manager: 'pnpm' });
  const outsidePkg = path.join(f2.root, 'outside', 'node_modules', ...packageName.split('/'));
  await fs.mkdir(path.dirname(outsidePkg), { recursive: true });
  await fs.rename(f2.packageRoot, outsidePkg);
  const outside = run(['pi-update', '--dry-run', '--repo', f2.repo, '--agent-dir', f2.agentDir], { ...f2.env, PI_PACKAGE_PATH: `\\\\?\\${outsidePkg}` });
  assert.notEqual(outside.status, 0);
  assert.match(json(outside).error, /not verifiably managed by global npm or pnpm/);
});

test('a pi launcher not provided by a package manager and invalid repository age policies fail closed', async (t) => {
  const f = await fixture(t);
  const rogueDir = path.join(f.root, 'rogue-bin');
  await fs.mkdir(rogueDir);
  const rogueName = process.platform === 'win32' ? 'pi.cmd' : 'pi';
  await fs.writeFile(path.join(rogueDir, rogueName), process.platform === 'win32' ? '@ECHO off\r\necho rogue\r\n' : '#!/bin/sh\necho rogue\n', { mode: 0o755 });
  const unsupported = run(['pi-update', '--dry-run', '--repo', f.repo, '--agent-dir', f.agentDir], { ...f.env, PATH: `${rogueDir}${path.delimiter}${f.env.PATH}` });
  assert.notEqual(unsupported.status, 0);
  assert.match(json(unsupported).error, /not verifiably managed by global npm or pnpm/);

  const f2 = await fixture(t);
  const manifestPath = path.join(f2.repo, 'pi-sync.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  manifest.policy.minimumReleaseAgeDays = 1;
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  const invalidPolicy = run(['pi-update', '--dry-run', '--repo', f2.repo, '--agent-dir', f2.agentDir], f2.env);
  assert.notEqual(invalidPolicy.status, 0);
  assert.match(json(invalidPolicy).error, /at least seven days/);
});

test('ambiguous managers and packages outside global roots fail closed', async (t) => {
  const ambiguous = await fixture(t);
  await addFakeManager(ambiguous, 'pnpm');
  const ambiguousResult = run(['pi-update', '--dry-run', '--repo', ambiguous.repo, '--agent-dir', ambiguous.agentDir], ambiguous.env);
  assert.notEqual(ambiguousResult.status, 0);
  assert.match(json(ambiguousResult).error, /matches multiple global package managers/);

  const unmanaged = await fixture(t);
  await fs.mkdir(unmanaged.env.PI_OTHER_ROOT, { recursive: true });
  const unmanagedResult = run(['pi-update', '--dry-run', '--repo', unmanaged.repo, '--agent-dir', unmanaged.agentDir], { ...unmanaged.env, PI_GLOBAL_ROOT: unmanaged.env.PI_OTHER_ROOT });
  assert.notEqual(unmanagedResult.status, 0);
  assert.match(json(unmanagedResult).error, /not verifiably managed by global npm or pnpm/);
});

test('apply fails closed when policy, installation, or candidate changes during the locked recheck', async (t) => {
  const policy = await fixture(t);
  const policyResult = run(['pi-update', '--repo', policy.repo, '--agent-dir', policy.agentDir], { ...policy.env, PI_POLICY_CHANGE_FETCH: '1' });
  assert.notEqual(policyResult.status, 0);
  assert.match(json(policyResult).error, /release-age policy changed/);
  assert.equal((await managerCalls(policy.log)).some((call) => /^(install|add) /.test(call)), false);

  const installation = await fixture(t);
  const installationResult = run(['pi-update', '--repo', installation.repo, '--agent-dir', installation.agentDir], { ...installation.env, PI_PACKAGE_CHANGE_FETCH: '1' });
  assert.notEqual(installationResult.status, 0);
  assert.match(json(installationResult).error, /local Pi installation changed/);
  assert.equal((await managerCalls(installation.log)).some((call) => /^(install|add) /.test(call)), false);

  const candidate = await fixture(t);
  const candidateResult = run(['pi-update', '--repo', candidate.repo, '--agent-dir', candidate.agentDir], { ...candidate.env, PI_CANDIDATE_CHANGE_FETCH: '2' });
  assert.notEqual(candidateResult.status, 0);
  assert.match(json(candidateResult).error, /release eligibility changed/);
  assert.equal((await managerCalls(candidate.log)).some((call) => /^(install|add) /.test(call)), false);
});

test('simultaneous pi-update applies do not race the host installation', async (t) => {
  const f = await fixture(t, { managerBehavior: "if (version === '1.2.0') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3200);" });
  const args = ['pi-update', '--repo', f.repo, '--agent-dir', f.agentDir];
  const first = runAsync(args, f.env);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const second = runAsync(args, f.env);
  const results = await Promise.all([first, second]);
  assert.equal(results.filter((item) => item.status === 0).length, 1);
  assert.equal(results.filter((item) => item.status !== 0).length, 1);
  assert.equal(await fs.readFile(path.join(f.packageRoot, 'package.json'), 'utf8').then((text) => JSON.parse(text).version), '1.2.0');
  assert.equal((await managerCalls(f.log)).filter((call) => /^(install|add) /.test(call)).length, 1);
  assert.deepEqual(await snapshotRepo(f.repo), f.originalRepoFiles);
});

test('a serialized apply proceeds after the preceding operation rolls back and releases its lock', async (t) => {
  const behavior = `const marker = process.env.PI_MANAGER_LOG + '.delayed-failure'; if (version === '1.2.0' && !fs.existsSync(marker)) { fs.writeFileSync(marker, '1'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200); process.exit(9); }`;
  const f = await fixture(t, { managerBehavior: behavior });
  const args = ['pi-update', '--repo', f.repo, '--agent-dir', f.agentDir];
  const first = runAsync(args, f.env);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const second = runAsync(args, f.env);
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.notEqual(firstResult.status, 0);
  assert.match(json(firstResult).error, /previous Pi version 1\.0\.0 was restored and verified/);
  assert.equal(secondResult.status, 0, secondResult.stderr + secondResult.stdout);
  assert.equal(json(secondResult).installedVersion, '1.2.0');
  assert.deepEqual(await snapshotRepo(f.repo), f.originalRepoFiles);
});

test('an unverifiable rollback is reported explicitly', async (t) => {
  const behavior = `if (version === '1.2.0') { metadata.version = version; fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify(metadata)); } process.exit(9);`;
  const f = await fixture(t, { managerBehavior: behavior });
  const result = run(['pi-update', '--repo', f.repo, '--agent-dir', f.agentDir], f.env);
  assert.notEqual(result.status, 0);
  assert.match(json(result).error, /rollback was incomplete/);
  assert.deepEqual(await snapshotRepo(f.repo), f.originalRepoFiles);
});
