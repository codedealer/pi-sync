import fs from 'node:fs/promises';
import path from 'node:path';

import { acquireLock } from '../local-state.js';
import { runCommand } from '../process.js';

const PACKAGE_NAME = '@earendil-works/pi-coding-agent';
const LAUNCHER_NAMES = process.platform === 'win32' ? ['pi.cmd', 'pi'] : ['pi'];
const REGISTRY_URL = `https://registry.npmjs.org/${PACKAGE_NAME}`;
const DAY_MS = 24 * 60 * 60 * 1000;

type Manager = 'npm' | 'pnpm';
interface Installation { method: Manager; packageRoot: string; version: string; launcher: string; }
interface VersionParts { major: bigint; minor: bigint; patch: bigint; prerelease: string[]; }
export interface PiUpdateInput { repo: string; agentDir: string; apply: boolean; }
export interface PiCandidate { version: string; publishedAt: string; ageDays: number; }

function parseVersion(value: unknown): VersionParts | null {
  if (typeof value !== 'string') return null;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  if (!match) return null;
  const prerelease = match[4]?.split('.') ?? [];
  if (prerelease.some((item) => /^0\d+$/.test(item))) return null;
  return { major: BigInt(match[1]), minor: BigInt(match[2]), patch: BigInt(match[3]), prerelease };
}

function compareVersions(left: string, right: string): number {
  const a = parseVersion(left)!;
  const b = parseVersion(right)!;
  for (const key of ['major', 'minor', 'patch'] as const) if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  if (!a.prerelease.length || !b.prerelease.length) return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length ? -1 : 1;
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    if (a.prerelease[i] === undefined || b.prerelease[i] === undefined) return a.prerelease[i] === undefined ? -1 : 1;
    if (a.prerelease[i] === b.prerelease[i]) continue;
    const an = /^\d+$/.test(a.prerelease[i]);
    const bn = /^\d+$/.test(b.prerelease[i]);
    if (an && bn) return BigInt(a.prerelease[i]) < BigInt(b.prerelease[i]) ? -1 : 1;
    if (an !== bn) return an ? -1 : 1;
    return a.prerelease[i] < b.prerelease[i] ? -1 : 1;
  }
  return 0;
}

// Detection is by package-manager identity, never by launcher syntax. The
// managers change how they generate command shims between releases (pnpm has
// done it at least twice); re-parsing that syntax here would break every time.
// Instead we verify the only stable facts:
//   - the `pi` file first on PATH is byte-for-byte the file the manager
//     itself places in its global bin directory, and
//   - the manager reports a global package at a path under its global root,
//     whose manifest is the official package with a valid version and bin.
// The version is read from the manager-reported path, so a content-addressed
// store that relocates the package on install needs no special handling.
async function findPiLauncher(searchPath = process.env.PATH ?? ''): Promise<string> {
  for (const directory of searchPath.split(path.delimiter)) {
    if (!directory) continue;
    for (const name of LAUNCHER_NAMES) {
      const candidate = path.join(directory, name);
      try {
        const info = await fs.lstat(candidate);
        if (!info.isFile() && !info.isSymbolicLink()) continue;
        return await fs.realpath(candidate);
      } catch (error: any) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
    }
  }
  throw new Error('Could not locate the local Pi executable on PATH; only verifiable global npm or pnpm installations are supported.');
}

// Reads the official package manifest at a manager-reported package root.
// Returns the version, or null when the path does not hold a usable official
// package. Anomalies count as "not managed here" rather than hard errors, so
// detection degrades to the not-managed message instead of new error paths.
async function officialPackage(packageRoot: string): Promise<string | null> {
  let manifest: any;
  try { manifest = JSON.parse(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf8')); }
  catch (error: any) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; return null; }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || manifest.name !== PACKAGE_NAME) return null;
  const version = manifest.version;
  if (!parseVersion(version)) return null;
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.pi;
  if (typeof bin !== 'string' || !bin || path.isAbsolute(bin)) return null;
  const declared = path.resolve(packageRoot, bin);
  const relativeBin = path.relative(packageRoot, declared);
  if (!relativeBin || relativeBin === '..' || relativeBin.startsWith(`..${path.sep}`) || path.isAbsolute(relativeBin)) return null;
  await fs.realpath(declared).catch((error: any) => { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; });
  return version;
}

async function globalRoot(manager: Manager, env: NodeJS.ProcessEnv): Promise<string | null> {
  const result = await runCommand(manager, ['root', '--global'], env);
  if (result.error || result.status !== 0 || !result.stdout.trim()) return null;
  try { return await fs.realpath(result.stdout.trim()); } catch { return null; }
}

async function managerGlobalBin(manager: Manager, env: NodeJS.ProcessEnv): Promise<string | null> {
  const args = manager === 'npm' ? ['prefix', '--global'] : ['bin', '--global'];
  const result = await runCommand(manager, args, env);
  if (result.error || result.status !== 0 || !result.stdout.trim()) return null;
  // npm's global bin is prefix/bin on POSIX but the prefix itself on Windows.
  const directory = manager === 'npm' && process.platform !== 'win32' ? path.join(result.stdout.trim(), 'bin') : result.stdout.trim();
  try { return await fs.realpath(directory); } catch { return null; }
}

// pnpm's JSON output on Windows reports package paths with the
// extended-length prefix (\\?\C:\...), while the manager's global root
// resolves without it; path.relative() then sees two different roots and
// the containment check rejects a package that is inside the root. Strip
// the prefix (restoring \\ for the \\?\UNC form) so both sides of the
// comparison share one spelling.
export function stripExtendedPrefix(p: string): string {
  if (p.startsWith('\\\\?\\UNC\\') || p.startsWith('//?/UNC/')) return `\\\\${p.slice(8)}`;
  if (p.startsWith('\\\\?\\') || p.startsWith('//?/')) return p.slice(4);
  return p;
}

async function managedPackageRoot(manager: Manager, root: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const directPath = path.join(root, ...PACKAGE_NAME.split('/'));
  try { return await fs.realpath(directPath); }
  catch (error: any) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
  if (manager !== 'pnpm') return null;
  const result = await runCommand(manager, ['list', '--global', '--depth', '0', '--json'], env);
  if (result.error || result.status !== 0) return null;
  try {
    const output = JSON.parse(result.stdout);
    const entry = Array.isArray(output) ? output[0] : null;
    const packagePath = entry?.dependencies?.[PACKAGE_NAME]?.path;
    if (typeof packagePath !== 'string' || !path.isAbsolute(packagePath)) return null;
    const absolutePath = path.resolve(stripExtendedPrefix(packagePath));
    const relative = path.relative(stripExtendedPrefix(root), absolutePath);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
    return await fs.realpath(absolutePath);
  } catch { return null; }
}

async function detectInstallation(pnpmEnv: NodeJS.ProcessEnv = process.env, override = false): Promise<Installation> {
  const managers: Manager[] = override ? ['pnpm'] : ['npm', 'pnpm'];
  const launcher = override ? null : await findPiLauncher();
  const matches: Installation[] = [];
  for (const manager of managers) {
    const env = manager === 'pnpm' ? pnpmEnv : process.env;
    const root = await globalRoot(manager, env);
    const bin = await managerGlobalBin(manager, env);
    if (!root || !bin) continue;
    let managerLauncher: string | null = null;
    for (const name of LAUNCHER_NAMES) {
      const candidate = path.join(bin, name);
      try { managerLauncher = await fs.realpath(candidate); break; }
      catch (error: any) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
    }
    if (!managerLauncher) continue;
    if (launcher && (process.platform === 'win32' ? managerLauncher.toLowerCase() !== launcher.toLowerCase() : managerLauncher !== launcher)) continue;
    const packageRoot = await managedPackageRoot(manager, root, env);
    if (!packageRoot) continue;
    const version = await officialPackage(packageRoot);
    if (!version) continue;
    matches.push({ method: manager, packageRoot, version, launcher: managerLauncher });
  }
  if (matches.length === 0) {
    throw new Error(override
      ? 'PI_SYNC_PI_PNPM_HOME does not contain a verifiable global pnpm installation of the official Pi package. Check that the selected pnpm home owns Pi and is readable.'
      : 'The Pi installation is not verifiably managed by global npm or pnpm. Install Pi globally with npm or pnpm before using pi-sync pi-update.');
  }
  if (matches.length > 1) throw new Error('The Pi installation matches multiple global package managers; refusing an ambiguous update.');
  return matches[0];
}

async function repositoryPolicy(repo: string): Promise<number> {
  const manifestPath = path.join(repo, 'pi-sync.json');
  let manifest: any;
  try { manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')); }
  catch (error: any) { throw new Error(`Could not read setup repository manifest (${manifestPath}): ${error.message}`); }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || manifest.schemaVersion !== 1) {
    throw new Error('Setup repository manifest must have schemaVersion 1 to determine the Pi release-age policy.');
  }
  if (!Object.hasOwn(manifest, 'policy')) return 7;
  const policy = manifest.policy;
  const exemptions = policy?.releaseAgeExemptions;
  const supportedKeys = ['minimumReleaseAgeDays', 'releaseAgeExemptions'];
  const invalidExemptions = exemptions !== undefined && (!Array.isArray(exemptions) ||
    exemptions.some((repository: unknown) => typeof repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) ||
    new Set(exemptions).size !== exemptions.length);
  if (!policy || typeof policy !== 'object' || Array.isArray(policy) ||
      !Object.hasOwn(policy, 'minimumReleaseAgeDays') || Object.keys(policy).some((key) => !supportedKeys.includes(key)) ||
      !Number.isInteger(policy.minimumReleaseAgeDays) || policy.minimumReleaseAgeDays < 7 || invalidExemptions) {
    throw new Error('Manifest policy must set minimumReleaseAgeDays to an integer of at least seven days and may include unique GitHub releaseAgeExemptions in OWNER/REPOSITORY form; Pi update discovery stopped closed.');
  }
  return policy.minimumReleaseAgeDays;
}

function publicationTime(value: unknown, version: string): number {
  const match = typeof value === 'string' ? /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(value) : null;
  if (!match) throw new Error(`Missing or malformed npm publication timestamp for Pi ${version}; update discovery stopped closed.`);
  const timestamp = Date.parse(value as string);
  const canonical = `${match[1]}.${(match[2] ?? '').padEnd(3, '0').slice(0, 3)}Z`;
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== canonical) {
    throw new Error(`Untrustworthy npm publication timestamp for Pi ${version}; update discovery stopped closed.`);
  }
  if (timestamp > Date.now()) throw new Error(`npm publication timestamp for Pi ${version} is in the future; update discovery stopped closed.`);
  return timestamp;
}

async function findCandidate(installedVersion: string, minimumReleaseAgeDays: number): Promise<PiCandidate | null> {
  let response: Response;
  try { response = await fetch(REGISTRY_URL, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000), redirect: 'error' }); }
  catch (error: any) { throw new Error(`Could not read official npm Pi release metadata${error?.message ? ` (${error.message})` : ''}; update discovery stopped closed.`); }
  if (!response.ok) throw new Error(`Could not read official npm Pi release metadata (HTTP ${response.status}); update discovery stopped closed.`);
  let metadata: any;
  try { metadata = await response.json(); } catch { throw new Error('Official npm Pi release metadata was not valid JSON; update discovery stopped closed.'); }
  if (!metadata || metadata.name !== PACKAGE_NAME || !metadata.versions || typeof metadata.versions !== 'object' || Array.isArray(metadata.versions) || Object.keys(metadata.versions).length === 0 ||
      !metadata.time || typeof metadata.time !== 'object' || Array.isArray(metadata.time)) {
    throw new Error('Official npm Pi release metadata is incomplete or identifies a different package; update discovery stopped closed.');
  }
  const versions: { version: string; publishedAt: string; timestamp: number }[] = [];
  for (const version of Object.keys(metadata.versions)) {
    const versionData = metadata.versions[version];
    if (!parseVersion(version) || !versionData || versionData.name !== PACKAGE_NAME || versionData.version !== version) {
      throw new Error(`Official npm Pi release metadata contains an invalid version record (${version}); update discovery stopped closed.`);
    }
    const timestamp = publicationTime(metadata.time[version], version);
    versions.push({ version, publishedAt: metadata.time[version], timestamp });
  }
  const now = Date.now();
  const minimumAgeMs = minimumReleaseAgeDays * DAY_MS;
  const eligible = versions.filter((item) => !parseVersion(item.version)!.prerelease.length && compareVersions(item.version, installedVersion) > 0 && now - item.timestamp >= minimumAgeMs)
    .sort((a, b) => compareVersions(a.version, b.version));
  const selected = eligible.at(-1);
  return selected ? { version: selected.version, publishedAt: selected.publishedAt, ageDays: Math.floor((now - selected.timestamp) / DAY_MS * 100) / 100 } : null;
}

async function install(manager: Manager, version: string, env: NodeJS.ProcessEnv): Promise<void> {
  const spec = `${PACKAGE_NAME}@${version}`;
  const args = manager === 'npm'
    ? ['install', '--global', '--ignore-scripts', '--no-audit', '--no-fund', spec]
    : ['add', '--global', '--ignore-scripts', spec];
  const result = await runCommand(manager, args, env);
  if (result.error || result.status !== 0) {
    const detail = result.error?.message ?? result.stderr.trim() ?? '';
    throw new Error(`${manager} could not install exact Pi version ${version}${detail ? `: ${detail}` : ''}`);
  }
}
async function verifyInstallation(expected: Installation, version: string, pnpmEnv: NodeJS.ProcessEnv, override: boolean): Promise<void> {
  const actual = await detectInstallation(pnpmEnv, override).catch(() => null);
  if (!actual || actual.method !== expected.method || actual.version !== version ||
      (process.platform === 'win32' ? actual.launcher.toLowerCase() !== expected.launcher.toLowerCase() : actual.launcher !== expected.launcher)) {
    throw new Error(`Pi installation verification failed; expected ${version} in the original ${expected.method} installation.`);
  }
}

export async function runPiUpdate({ repo, agentDir, apply }: PiUpdateInput) {
  const override = process.env.PI_SYNC_PI_PNPM_HOME;
  let pnpmEnv = process.env;
  let scopedOverride = false;
  if (override !== undefined) {
    if (!override.trim() || !path.isAbsolute(override)) throw new Error('PI_SYNC_PI_PNPM_HOME must be a non-empty absolute path to the pnpm home that owns the intended Pi installation.');
    let home: string;
    try {
      const info = await fs.stat(override);
      if (!info.isDirectory()) throw new Error('not a directory');
      home = await fs.realpath(override);
    } catch (error: any) {
      throw new Error(`PI_SYNC_PI_PNPM_HOME must name an existing readable pnpm home directory (${error.message}).`);
    }
    const pnpmBin = process.platform === 'win32' ? home : path.join(home, 'bin');
    const pathEntries = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
    pnpmEnv = {
      ...process.env,
      PATH: [pnpmBin, ...pathEntries].join(path.delimiter),
      PNPM_HOME: home,
      npm_config_global_dir: path.join(home, 'global'),
      npm_config_global_bin_dir: pnpmBin,
    };
    scopedOverride = true;
  }
  const minimumReleaseAgeDays = await repositoryPolicy(repo);
  const installation = await detectInstallation(pnpmEnv, scopedOverride);
  const managerEnv = installation.method === 'pnpm' ? pnpmEnv : process.env;
  const candidate = await findCandidate(installation.version, minimumReleaseAgeDays);
  if (!apply || !candidate) {
    return { apiVersion: 2, command: 'pi-update', ok: true, exitCode: 0, mode: 'preview', localVersion: installation.version,
      installationMethod: installation.method, candidate, minimumReleaseAgeDays, policySource: 'setup repository pi-sync.json',
      note: candidate ? 'Preview only; no Pi installation or setup repository files were changed.' : 'No newer stable Pi release has met the setup repository release-age policy.' };
  }

  const releaseLock = await acquireLock(agentDir);
  try {
    // Discovery and installation identity are rechecked while holding the same
    // local apply lock used by other Pi Sync operations.
    const currentPolicy = await repositoryPolicy(repo);
    if (currentPolicy !== minimumReleaseAgeDays) throw new Error('The setup repository release-age policy changed while preparing the update; no installation was performed. Run pi-sync pi-update again to preview.');
    const currentInstallation = await detectInstallation(pnpmEnv, scopedOverride);
    if (currentInstallation.version !== installation.version || currentInstallation.method !== installation.method || (process.platform === 'win32' ? currentInstallation.launcher.toLowerCase() !== installation.launcher.toLowerCase() : currentInstallation.launcher !== installation.launcher)) {
      throw new Error('The local Pi installation changed while preparing the update; retry pi-sync pi-update.');
    }
    const currentCandidate = await findCandidate(currentInstallation.version, minimumReleaseAgeDays);
    if (!currentCandidate || currentCandidate.version !== candidate.version) {
      throw new Error('Pi release eligibility changed during the update; no installation was performed. Run pi-sync pi-update again to preview.');
    }
    let installFailure: Error | null = null;
    try {
      await install(currentInstallation.method, currentCandidate.version, managerEnv);
      await verifyInstallation(currentInstallation, currentCandidate.version, pnpmEnv, scopedOverride);
    } catch (error: any) { installFailure = error; }
    if (installFailure) {
      let rollbackError: string | null = null;
      try {
        await install(currentInstallation.method, currentInstallation.version, managerEnv);
        await verifyInstallation(currentInstallation, currentInstallation.version, pnpmEnv, scopedOverride);
      } catch (error: any) { rollbackError = error.message; }
      const message = `Pi update to ${currentCandidate.version} failed: ${installFailure.message}; ${rollbackError ? `rollback was incomplete: ${rollbackError}` : `previous Pi version ${currentInstallation.version} was restored and verified`}`;
      const failure: any = new Error(message);
      failure.errorCode = 'PI_UPDATE_FAILED';
      failure.details = { message, rollbackError };
      throw failure;
    }
    return { apiVersion: 2, command: 'pi-update', ok: true, exitCode: 0, mode: 'applied', localVersion: currentInstallation.version,
      installedVersion: currentCandidate.version, installationMethod: currentInstallation.method, candidate: currentCandidate,
      minimumReleaseAgeDays, policySource: 'setup repository pi-sync.json', note: 'Pi was updated locally; the setup repository was not changed.' };
  } finally { await releaseLock(); }
}
