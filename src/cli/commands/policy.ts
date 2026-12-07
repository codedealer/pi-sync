import fs from 'node:fs/promises';
import path from 'node:path';
import { MANIFEST_FILE, validateRepository } from '../manifest.js';
import { writeJsonFileAtomic } from '../resource-operations.js';

const MINIMUM_RELEASE_AGE_DAYS = 7;
const GITHUB_REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface PolicyExemptionInput {
  repo: string;
  operation: 'add' | 'remove';
  repository: string;
  dryRun: boolean;
}

export interface PolicyExemptionOutput {
  apiVersion: 2;
  command: 'policy';
  ok: true;
  exitCode: 0;
  operation: 'add' | 'remove';
  repository: string;
  action: 'added' | 'removed' | 'already-exempt' | 'not-exempt';
  releaseAgeExemptions: string[];
  minimumReleaseAgeDays: number;
  mode: 'applied' | 'preview';
  note?: string;
}

export async function runPolicyExemption(input: PolicyExemptionInput): Promise<PolicyExemptionOutput> {
  if (!GITHUB_REPOSITORY.test(input.repository)) {
    throw new Error('Repository exemption must be an exact GitHub OWNER/REPOSITORY identity (for example, codedealer/pi-tps); npm packages are not supported');
  }

  const manifestPath = path.join(input.repo, MANIFEST_FILE);
  const manifestText = await fs.readFile(manifestPath, 'utf8');
  // Exemptions are repository policy, not package declarations. Allow an
  // otherwise valid setup with a newly declared package that has no lock pin
  // yet, so this command can unblock the normal update workflow.
  await validateRepository(input.repo, { allowMissingPins: true });
  if (await fs.readFile(manifestPath, 'utf8') !== manifestText) {
    throw new Error('pi-sync.json changed while validating the policy exemption; retry without overwriting concurrent changes');
  }

  const manifest = JSON.parse(manifestText) as {
    policy?: { minimumReleaseAgeDays: number; releaseAgeExemptions?: string[] };
    [key: string]: unknown;
  };
  const existingPolicy = manifest.policy;
  const minimumReleaseAgeDays = existingPolicy?.minimumReleaseAgeDays ?? MINIMUM_RELEASE_AGE_DAYS;
  const exemptions = [...(existingPolicy?.releaseAgeExemptions ?? [])];
  const exists = exemptions.includes(input.repository);
  const action = input.operation === 'add'
    ? (exists ? 'already-exempt' : 'added')
    : (exists ? 'removed' : 'not-exempt');
  const nextExemptions = input.operation === 'add'
    ? (exists ? exemptions : [...exemptions, input.repository])
    : exemptions.filter((repository) => repository !== input.repository);

  const nextManifest = { ...manifest } as Record<string, unknown>;
  if (action === 'added' || action === 'removed') {
    const nextPolicy: { minimumReleaseAgeDays: number; releaseAgeExemptions?: string[] } = {
      ...(existingPolicy ?? { minimumReleaseAgeDays }), minimumReleaseAgeDays,
    };
    if (nextExemptions.length) nextPolicy.releaseAgeExemptions = nextExemptions;
    else delete nextPolicy.releaseAgeExemptions;
    nextManifest.policy = nextPolicy;
  }

  const result: PolicyExemptionOutput = {
    apiVersion: 2,
    command: 'policy',
    ok: true,
    exitCode: 0,
    operation: input.operation,
    repository: input.repository,
    action,
    releaseAgeExemptions: nextExemptions,
    minimumReleaseAgeDays,
    mode: input.dryRun ? 'preview' : 'applied',
    ...(input.dryRun ? { note: 'Dry run: pi-sync.json was not changed.' } : {}),
  };

  if (!input.dryRun && (action === 'added' || action === 'removed')) {
    await writeJsonFileAtomic(manifestPath, nextManifest, manifestText, `policy exemption ${input.operation}`);
  }
  return result;
}
