import { parseAgentConfigYaml, type AgentConfig } from '@forgemind/config';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { activeProjectContractRequirements, createBlockedRunState, createFailedRunState, legacyTaskExecutionIntent, WINDOWS_AUTHORING_INPUT_MAX_BYTES, WINDOWS_AUTHORING_PROTOCOL_VERSION, WINDOWS_EVIDENCE_MAX_ARTIFACT_BYTES, WINDOWS_EVIDENCE_MAX_LOG_BYTES, type RealEngineEvidenceIntent, type TaskExecutionIntent, type TaskModelSelection, type WindowsAuthoringPacket, type WindowsAuthoringResult } from '@forgemind/core';
import { advanceRoadmapAfterTaskCompletion, createRepository, getPrismaClient, startNextRoadmapStep, WindowsWorkerRepository, type AIProviderConnectionSecret, type ForgeMindRepository } from '@forgemind/db';
import { GitHubAppAdapter, createGitHubAdapterFromEnv } from '@forgemind/github';
import { buildProjectExtensionProposalPrompt, createProvider, formatProjectExtensionProposal, normalizeProviderError, resolveModelRoute, type AIProvider, type CapabilityAuditInput, type ImplementResult, type ModelRoutingState, type ProviderSessionContext, type ProviderUsageMeasurement, type ReleaseAuditInput, type ValidationCheck } from '@forgemind/providers';
import type { NormalizedProviderErrorDetails, ProviderCircuitBreakerSnapshot, ProviderKind } from '@forgemind/core';
import { toErrorMessage, type JsonValue } from '@forgemind/shared';
import { formatProjectArchitectureContext, runWorkerTask } from './workflow.js';
import { buildCompleteRepositoryContext, prepareCapabilityAuditWorkspace, runCapabilityAudit, runReleaseAudit } from './capability-audit.js';
import { runNextChatTurn } from './chat-worker.js';
import { hasSatisfiedReleaseAudit, recordTaskAcceptanceEvidence, sanitizeAuditErrorMessage } from './db-worker/audit.js';
import { buildIterationErrorFingerprint, resolveTaskResumeContext } from './db-worker/checkpoints.js';
import { cleanupCompletedTaskWorkspace, installWorkerInterruptionRecovery, resolveWorkerWorkspaceRoot, runWorkspaceRetentionCleanup, startProjectAuditHeartbeat, startQueueClaimHeartbeat, startTaskCancellationWatcher, TaskCancellationError, throwIfTaskCancelled } from './db-worker/lifecycle.js';
import { extractAttemptNumber, resolveBlockedRunReason } from './db-worker/limits.js';
import { normalizeProviderUsageMeasurement } from './db-worker/provider-usage.js';
import {
  assertFreeSpaceForWorker,
  resolveWorkerResourcePolicy,
  type WorkerResourcePolicy
} from './resource-policy.js';

export { recordTaskAcceptanceEvidence } from './db-worker/audit.js';
export { resolveWorkerWorkspaceRoot } from './db-worker/lifecycle.js';

async function enqueueExternalWindowsValidations(
  repository: ForgeMindRepository,
  windowsWorkers: WindowsWorkerRepository,
  input: {
    project: import('@forgemind/core').Project;
    taskId: string;
    taskRunId: string;
    commitSha?: string;
    checks: ValidationCheck[];
  }
): Promise<void> {
  if (input.checks.length === 0) return;
  const project = input.project;
  const contract = project.projectContract;
  const step = await repository.getImplementationStepByTaskId(input.taskId);
  if (!input.commitSha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(input.commitSha) || !project.githubOwner || !project.githubRepo) {
    await repository.writeAudit({
      actorType: 'system', eventType: 'windows_validation_not_enqueued', projectId: project.id, taskId: input.taskId,
      payload: { reason: 'Windows validation requires a delivered GitHub commit and repository.', count: input.checks.length }
    });
    return;
  }

  const evidenceContext = contract && step
    ? {
        cycleId: step.cycleId,
        stepId: step.id,
        requirementIds: step.requirementIds,
        contractVersion: contract.version
      }
    : undefined;

  for (const check of input.checks) {
    const jobId = randomUUID();
    const checkId = randomUUID();
    const requestedCapabilities = Array.from(new Set((check.requiredCapabilities ?? []).map((capability) => capability.trim()).filter(Boolean)));
    const requiredCapabilities = Array.from(new Set(['windows', ...requestedCapabilities]));
    const inputHash = createHash('sha256')
      .update(JSON.stringify({ commitSha: input.commitSha, command: check.command, shell: check.shell ?? 'system', requestedCapabilities,
        windowsAdapter: check.windowsAdapter ?? null, realEngineEvidence: check.realEngineEvidence ?? null }))
      .digest('hex');
    if (check.windowsAdapter?.kind === 'runtime-capture' && check.realEngineEvidence?.classification === 'capture') {
      const prior = await windowsWorkers.listCaptureEvidence(input.taskId);
      if (prior.some((capture) => capture.resultTreeSha.toLowerCase() === input.commitSha!.toLowerCase()
        && capture.buildId === check.realEngineEvidence!.buildId && capture.scene === check.realEngineEvidence!.scenario
        && JSON.stringify(capture.settings) === JSON.stringify(check.realEngineEvidence!.settings))) {
        await repository.writeAudit({ actorType: 'system', eventType: 'windows_capture_reused', projectId: project.id, taskId: input.taskId,
          payload: { inputHash, commitSha: input.commitSha, reason: 'Result tree and capture settings are unchanged.' } });
        continue;
      }
    }
    await windowsWorkers.enqueue({
      id: jobId,
      projectId: project.id,
      taskId: input.taskId,
      runId: input.taskRunId,
      requiredCapabilities,
      packet: {
        schemaVersion: 2,
        projectId: project.id,
        taskId: input.taskId,
        runId: input.taskRunId,
        checkId,
        jobId,
        leaseId: 'pending',
        repository: `${project.githubOwner}/${project.githubRepo}`,
        sourceUrl: `https://github.com/${project.githubOwner}/${project.githubRepo}.git`,
        commitSha: input.commitSha,
        workspaceRoot: 'runner-managed',
        artifactRoot: 'runner-managed',
        check: {
          command: check.command,
          shell: check.shell ?? 'system',
          category: check.category ?? 'smoke',
          criterion: check.criterion,
          requiredCapabilities
        },
        dispatch: check.windowsAdapter ?? {
          kind: 'deferred',
          reason: 'unsupported_validation_intent',
          handling: 'manual-local'
        },
        requiredCapabilities,
        resourcePolicy: {
          timeoutSeconds: Math.max(60, Math.min(36_000, Math.round((check.timeoutMinutes ?? 10) * 60))),
          maxLogBytes: WINDOWS_EVIDENCE_MAX_LOG_BYTES,
          maxArtifactBytes: WINDOWS_EVIDENCE_MAX_ARTIFACT_BYTES
        },
        expectedArtifacts: check.windowsAdapter?.kind === 'runtime-capture' ? [{ name: 'runtime-capture',
          relativePath: check.windowsAdapter.artifactRelativePath, mimeType: 'image/png', required: true }] : [],
        nonce: 'pending',
        inputHash,
        ...(check.realEngineEvidence ? { realEngineEvidence: check.realEngineEvidence } : {}),
        ...(evidenceContext ? { evidenceContext } : {})
      }
    });
    if (!evidenceContext) continue;
    await repository.recordAcceptanceEvidence({
      projectId: project.id,
      cycleId: evidenceContext.cycleId,
      stepId: evidenceContext.stepId,
      taskId: input.taskId,
      taskRunId: input.taskRunId,
      requirementIds: evidenceContext.requirementIds,
      criterion: check.criterion ?? check.command,
      source: 'artifact',
      status: 'deferred',
      evidenceIdentity: `windows:${jobId}`,
      contractVersion: evidenceContext.contractVersion,
      commitSha: input.commitSha,
      command: check.command,
      payload: { platform: 'windows', jobId, requestedCapabilities }
    });
    await repository.writeAudit({
      actorType: 'agent', eventType: 'windows_validation_enqueued', projectId: project.id, taskId: input.taskId,
      payload: { jobId, checkId, command: check.command, requestedCapabilities, commitSha: input.commitSha }
    });
  }
}

type WindowsAuthoringRepository = Pick<WindowsWorkerRepository,
  'findReusableAuthoringResult' | 'enqueueAuthoring' | 'waitForAuthoringResult' | 'readAuthoringBlob'>;

export async function implementThroughWindowsLease(windowsWorkers: WindowsAuthoringRepository, input: {
  project: import('@forgemind/core').Project; taskId: string; taskRunId: string; workspacePath: string;
  prompt: string; acceptanceCriteria: string[]; previousValidationError?: string; previousReviewBlockers?: string[];
  baseCommitSha: string; executionIntent: TaskExecutionIntent; modelRoute?: TaskModelSelection; signal?: AbortSignal;
}): Promise<ImplementResult> {
  if (!input.project.githubOwner || !input.project.githubRepo) throw new Error('Windows authoring requires a GitHub repository.');
  const jobId = randomUUID();
  const requiredCapabilities = Array.from(new Set([
    'windows', 'codex', 'git',
    ...(input.executionIntent.requiresUnrealAuthoring ? ['git-lfs', 'unreal'] : []),
    ...input.executionIntent.requiredCapabilities
  ]));
  const priorPatch = await readGitPatch(input.workspacePath, input.signal);
  const priorPatchRef = priorPatch.length > 0
    ? { sizeBytes: priorPatch.length, sha256: createHash('sha256').update(priorPatch).digest('hex') }
    : undefined;
  const realEngineEvidence = classifyAuthoringEvidence(input.prompt, input.acceptanceCriteria, input.baseCommitSha,
    requiredCapabilities, input.executionIntent.requiresUnrealAuthoring);
  const packet: WindowsAuthoringPacket = {
    kind: 'authoring', protocolVersion: WINDOWS_AUTHORING_PROTOCOL_VERSION, projectId: input.project.id, taskId: input.taskId, runId: input.taskRunId,
    jobId, leaseId: 'pending', repository: `${input.project.githubOwner}/${input.project.githubRepo}`,
    sourceUrl: `https://github.com/${input.project.githubOwner}/${input.project.githubRepo}.git`, baseCommitSha: input.baseCommitSha,
    workspaceRoot: 'runner-managed', artifactRoot: 'runner-managed', step: { prompt: input.prompt, acceptanceCriteria: input.acceptanceCriteria,
      previousValidationError: input.previousValidationError, previousReviewBlockers: input.previousReviewBlockers,
      ...(priorPatchRef ? { priorPatchRef } : {}) },
    operations: [{ id: 'implementation', kind: 'tool', tool: 'ai-implementation', arguments: { acceptanceCriteria: input.acceptanceCriteria }, rationale: 'Implement the current task step in the exact native checkout.' }],
    executionIntent: input.executionIntent,
    requiredCapabilities, managedRoots: ['.'], checkpoints: [],
    artifactExpectations: deriveWindowsAuthoringArtifactExpectations(input.acceptanceCriteria, input.executionIntent.requiresUnrealAuthoring),
    contentPolicy: { requiresUnrealAssets: input.executionIntent.requiresUnrealAuthoring,
      prohibitedDatasetExtensions: ['.tif', '.tiff', '.geotiff', '.shp', '.dbf', '.shx', '.prj', '.gpkg', '.geojson', '.kml', '.kmz', '.gdb', '.fgb', '.las', '.laz', '.copc', '.dem', '.dt0', '.dt1', '.dt2', '.asc', '.img', '.jp2', '.ecw', '.mrf', '.mbtiles', '.pmtiles', '.osm', '.pbf', '.grib', '.nc', '.hdf'],
      maxUnclassifiedFileBytes: 50 * 1024 * 1024 },
    resourcePolicy: { timeoutSeconds: 36_000, maxLogBytes: WINDOWS_EVIDENCE_MAX_LOG_BYTES, maxArtifactBytes: WINDOWS_EVIDENCE_MAX_ARTIFACT_BYTES },
    ...(input.modelRoute ? { modelRoute: input.modelRoute } : {}),
    nonce: 'pending', inputHash: createWindowsAuthoringInputHash({ taskId: input.taskId, baseCommitSha: input.baseCommitSha,
      prompt: input.prompt, acceptanceCriteria: input.acceptanceCriteria, previousValidationError: input.previousValidationError,
      previousReviewBlockers: input.previousReviewBlockers,
      priorPatchRef,
      requiresUnrealAssets: input.executionIntent.requiresUnrealAuthoring,
      executionIntent: input.executionIntent, modelRoute: input.modelRoute }),
    ...(realEngineEvidence ? { realEngineEvidence } : {}),
    authority: { database: 'none', productionHosts: 'none', globalGitHubCredentials: 'none' }
  };
  let verifiedMaterializedResult = false;
  const reusableResult = await windowsWorkers.findReusableAuthoringResult(packet, { verifyMaterialized: async (candidate) => {
    // Restored task patches can be present in the worktree without being staged.
    await runGitCapture(input.workspacePath, ['add', '-A'], input.signal);
    const tree = (await runGitCapture(input.workspacePath, ['write-tree'], input.signal)).trim();
    if (tree.toLowerCase() !== candidate.resultTreeSha.toLowerCase()) {
      if (!await verifyLegacyWindowsCrlfResultTree(input.workspacePath, candidate.tree, candidate.resultTreeSha, input.signal)) return false;
      // Old runners reported a checkout identity. Prove the complete
      // canonical tree from the authenticated patch, including deletions
      // which are absent from the per-file result manifest.
      const patch = await readVerifiedWindowsPatch(windowsWorkers, candidate);
      if (tree !== await reconstructWindowsPatchTree(input.workspacePath, input.baseCommitSha, patch, input.signal)) return false;
    }
    verifiedMaterializedResult = true;
    return true;
  } });
  if (!reusableResult) {
    await windowsWorkers.enqueueAuthoring({ id: jobId, projectId: input.project.id, taskId: input.taskId, runId: input.taskRunId, requiredCapabilities, packet,
      ...(priorPatch.length > 0 ? { priorPatch } : {}) });
  }
  const result = reusableResult ?? await windowsWorkers.waitForAuthoringResult(jobId, input.signal);
  if (result.status !== 'succeeded') throw new WindowsAuthoringExecutionError(
    `Windows authoring ${result.status} at result tree ${result.resultTreeSha}: ${result.summary}`,
    result.failure?.retryable ?? false,
    result.failure?.kind ?? 'unknown'
  );
  const priorPatchSize = priorPatch.length;
  const priorPatchHash = packet.step.priorPatchRef?.sha256 ?? createHash('sha256').update('').digest('hex');
  const materializedReusablePatch = reusableResult !== undefined
    && (verifiedMaterializedResult || isMaterializedReusablePatch(priorPatchSize, priorPatchHash, result.resultBundle));
  const patchBytes = materializedReusablePatch ? undefined : await readVerifiedWindowsPatch(windowsWorkers, result);
  for (const object of result.resultBundle.lfsObjects) {
    const content = await readAuthoringPayload(windowsWorkers, result.jobId, object, `Git LFS object ${object.oid}`);
    if (content.length !== object.sizeBytes || createHash('sha256').update(content).digest('hex') !== object.oid.toLowerCase()) {
      throw new Error(`Windows result reconciliation failed: Git LFS object ${object.oid} is corrupt.`);
    }
    const objectPath = resolve(input.workspacePath, '.git', 'lfs', 'objects', object.oid.slice(0, 2), object.oid.slice(2, 4), object.oid);
    await mkdir(resolve(objectPath, '..'), { recursive: true }); await writeFile(objectPath, content);
  }
  if (result.resultBundle.lfsObjects.length > 0) {
    await runGitCapture(input.workspacePath, ['lfs', 'install', '--local'], input.signal);
  }
  const outputPayloads = new Map<string, Buffer>();
  for (const output of result.resultBundle.outputs) {
    const content = await readAuthoringPayload(windowsWorkers, result.jobId, output, `managed output ${output.path}`);
    if (content.length !== output.sizeBytes || createHash('sha256').update(content).digest('hex') !== output.sha256.toLowerCase()) {
      throw new Error(`Windows result reconciliation failed: managed output ${output.path} is corrupt.`);
    }
    outputPayloads.set(output.sha256.toLowerCase(), content);
  }
  if (patchBytes) await replaceGitPatch(input.workspacePath, priorPatch, patchBytes, input.signal);
  else if (!verifiedMaterializedResult) await runGitCapture(input.workspacePath, ['add', '-A'], input.signal);
  await verifyWindowsResultTree(input.workspacePath, result, input.signal);
  if (result.resultBundle.lfsObjects.length > 0) {
    const supplied = new Set(result.resultBundle.lfsObjects.map(({ oid }) => oid.toLowerCase()));
    const lfsPaths: string[] = [];
    const indexedPaths = await readIndexedPaths(input.workspacePath, input.signal);
    for (const { path } of selectIndexedResultTreeEntries(result.tree, indexedPaths)) {
      const indexed = await readPossibleGitLfsPointer(input.workspacePath, path, input.signal);
      if (indexed === undefined) continue;
      const pointer = indexed.match(/^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\noid sha256:([a-f0-9]{64})\r?\nsize \d+\r?\n?$/);
      if (pointer && supplied.has(pointer[1]!.toLowerCase())) lfsPaths.push(path);
    }
    if (lfsPaths.length > 0) await runGitCapture(input.workspacePath, ['lfs', 'checkout', '--', ...lfsPaths], input.signal);
  }
  const changedFiles = (await runGitCapture(input.workspacePath, ['diff', '--cached', '--name-only', '-z', 'HEAD'], input.signal))
    .split('\0').filter(Boolean).map((path) => path.replaceAll('\\', '/'));
  const outputEvidence = await materializeWindowsOutputs(input.workspacePath, result.resultBundle.outputs, outputPayloads);
  const persistentEvidence = await materializePersistentOutputReceipt(input.workspacePath, result.deviceId,
    result.resultBundle.persistentOutputs ?? [], result.processes, input.executionIntent);
  outputEvidence.push(...persistentEvidence);
  const reviewNotice = result.contentAssessment.productionReviewRequired
    ? '\n\nProduction-content review required: technical loadability and provenance passed, but these signals do not approve visual or domain quality.' : '';
  return { outcome: changedFiles.length > 0 ? 'changes_made' : 'already_satisfied',
    summary: `${outputEvidence.length > 0 ? `${result.summary}\n\nManaged output evidence: ${outputEvidence.join(', ')}` : result.summary}${reviewNotice}`,
    changedFiles, evidenceFiles: outputEvidence, diffStat: { filesChanged: changedFiles.length, insertions: 0, deletions: 0 },
    validationChecks: [], architectureUpdate: undefined };
}

export function isMaterializedReusablePatch(sizeBytes: number, sha256: string | undefined,
  bundle: Pick<WindowsAuthoringResult['resultBundle'], 'sizeBytes' | 'sha256'>): boolean {
  return sizeBytes === bundle.sizeBytes && sha256 !== undefined && sha256 === bundle.sha256.toLowerCase();
}

export function createWindowsAuthoringInputHash(input: {
  taskId: string; baseCommitSha: string; prompt: string; acceptanceCriteria: string[];
  previousValidationError?: string; previousReviewBlockers?: string[]; priorPatch?: string;
  priorPatchRef?: WindowsAuthoringPacket['step']['priorPatchRef']; requiresUnrealAssets: boolean;
  executionIntent?: TaskExecutionIntent;
  modelRoute?: TaskModelSelection;
}): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

export function deriveWindowsAuthoringArtifactExpectations(criteria: string[], requiresUnrealAssets: boolean): WindowsAuthoringPacket['artifactExpectations'] {
  if (!requiresUnrealAssets) return [];
  const paths = new Set<string>(['Content']);
  for (const criterion of criteria) {
    for (const match of criterion.matchAll(/(?:^|\s)(((?:Content|Documentation|Config|Source|Plugins)(?:[\\/][A-Za-z0-9_.-]+)+)|(?:[A-Za-z0-9_.-]+\.uproject))/g)) {
      const path = match[1]?.replaceAll('\\', '/').replace(/[.,;:]+$/, '');
      if (!path || path.split('/').includes('..')) continue;
      const prefix = criterion.slice(Math.max(0, (match.index ?? 0) - 20), match.index ?? 0);
      if (/\b(?:no|not|without|exclude|excluding)\s*$/i.test(prefix)) continue;
      paths.add(path);
    }
  }
  return [...paths].map((relativePath) => ({ name: relativePath === 'Content' ? 'authored-unreal-assets' : `required-path:${relativePath}`,
    relativePath, required: true, delivery: 'artifact-store' as const, binary: relativePath === 'Content' || /\.(?:uasset|umap|png|jpe?g|exr)$/i.test(relativePath),
    maxBytes: WINDOWS_EVIDENCE_MAX_ARTIFACT_BYTES }));
}

export function classifyAuthoringEvidence(prompt: string, acceptanceCriteria: string[], buildId: string,
  requiredCapabilities: string[], requiresUnrealAssets: boolean): RealEngineEvidenceIntent | undefined {
  const text = `${prompt}\n${acceptanceCriteria.join('\n')}`;
  const classification = /\bbenchmark(?:ing)?\b/i.test(text) ? 'benchmark'
    : /\bsoak(?:ing)?\b|\bendurance\b/i.test(text) ? 'soak'
    : /\bbuild[- ]validation\b/i.test(text) ? 'build-validation'
    : /\bcapture\b|\bscreenshot\b|\bvideo\b/i.test(text) ? 'capture'
    : /\bscenario\b|\bfunctional test\b|\bautomation test\b/i.test(text) || requiresUnrealAssets ? 'automated-scenario'
    : undefined;
  return classification ? { classification, buildId, scenario: acceptanceCriteria[0] ?? prompt,
    settings: { requiredCapabilities, requiresUnrealAssets } } : undefined;
}

async function materializeWindowsOutputs(workspacePath: string, outputs: WindowsAuthoringResult['resultBundle']['outputs'],
  payloads: ReadonlyMap<string, Buffer>): Promise<string[]> {
  if (outputs.length === 0) return [];
  const root = resolve(workspacePath, '.forgemind-outputs'); await mkdir(root, { recursive: true });
  await excludeManagedEvidenceFromGit(workspacePath);
  const evidence: string[] = [];
  for (const output of outputs) {
    const target = resolve(root, output.path); const content = payloads.get(output.sha256.toLowerCase());
    if (!content) throw new Error(`Windows result reconciliation failed: managed output ${output.path} was not materialized.`);
    await mkdir(resolve(target, '..'), { recursive: true }); await writeFile(target, content); evidence.push(`.forgemind-outputs/${output.path}`);
  }
  return evidence;
}

async function materializePersistentOutputReceipt(
  workspacePath: string,
  deviceId: string,
  outputs: NonNullable<WindowsAuthoringResult['resultBundle']['persistentOutputs']>,
  processes: WindowsAuthoringResult['processes'],
  executionIntent: TaskExecutionIntent
): Promise<string[]> {
  if (outputs.length === 0) return [];
  const root = resolve(workspacePath, '.forgemind-outputs');
  await mkdir(root, { recursive: true });
  await excludeManagedEvidenceFromGit(workspacePath);
  const target = resolve(root, 'persistent-project-data.json');
  const processEvidence = processes.map((process) => ({
    checkId: process.checkId, command: process.command, shell: process.shell, exitCode: process.exitCode,
    terminationReason: process.terminationReason,
    stdoutSha256: createHash('sha256').update(process.stdout).digest('hex'),
    stderrSha256: createHash('sha256').update(process.stderr).digest('hex'),
    startedAt: process.startedAt, completedAt: process.completedAt,
    authoring: process.authoring
  }));
  await writeFile(target, `${JSON.stringify({ schemaVersion: 1, deviceId, executionIntent, outputs, processEvidence }, null, 2)}\n`, 'utf8');
  return ['.forgemind-outputs/persistent-project-data.json'];
}

async function excludeManagedEvidenceFromGit(workspacePath: string): Promise<void> {
  const excludePath = resolve(workspacePath, '.git', 'info', 'exclude');
  let exclude = ''; try { exclude = await readFile(excludePath, 'utf8'); } catch { /* new checkout */ }
  if (!exclude.split(/\r?\n/).includes('.forgemind-outputs/')) {
    await mkdir(resolve(excludePath, '..'), { recursive: true });
    await writeFile(excludePath, `${exclude}${exclude.endsWith('\n') || !exclude ? '' : '\n'}.forgemind-outputs/\n`, 'utf8');
  }
}

async function readAuthoringPayload(windowsWorkers: Pick<WindowsAuthoringRepository, 'readAuthoringBlob'>, jobId: string,
  entry: { sha256: string; sizeBytes: number; contentBase64?: string; blobSha256?: string }, label: string): Promise<Buffer> {
  if (entry.contentBase64 !== undefined) return Buffer.from(entry.contentBase64, 'base64');
  if (entry.blobSha256 !== entry.sha256) throw new Error(`Windows result reconciliation failed: ${label} has an invalid blob reference.`);
  const content = await windowsWorkers.readAuthoringBlob(jobId, entry.blobSha256);
  if (!content) throw new Error(`Windows result reconciliation failed: ${label} is unavailable from artifact storage.`);
  return content;
}

async function readVerifiedWindowsPatch(windowsWorkers: Pick<WindowsAuthoringRepository, 'readAuthoringBlob'>, result: WindowsAuthoringResult): Promise<Buffer> {
  const bundle = result.resultBundle;
  const patch = result.patchBlobSha256
    ? await readAuthoringPayload(windowsWorkers, result.jobId, { ...bundle, blobSha256: result.patchBlobSha256 }, 'Git binary patch')
    : Buffer.from(result.patch, 'utf8');
  if (bundle.version !== 1 || bundle.format !== 'git-binary-patch'
    || !isMaterializedReusablePatch(patch.length, createHash('sha256').update(patch).digest('hex'), bundle)) {
    throw new Error('Windows result reconciliation failed: result bundle hash or size does not match its binary patch.');
  }
  return patch;
}

async function reconstructWindowsPatchTree(workspacePath: string, baseCommit: string, patch: Buffer, signal?: AbortSignal): Promise<string> {
  const directory = await mkdtemp(resolve(tmpdir(), 'forgemind-authoring-index-'));
  const env = { ...process.env, GIT_INDEX_FILE: resolve(directory, 'index') };
  try {
    await runGitCapture(workspacePath, ['read-tree', baseCommit], signal, env);
    if (patch.length > 0) await runGitApply(workspacePath, patch, false, signal, 'cached', env);
    return (await runGitCapture(workspacePath, ['write-tree'], signal, env)).trim();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function verifyWindowsResultTree(workspacePath: string, result: WindowsAuthoringResult, signal?: AbortSignal): Promise<void> {
  const tree = await new Promise<string>((resolve, reject) => {
    const child = spawn('git', ['write-tree'], { cwd: workspacePath, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = ''; child.stdout.on('data', (chunk) => { stdout += String(chunk); }); child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    const abort = () => child.kill('SIGTERM'); signal?.addEventListener('abort', abort, { once: true }); child.once('error', reject);
    child.once('close', (code) => { signal?.removeEventListener('abort', abort); code === 0 ? resolve(stdout.trim()) : reject(new Error(`Windows tree verification failed: ${stderr}`)); });
  });
  if (tree.toLowerCase() !== result.resultTreeSha.toLowerCase()) {
    const legacyCrlf = await verifyLegacyWindowsCrlfResultTree(workspacePath, result.tree, result.resultTreeSha, signal);
    if (!legacyCrlf) throw new Error('Windows result reconciliation failed: reconstructed Git tree does not match the runner result tree.');
    // The authenticated patch and reconstructed index are authoritative. Old
    // runners calculated the advertised identity from CRLF checkout bytes;
    // keep the remainder of this workflow on the canonical Git identity.
    result.resultTreeSha = tree;
    if (result.realEngineEvidence) result.realEngineEvidence.resultTreeSha = tree;
  }
  const supplied = new Set(result.resultBundle.lfsObjects.map(({ oid }) => oid.toLowerCase()));
  const indexedPaths = await readIndexedPaths(workspacePath, signal);
  for (const { path } of selectIndexedResultTreeEntries(result.tree, indexedPaths)) {
    const indexed = await readPossibleGitLfsPointer(workspacePath, path, signal);
    if (indexed === undefined) continue;
    const pointer = indexed.match(/^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\noid sha256:([a-f0-9]{64})\r?\nsize \d+\r?\n?$/);
    if (pointer && !supplied.has(pointer[1]!.toLowerCase())) throw new Error(`Windows result reconciliation failed: missing Git LFS object ${pointer[1]} for ${path}.`);
  }
}

const LEGACY_CRLF_TEXT_MAX_BYTES = 16 * 1024 * 1024;

/** Compatibility for results produced before index-canonical tree metadata.
 * Acceptance is deliberately narrow: every resulting path and mode must be
 * present and every blob must either match exactly or, for text only, match
 * after LF -> CRLF checkout conversion. The old advertised tree could be a
 * stale checkpoint identity, so the authenticated patch plus the complete
 * path/content manifest are the compatibility proof. */
export async function verifyLegacyWindowsCrlfResultTree(workspacePath: string, entries: WindowsAuthoringResult['tree'],
  _advertisedTreeSha: string, signal?: AbortSignal): Promise<boolean> {
  const changedPaths = (await runGitCapture(workspacePath,
    ['diff', '--cached', '--name-only', '--diff-filter=ACMRTUXB', '-z', 'HEAD'], signal))
    .split('\0').filter(Boolean).map((path) => path.replaceAll('\\', '/')).sort((left, right) => left.localeCompare(right));
  const normalizedEntries = entries.map((entry) => ({ ...entry, path: entry.path.replaceAll('\\', '/') }))
    .sort((left, right) => left.path.localeCompare(right.path));
  if (new Set(normalizedEntries.map(({ path }) => path)).size !== normalizedEntries.length
    || changedPaths.length !== normalizedEntries.length
    || changedPaths.some((path, index) => path !== normalizedEntries[index]?.path)) return false;

  let converted = 0;
  for (const entry of normalizedEntries) {
    const listing = await runGitCapture(workspacePath, ['ls-files', '--stage', '-z', '--', entry.path], signal);
    const match = /^(\d{6}) ([a-f0-9]+) 0\t([\s\S]+)\0$/i.exec(listing);
    if (!match || match[1] !== entry.mode || match[3]!.replaceAll('\\', '/') !== entry.path) return false;
    const inspected = await inspectGitBlob(workspacePath, match[2]!, !entry.binary, signal);
    if (inspected.sha256 === entry.sha256.toLowerCase() && inspected.sizeBytes === entry.sizeBytes) continue;
    if (entry.binary || inspected.binary || !inspected.content || inspected.sizeBytes > LEGACY_CRLF_TEXT_MAX_BYTES) return false;
    const crlf = convertLfCheckoutToCrlf(inspected.content);
    if (crlf.length !== entry.sizeBytes || createHash('sha256').update(crlf).digest('hex') !== entry.sha256.toLowerCase()) return false;
    converted += 1;
  }
  return converted > 0;
}

function convertLfCheckoutToCrlf(content: Buffer): Buffer {
  const chunks: Buffer[] = []; let start = 0;
  for (let index = 0; index < content.length; index += 1) {
    if (content[index] !== 0x0a || (index > 0 && content[index - 1] === 0x0d)) continue;
    chunks.push(content.subarray(start, index), Buffer.from('\r\n')); start = index + 1;
  }
  chunks.push(content.subarray(start));
  return Buffer.concat(chunks);
}

async function inspectGitBlob(workspacePath: string, objectId: string, retainContent: boolean, signal?: AbortSignal): Promise<{
  sha256: string; sizeBytes: number; binary: boolean; content?: Buffer;
}> {
  return await new Promise((resolveResult, reject) => {
    const child = spawn('git', ['cat-file', 'blob', objectId], { cwd: workspacePath, stdio: ['ignore', 'pipe', 'pipe'] });
    const hash = createHash('sha256'); const chunks: Buffer[] = []; let sizeBytes = 0; let binary = false; let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      hash.update(chunk); sizeBytes += chunk.length; if (!binary && chunk.includes(0)) binary = true;
      if (retainContent && sizeBytes <= LEGACY_CRLF_TEXT_MAX_BYTES) chunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    const abort = () => child.kill('SIGTERM'); signal?.addEventListener('abort', abort, { once: true }); child.once('error', reject);
    child.once('close', (code) => {
      signal?.removeEventListener('abort', abort);
      if (code !== 0) { reject(new Error(`Git blob inspection failed: ${stderr}`)); return; }
      resolveResult({ sha256: hash.digest('hex'), sizeBytes, binary,
        ...(retainContent && sizeBytes <= LEGACY_CRLF_TEXT_MAX_BYTES ? { content: Buffer.concat(chunks) } : {}) });
    });
  });
}


async function readIndexedPaths(workspacePath: string, signal?: AbortSignal): Promise<Set<string>> {
  return new Set((await runGitCapture(workspacePath, ['ls-files', '-z'], signal)).split('\0').filter(Boolean)
    .map((path) => path.replaceAll('\\', '/')));
}

const MAX_GIT_LFS_POINTER_BYTES = 1024;

/** Avoid materializing ordinary multi-megabyte binary assets merely to learn
 * that they are not tiny Git LFS pointer files. */
async function readPossibleGitLfsPointer(workspacePath: string, path: string, signal?: AbortSignal): Promise<string | undefined> {
  const sizeText = await runGitCapture(workspacePath, ['cat-file', '-s', `:${path}`], signal);
  const size = Number(sizeText.trim());
  if (!Number.isSafeInteger(size) || size < 0) throw new Error(`Git reconciliation returned an invalid object size for ${path}.`);
  if (size > MAX_GIT_LFS_POINTER_BYTES) return undefined;
  return runGitCapture(workspacePath, ['show', `:${path}`], signal);
}

/** Result metadata from older Windows runners may contain the deleted spelling
 * of a case-only rename because NTFS resolves both spellings to one file. The
 * reconstructed Git index is authoritative and case-sensitive, so only exact
 * index members are eligible for follow-up evidence and LFS inspection. */
export function selectIndexedResultTreeEntries<T extends { path: string }>(tree: T[], indexedPaths: ReadonlySet<string>): T[] {
  return tree.filter(({ path }) => indexedPaths.has(path.replaceAll('\\', '/')));
}

async function runGitCapture(workspacePath: string, args: string[], signal?: AbortSignal, env?: NodeJS.ProcessEnv): Promise<string> {
  signal?.throwIfAborted();
  return new Promise<string>((resolveOutput, reject) => {
    const child = spawn('git', args, { cwd: workspacePath, env, stdio: ['ignore', 'pipe', 'pipe'] }); let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); }); child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    const abort = () => child.kill('SIGTERM'); signal?.addEventListener('abort', abort, { once: true }); child.once('error', reject);
    child.once('close', (code) => { signal?.removeEventListener('abort', abort); code === 0 ? resolveOutput(stdout) : reject(new Error(`Git reconciliation failed: ${stderr}`)); });
  });
}

export async function replaceGitPatch(workspacePath: string, previousPatch: string | Buffer, patch: string | Buffer, signal?: AbortSignal): Promise<void> {
  const hasPreviousPatch = typeof previousPatch === 'string' ? Boolean(previousPatch.trim()) : previousPatch.length > 0;
  if (hasPreviousPatch) {
    // Both patches are complete, base-relative representations of the managed
    // checkout. Restore tracked paths to that base first so replacement works
    // whether the previous result was staged, unstaged, or LFS-hydrated.
    await runGitCapture(workspacePath, ['restore', '--source=HEAD', '--staged', '--worktree', '--', '.'], signal);
  }
  try {
    if (typeof patch === 'string' ? patch.trim() : patch.length > 0) await runGitApply(workspacePath, patch, false, signal);
  } catch (error) {
    if (hasPreviousPatch) await runGitApply(workspacePath, previousPatch, false, signal);
    throw error;
  }
}

async function runGitApply(workspacePath: string, patch: string | Buffer, reverse: boolean, signal?: AbortSignal,
  indexMode: 'index' | 'cached' = 'index', env?: NodeJS.ProcessEnv): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const child = spawn('git', ['apply', ...(reverse ? ['--reverse'] : []), `--${indexMode}`, '--binary', '--whitespace=nowarn', '-'], { cwd: workspacePath, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = ''; child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    const abort = () => child.kill('SIGTERM'); signal?.addEventListener('abort', abort, { once: true }); child.stdin.end(patch);
    child.once('error', reject); child.once('close', (code) => { signal?.removeEventListener('abort', abort); code === 0 ? resolve() : reject(new Error(`Windows result reconciliation failed: ${stderr}`)); });
  });
}

async function readGitPatch(workspacePath: string, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  return await new Promise<Buffer>((resolve, reject) => {
    const child = spawn('git', ['diff', '--binary', '--no-ext-diff', 'HEAD'], { cwd: workspacePath, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = []; let stderr = ''; let size = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > WINDOWS_AUTHORING_INPUT_MAX_BYTES) child.kill('SIGTERM');
      else chunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    const abort = () => child.kill('SIGTERM'); signal?.addEventListener('abort', abort, { once: true }); child.once('error', reject);
    child.once('close', (code) => {
      signal?.removeEventListener('abort', abort);
      if (size > WINDOWS_AUTHORING_INPUT_MAX_BYTES) reject(new Error('Windows checkpoint patch exceeds the supported transport size.'));
      else if (code === 0) resolve(Buffer.concat(chunks, size));
      else reject(new Error(`Could not read current Windows patch: ${stderr}`));
    });
  });
}

let preferChatQueue = true;

export async function runDatabaseWorkerOnce(options: { deferInterruptSignals?: boolean } = {}) {
  const prisma = getPrismaClient();
  const repository = createRepository(prisma);
  const windowsWorkers = new WindowsWorkerRepository(prisma);
  let allAIProviderConnections = await listAIProviderConnectionSecrets(repository);
  if (allAIProviderConnections.length === 0) {
    const legacyDefaultConnection = await readAIProviderConnectionSecret(repository);
    if (legacyDefaultConnection) allAIProviderConnections = [legacyDefaultConnection];
  }
  const defaultAIProviderConnection = allAIProviderConnections.find((connection) => connection.isDefault)
    ?? allAIProviderConnections[0];
  const providerOverride = process.env.FORGEMIND_PROVIDER as ProviderKind | undefined;
  const fallbackProviderOverride = process.env.FORGEMIND_FALLBACK_PROVIDER as ProviderKind | undefined;
  const providerConnectionIdOverride = process.env.FORGEMIND_PROVIDER_CONNECTION_ID?.trim() || undefined;
  const fallbackProviderConnectionIdOverride = process.env.FORGEMIND_FALLBACK_PROVIDER_CONNECTION_ID?.trim() || undefined;
  const providerKind = providerOverride ?? defaultAIProviderConnection?.provider ?? 'codex';
  const providerModel = resolveProviderModel(providerKind, defaultAIProviderConnection);
  const claimTimeoutMinutes = Number(process.env.FORGEMIND_QUEUE_CLAIM_TIMEOUT_MINUTES ?? 2);
  const recovery = await repository.recoverStuckQueueJobs(claimTimeoutMinutes);
  const recoveredChatRuns = await repository.recoverStuckChatRuns(claimTimeoutMinutes);
  const recoveredProjectAudits = await repository.recoverStuckProjectAudits(claimTimeoutMinutes);
  if (preferChatQueue) {
    const chatResult = await runNextChatTurn(repository);
    if (chatResult) {
      preferChatQueue = false;
      return chatResult;
    }
  }
  const auditResult = await runNextProjectAudit({
    repository,
    defaultConnection: defaultAIProviderConnection,
    availableConnections: allAIProviderConnections,
    providerOverride,
    fallbackProviderOverride,
    providerConnectionIdOverride,
    fallbackProviderConnectionIdOverride
  });
  if (auditResult) return auditResult;
  const claimed = await repository.claimNextSubmittedTask(providerKind, providerModel);

  if (!claimed) {
    const chatResult = await runNextChatTurn(repository);
    if (chatResult) {
      preferChatQueue = false;
      return chatResult;
    }
    return {
      claimed: false,
      message: 'No submitted task or project audit found.',
      recoveredQueueJobs: recovery.recoveredCount,
      recoveredChatRuns,
      recoveredProjectAudits
    };
  }
  preferChatQueue = true;
  const stopQueueHeartbeat = startQueueClaimHeartbeat(repository, claimed.queueJobId, claimTimeoutMinutes);
  const taskAbortController = new AbortController();
  const stopCancellationWatcher = startTaskCancellationWatcher(repository, claimed.task.id, taskAbortController);
  const stopInterruptionRecovery = installWorkerInterruptionRecovery({
    repository,
    queueJobId: claimed.queueJobId,
    taskId: claimed.task.id,
    taskRunId: claimed.taskRun.id,
    stopQueueHeartbeat,
    deferInterruptSignals: options.deferInterruptSignals ?? false
  });
  const finalizeQueueJob = async (
    status: 'succeeded' | 'failed' | 'cancelled',
    errorMessage?: string,
    retryable = true
  ) => {
    stopQueueHeartbeat();
    stopCancellationWatcher();
    stopInterruptionRecovery();
    if (!retryable) {
      await repository.finalizeQueueJob(claimed.queueJobId, status, errorMessage, false);
    } else if (errorMessage === undefined) {
      await repository.finalizeQueueJob(claimed.queueJobId, status);
    } else {
      await repository.finalizeQueueJob(claimed.queueJobId, status, errorMessage);
    }
  };

  let iterationNumber = 0;
  let attemptCount = 0;
  let changedFiles = 0;
  let diffLines = 0;
  let repeatedErrorCount = 0;
  let lastErrorFingerprint: string | undefined;
  const cumulativeProviderTotals = new Map<string, ProviderUsageMeasurement>();
  let lastProviderActivityAuditAt = 0;
  const measuredUsage = {
    measurements: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    totalTokens: 0,
    completeBreakdown: true,
    actualCostUsd: 0,
    completeCost: true
  };
  const startedAtMs = Date.now();
  const workspaceRoot = resolveWorkerWorkspaceRoot();
  const projectConfig = parseProjectConfig(claimed.project.configYaml);
  const executionIntent = claimed.task.executionIntent ?? legacyTaskExecutionIntent({
    implementationOwner: projectConfig?.workflow.implementation_owner ?? 'linux',
    requiredCapabilities: projectConfig?.workflow.windows_authoring_capabilities,
    requiresUnrealAssets: projectConfig?.workflow.windows_authoring_requires_unreal_assets
  });
  const requiresGitHub = !projectConfig
    || projectConfig.workflow.create_issue
    || projectConfig.workflow.create_branch
    || projectConfig.workflow.create_draft_pr
    || projectConfig.workflow.auto_push;
  const githubConnection = requiresGitHub ? await repository.getGitHubConnectionSecret() : undefined;
  const github = requiresGitHub
    ? (githubConnection
        ? new GitHubAppAdapter({ token: githubConnection.token, apiBaseUrl: githubConnection.apiBaseUrl })
        : await createGitHubAdapterFromEnv())
    : undefined;
  let resourcePolicy: WorkerResourcePolicy;
  try {
    resourcePolicy = resolveWorkerResourcePolicy(claimed.project.configYaml);
    await runWorkspaceRetentionCleanup(repository, workspaceRoot, claimed.task.id, resourcePolicy);
    await assertFreeSpaceForWorker(workspaceRoot, resourcePolicy);
  } catch (error) {
    const message = sanitizeAuditErrorMessage(toErrorMessage(error));
    await repository.failTask(claimed.task.id, message, 'failed');
    await repository.finishTaskRun({
      taskRunId: claimed.taskRun.id,
      status: 'failed',
      errorMessage: message,
      iterationCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      usageSource: 'unavailable',
      estimatedCostUsd: 0,
      actualCostUsd: null
    });
    await finalizeQueueJob('failed', message, false);
    return {
      claimed: true,
      taskId: claimed.task.id,
      status: 'failed'
    };
  }
  const selection = await resolveProviderSelection({
    repository,
    projectConfig,
    projectProviderConnectionId: claimed.project.aiProviderConnectionId,
    defaultConnection: defaultAIProviderConnection,
    availableConnections: allAIProviderConnections,
    providerOverride,
    fallbackProviderOverride,
    providerConnectionIdOverride,
    fallbackProviderConnectionIdOverride
  });
  const selectedProviderModel = resolveProviderModel(selection.primary.kind, selection.primary.connection);
  if (claimed.taskRun.provider !== selection.primary.kind || claimed.taskRun.model !== selectedProviderModel) {
    await repository.updateTaskRunProvider({
      taskRunId: claimed.taskRun.id,
      provider: selection.primary.kind,
      model: selectedProviderModel
    });
    claimed.taskRun.provider = selection.primary.kind;
    claimed.taskRun.model = selectedProviderModel;
  }
  const routingState: ModelRoutingState = { decision: claimed.task.modelRoutingDecision };
  const modelProfile = resolveConfiguredModelProfile(projectConfig?.ai.model_profile);
  const refreshRuntimeProvider = createRuntimeProviderRefresher(repository, modelProfile, routingState);
  const primaryRuntimeProvider = buildRuntimeProvider(selection.primary.kind, selection.primary.connection, modelProfile, routingState);
  const fallbackRuntimeProviders = selection.fallbacks.map((candidate) =>
    buildRuntimeProvider(candidate.kind, candidate.connection, modelProfile, routingState));
  let providerSession: ProviderSessionContext;
  let activeConnectionId = selection.primary.connection?.id ?? null;
  const { provider, getLastProviderKind, getLastConnectionId } = createPolicyAwareProvider({
    primary: primaryRuntimeProvider,
    fallbacks: fallbackRuntimeProviders,
    refreshCandidate: refreshRuntimeProvider,
    onConnectionSwitch: async (candidate) => {
      activeConnectionId = candidate.connectionId;
      // Provider-native conversation ids are credential specific. Preserve the
      // repository checkpoint, but start a fresh conversation for another account.
      providerSession.id = undefined;
      providerSession.provider = candidate.kind;
      providerSession.model = candidate.model ?? undefined;
      await repository.updateTaskProviderSession({
        taskId: claimed.task.id,
        sessionId: undefined,
        provider: candidate.kind,
        model: candidate.model ?? candidate.kind,
        connectionId: candidate.connectionId ?? undefined
      });
    },
    audit: (event) => repository.writeAudit({
      actorType: 'system',
      eventType: event.eventType,
      taskId: claimed.task.id,
      payload: {
        taskRunId: claimed.taskRun.id,
        queueJobId: claimed.queueJobId ?? null,
        ...event.payload
      }
    })
  });
  const reviewerSelection = await resolveReviewerSelection({
    repository,
    projectConfig,
    primary: selection.primary,
    fallback: selection.fallback,
    defaultConnection: defaultAIProviderConnection
  });
  const reviewerRuntimeProvider = buildRuntimeProvider(reviewerSelection.kind, reviewerSelection.connection,
    modelProfile, routingState);
  const reviewerFallbackRuntimeProviders = [selection.primary, ...selection.fallbacks]
    .filter((candidate) => candidate.kind === reviewerSelection.kind && candidate.connection?.id !== reviewerSelection.connection?.id)
    .map((candidate) => buildRuntimeProvider(candidate.kind, candidate.connection,
      modelProfile, routingState));
  const reviewProviderModel = resolveProviderModel(reviewerSelection.kind, reviewerSelection.connection);
  const reviewProviderSession: ProviderSessionContext = {
    provider: reviewerSelection.kind,
    model: reviewProviderModel
  };
  const { provider: reviewProvider } = createPolicyAwareProvider({
    primary: reviewerRuntimeProvider,
    fallbacks: reviewerFallbackRuntimeProviders,
    refreshCandidate: refreshRuntimeProvider,
    onConnectionSwitch: (candidate) => {
      // Review sessions are intentionally independent from implementation and
      // credential specific. A failover therefore starts a fresh read-only turn.
      reviewProviderSession.id = undefined;
      reviewProviderSession.provider = candidate.kind;
      reviewProviderSession.model = candidate.model ?? candidate.kind;
    },
    audit: (event) => repository.writeAudit({
      actorType: 'system',
      eventType: event.eventType,
      taskId: claimed.task.id,
      payload: {
        taskRunId: claimed.taskRun.id,
        queueJobId: claimed.queueJobId ?? null,
        phase: 'review',
        ...event.payload
      }
    })
  });
  const primaryConnectionId = selection.primary.connection?.id;
  const hasCompatibleProviderSession = claimed.task.providerSessionProvider === selection.primary.kind
    && claimed.task.providerSessionConnectionId === primaryConnectionId;
  providerSession = {
    id: hasCompatibleProviderSession ? claimed.task.providerSessionId : undefined,
    provider: hasCompatibleProviderSession ? claimed.task.providerSessionProvider : selection.primary.kind,
    model: hasCompatibleProviderSession ? claimed.task.providerSessionModel : selectedProviderModel,
    onUpdate: async (session) => {
      activeConnectionId = getLastConnectionId();
      await repository.updateTaskProviderSession({
        taskId: claimed.task.id,
        sessionId: session.id,
        provider: session.provider,
        model: session.model,
        connectionId: activeConnectionId ?? undefined
      });
    }
  };
  const resumeContext = await resolveTaskResumeContext(
    repository,
    claimed.task.id,
    claimed.queueReason,
    claimed.taskRun.id,
    claimed.queueErrorMessage
  );
  if (resumeContext?.workflowResume) {
    const resume = resumeContext.workflowResume;
    await repository.writeAudit({
      actorType: 'system',
      eventType: 'task_retry_resume_decision',
      taskId: claimed.task.id,
      payload: {
        taskRunId: claimed.taskRun.id,
        queueJobId: claimed.queueJobId ?? null,
        queueReason: claimed.queueReason ?? null,
        kind: resume.kind,
        resumeFrom: resume.resumeFrom ?? null,
        decisionReason: resume.decisionReason ?? null,
        decisionEvidence: resume.decisionEvidence ?? null,
        attempt: resume.attempt ?? null,
        skippedExternalEffects: resume.completedOperations ?? [],
        reusedValidationChecks: resume.passedValidationChecks?.map((check) => ({
          command: check.command,
          inputHash: check.inputHash ?? null
        })) ?? []
      }
    });
  }
  let costEstimate = {
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostUsd: 0
  };
  let costEstimateAvailable = true;
  try {
    costEstimate = await primaryRuntimeProvider.provider.estimateCost({
      prompt: claimed.task.prompt,
      repositorySizeHint: 'small'
    });
  } catch (error) {
    costEstimateAvailable = false;
    const message = sanitizeAuditErrorMessage(toErrorMessage(error));
    await repository.writeAudit({
      actorType: 'system',
      eventType: 'task_cost_estimate_unavailable',
      taskId: claimed.task.id,
      payload: { taskRunId: claimed.taskRun.id, message }
    });
  }
  const getRunUsageFields = () => ({
    inputTokens: measuredUsage.completeBreakdown ? measuredUsage.inputTokens : 0,
    outputTokens: measuredUsage.completeBreakdown ? measuredUsage.outputTokens : 0,
    totalTokens: measuredUsage.totalTokens,
    usageSource:
      measuredUsage.measurements === 0
        ? 'unavailable'
        : (measuredUsage.completeBreakdown ? 'actual_breakdown' : 'actual_total'),
    estimatedCostUsd: costEstimate.estimatedCostUsd,
    actualCostUsd:
      measuredUsage.measurements > 0 && measuredUsage.completeCost
        ? measuredUsage.actualCostUsd
        : null
  });

  const storedCaptures = typeof windowsWorkers.listCaptureEvidence === 'function' ? await windowsWorkers.listCaptureEvidence(claimed.task.id) : [];
  const visualEvidence = await Promise.all(storedCaptures.map(async (capture) => {
    const directory = resolve(workspaceRoot, '.visual-evidence', claimed.task.id);
    await mkdir(directory, { recursive: true });
    const localPath = resolve(directory, `${capture.artifactHash}.png`);
    const bytes = Buffer.from(capture.contentBase64, 'base64');
    if (createHash('sha256').update(bytes).digest('hex') !== capture.artifactHash.toLowerCase()) throw new Error('Persisted visual evidence hash mismatch.');
    await writeFile(localPath, bytes);
    return { artifactHash: capture.artifactHash, resultTreeSha: capture.resultTreeSha, buildId: capture.buildId,
      scene: capture.scene, settings: capture.settings, localPath, contentBase64: capture.contentBase64 };
  }));

  try {
    const result = await runWorkerTask({
      project: claimed.project,
      task: claimed.task,
      providerKind: selection.primary.kind,
      provider,
      reviewProvider,
      workspaceRoot,
      visualEvidence,
      implementationOwner: executionIntent.executor,
      implementOnWindows: executionIntent.executor === 'windows'
        ? async (implementationInput) => implementThroughWindowsLease(windowsWorkers, {
            project: claimed.project, taskId: claimed.task.id, taskRunId: claimed.taskRun.id,
            workspacePath: `${workspaceRoot}/${claimed.task.id}`, prompt: implementationInput.prompt,
            acceptanceCriteria: implementationInput.plan.acceptanceCriteria, baseCommitSha: implementationInput.baseCommitSha,
            previousValidationError: implementationInput.previousValidationError, previousReviewBlockers: implementationInput.previousReviewBlockers,
            executionIntent,
            modelRoute: implementationInput.modelRoute,
            signal: implementationInput.signal
          })
        : undefined,
      resourcePolicy,
      usageSummary: costEstimateAvailable
        ? `Pre-run estimate: ${costEstimate.inputTokens} input tokens, ${costEstimate.outputTokens} output tokens, ${costEstimate.estimatedCostUsd.toFixed(4)} USD`
        : 'Pre-run cost estimate unavailable; execution continued.',
      resume: resumeContext?.workflowResume,
      providerSession,
      reviewProviderSession,
      github,
      signal: taskAbortController.signal,
      hooks: {
        onActivity: async (activity) => {
          await repository.writeAudit({
            actorType: activity.phase === 'github' ? 'github' : 'agent',
            eventType: 'task_activity',
            taskId: claimed.task.id,
            payload: {
              taskRunId: claimed.taskRun.id,
              phase: activity.phase,
              state: activity.state,
              title: activity.title,
              detail: activity.detail ?? null,
              operation: activity.operation ?? null,
              attempt: activity.attempt ?? null,
              elapsedMs: activity.elapsedMs ?? null,
              exitCode: activity.exitCode ?? null,
              metadata: activity.metadata ?? null
            }
          });
        },
        onStatus: async (status, payload = {}) => {
          throwIfTaskCancelled(taskAbortController.signal);
          await repository.transitionTask(claimed.task.id, status, payload);
        },
        onIterationStarted: async (iteration) => {
          await repository.writeAudit({
            actorType: 'agent',
            eventType: 'task_iteration_started',
            taskId: claimed.task.id,
            payload: {
              taskRunId: claimed.taskRun.id,
              phase: iteration.phase,
              prompt: iteration.prompt,
              providerPrompt: iteration.providerPrompt ?? null,
              attempt: iteration.attempt
            }
          });
        },
        onIssue: async (issue) => {
          await repository.updateTaskGitHubFields(claimed.task.id, {
            githubIssueNumber: issue.issueNumber,
            githubIssueUrl: issue.issueUrl
          });
        },
        onBranch: async (branchName) => {
          await repository.updateTaskGitHubFields(claimed.task.id, { branchName });
        },
        onPullRequest: async (pullRequest) => {
          await repository.updateTaskGitHubFields(claimed.task.id, {
            pullRequestNumber: pullRequest.pullRequestNumber,
            pullRequestUrl: pullRequest.pullRequestUrl
          });
        },
        onGitHubOperationFailed: async (failure) => {
          const errorMessage = sanitizeAuditErrorMessage(failure.errorMessage);
          await repository.writeAudit({
            actorType: 'system',
            eventType: 'task_github_operation_failed',
            taskId: claimed.task.id,
            payload: {
              taskRunId: claimed.taskRun.id,
              queueJobId: claimed.queueJobId ?? null,
              operation: failure.operation,
              errorMessage,
              provider: getLastProviderKind(),
              model: getLastProviderKind(),
              context: failure.context ?? null
            }
          });
        },
        onCheckpoint: async (checkpoint) => {
          await repository.recordTaskCheckpoint({
            taskId: claimed.task.id,
            taskRunId: claimed.taskRun.id,
            ...checkpoint
          });
        },
        onProviderActivity: async (activity) => {
          if (activity.routingDecision) {
            routingState.decision = activity.routingDecision;
            claimed.task.modelRoutingDecision = activity.routingDecision;
            await repository.updateTaskModelRoutingDecision(claimed.task.id, activity.routingDecision);
            await repository.updateTaskRunProvider({
              taskRunId: claimed.taskRun.id,
              provider: selection.primary.kind,
              model: activity.routingDecision.implementation.model
            });
            claimed.taskRun.model = activity.routingDecision.implementation.model;
            await repository.writeAudit({
              actorType: 'agent',
              eventType: 'task_model_route_selected',
              taskId: claimed.task.id,
              payload: {
                taskRunId: claimed.taskRun.id,
                decision: activity.routingDecision as unknown as JsonValue
              }
            });
          }
          let normalizedUsage: ProviderUsageMeasurement | undefined;
          if (activity.usage) {
            const usage = normalizeProviderUsageMeasurement(activity.phase, activity.usage, cumulativeProviderTotals);
            normalizedUsage = usage;
            measuredUsage.measurements += 1;
            measuredUsage.totalTokens += usage.totalTokens;
            if (usage.inputTokens === undefined || usage.outputTokens === undefined) {
              measuredUsage.completeBreakdown = false;
            } else {
              measuredUsage.inputTokens += usage.inputTokens;
              measuredUsage.outputTokens += usage.outputTokens;
              measuredUsage.cachedTokens += usage.cachedTokens ?? 0;
            }
            if (usage.actualCostUsd === undefined) {
              measuredUsage.completeCost = false;
            } else {
              measuredUsage.actualCostUsd += usage.actualCostUsd;
            }

            await repository.recordProviderUsage({
              taskId: claimed.task.id,
              taskRunId: claimed.taskRun.id,
              provider: usage.provider,
              model: usage.model,
              phase: activity.phase,
              attempt: activity.attempt,
              inputTokens: usage.inputTokens ?? 0,
              outputTokens: usage.outputTokens ?? 0,
              cachedTokens: usage.cachedTokens ?? 0,
              totalTokens: usage.totalTokens,
              usageSource: usage.source,
              estimatedCostUsd: 0,
              actualCostUsd: usage.actualCostUsd,
              requestId: usage.requestId,
              clientRequestId: usage.clientRequestId,
              pricingVersion: usage.pricingVersion
            });
          }
          const now = Date.now();
          if (activity.kind === 'workspace' && now - lastProviderActivityAuditAt < 1_500) {
            return;
          }
          if (activity.kind === 'workspace') {
            lastProviderActivityAuditAt = now;
          }
          await repository.writeAudit({
            actorType: 'agent',
            eventType: 'task_provider_activity',
            taskId: claimed.task.id,
            payload: {
              taskRunId: claimed.taskRun.id,
              phase: activity.phase,
              attempt: activity.attempt,
              kind: activity.kind,
              message: activity.message,
              elapsedMs: activity.elapsedMs,
              provider: activity.usage?.provider ?? (activity.phase === 'review' ? reviewerSelection.kind : getLastProviderKind()),
              usage: normalizedUsage
                ? {
                    provider: normalizedUsage.provider,
                    model: normalizedUsage.model,
                    totalTokens: normalizedUsage.totalTokens,
                    inputTokens: normalizedUsage.inputTokens ?? null,
                    outputTokens: normalizedUsage.outputTokens ?? null,
                    cachedTokens: normalizedUsage.cachedTokens ?? null,
                    source: normalizedUsage.source,
                    actualCostUsd: normalizedUsage.actualCostUsd ?? null
                  }
                : null
            }
          });
        },
        onIteration: async (iteration) => {
          iterationNumber += 1;
          const diffStat = iteration.diffStat && typeof iteration.diffStat === 'object' && !Array.isArray(iteration.diffStat) ? iteration.diffStat : {};
          changedFiles = Math.max(changedFiles, typeof diffStat.filesChanged === 'number' ? diffStat.filesChanged : 0);
          const currentDiffLines =
            (typeof diffStat.insertions === 'number' ? diffStat.insertions : 0) + (typeof diffStat.deletions === 'number' ? diffStat.deletions : 0);
          diffLines = Math.max(diffLines, currentDiffLines);

          const errorFingerprint = buildIterationErrorFingerprint(iteration.phase, iteration.validationResult);
          if (errorFingerprint) {
            repeatedErrorCount = errorFingerprint === lastErrorFingerprint ? repeatedErrorCount + 1 : 1;
            lastErrorFingerprint = errorFingerprint;
          } else {
            repeatedErrorCount = 0;
            lastErrorFingerprint = undefined;
          }

          await repository.createIteration({
            taskRunId: claimed.taskRun.id,
            iterationNumber,
            ...iteration
          });

          attemptCount = Math.max(attemptCount, extractAttemptNumber(iteration));

        }
      }
    });
    throwIfTaskCancelled(taskAbortController.signal);

    await recordTaskAcceptanceEvidence(repository, {
      project: claimed.project,
      taskId: claimed.task.id,
      taskRunId: claimed.taskRun.id,
      result
    });
    if (result.status !== 'failed' && result.status !== 'validation_failed') {
      const externalChecks = result.externalValidationChecks ?? [];
      await repository.setTaskDeferredValidationCapabilities(
        claimed.task.id,
        Array.from(new Set(externalChecks.flatMap((check) => ['windows', ...(check.requiredCapabilities ?? [])])))
      );
      try {
        await enqueueExternalWindowsValidations(repository, windowsWorkers, {
          project: claimed.project,
          taskId: claimed.task.id,
          taskRunId: claimed.taskRun.id,
          commitSha: result.commitSha,
          checks: externalChecks
        });
      } catch (error) {
        await repository.writeAudit({
          actorType: 'system', eventType: 'windows_validation_enqueue_failed', projectId: claimed.project.id, taskId: claimed.task.id,
          payload: { errorMessage: toErrorMessage(error), taskRunId: claimed.taskRun.id }
        });
      }
    }

    let captureRepairActivated = false;
    if (result.status === 'validation_failed') {
      await repository.transitionTask(claimed.task.id, 'validation_failed', {
        validation: {
          command: result.validation.command,
          exitCode: result.validation.exitCode,
          stdout: result.validation.stdout,
          stderr: result.validation.stderr,
          passed: result.validation.passed
        }
      });
      await repository.finishTaskRun({
        taskRunId: claimed.taskRun.id,
        status: 'failed',
        summary: result.summary,
        errorMessage: result.validation.stderr || 'Validation failed.',
        runState: createBlockedRunState('validation_failed', result.validation.stderr || 'Validation failed.'),
        iterationCount: attemptCount,
        ...getRunUsageFields()
      });
      await finalizeQueueJob('failed', result.validation.stderr || 'Validation failed.', false);
    } else if (result.status === 'failed') {
      await repository.failTask(claimed.task.id, result.summary, 'failed');
      await repository.finishTaskRun({
        taskRunId: claimed.taskRun.id,
        status: 'failed',
        summary: result.summary,
        errorMessage: result.summary,
        runState: createFailedRunState('unknown', result.summary),
        iterationCount: attemptCount,
        ...getRunUsageFields()
      });
      await finalizeQueueJob('failed', result.summary, false);
    } else {
      await repository.transitionTask(claimed.task.id, 'ready_for_user_review', {
        pullRequestUrl: result.pullRequestUrl ?? null,
        branchName: result.branchName,
        implementationResult: result.implementationResult ?? null,
        deliveryResult: result.deliveryResult ?? null
      });
      if (result.status === 'completed') {
        await repository.transitionTask(claimed.task.id, 'completed');
        captureRepairActivated = typeof windowsWorkers.activatePendingCaptureRepair === 'function'
          ? await windowsWorkers.activatePendingCaptureRepair(claimed.task.id) : false;
        if (!captureRepairActivated) await repository.recordCompletedTaskProjectMemory({
          taskId: claimed.task.id,
          summary: result.summary,
          commitSha: result.commitSha,
          architectureUpdate: result.architectureUpdate
        });
        if (!captureRepairActivated) await advanceRoadmapAfterTaskCompletion(repository, claimed.task.id);
      }
      await repository.finishTaskRun({
        taskRunId: claimed.taskRun.id,
        status: 'succeeded',
        summary: result.summary,
        iterationCount: attemptCount,
        ...getRunUsageFields()
      });
      await finalizeQueueJob('succeeded');
      if (result.status === 'completed' && !captureRepairActivated) {
        await cleanupCompletedTaskWorkspace(workspaceRoot, claimed.task.id);
      }
    }

    return {
      claimed: true,
      taskId: claimed.task.id,
      result
    };
  } catch (error) {
    if (error instanceof TaskCancellationError || taskAbortController.signal.aborted) {
      await repository.finishTaskRun({
        taskRunId: claimed.taskRun.id,
        status: 'cancelled',
        errorMessage: 'Task cancelled by user.',
        iterationCount: attemptCount,
        ...getRunUsageFields()
      });
      await finalizeQueueJob('cancelled', 'Task cancelled by user.');
      return {
        claimed: true,
        taskId: claimed.task.id,
        status: 'cancelled'
      };
    }
    const message = sanitizeAuditErrorMessage(toErrorMessage(error));
    const status = error instanceof ProviderExecutionError ? 'provider_failed' : 'failed';
    const retryable = resolveTaskFailureRetryability(error);
    await repository.failTask(claimed.task.id, message, status);
    await repository.finishTaskRun({
      taskRunId: claimed.taskRun.id,
      status: 'failed',
      errorMessage: message,
      runState: createBlockedRunState(resolveBlockedRunReason(status), message),
      iterationCount: attemptCount,
      ...getRunUsageFields()
    });
    await finalizeQueueJob('failed', message, retryable);
    return {
      claimed: true,
      taskId: claimed.task.id,
      status
    };
  }
}

async function runNextProjectAudit(input: {
  repository: ForgeMindRepository;
  defaultConnection?: AIProviderConnectionSecret;
  availableConnections: AIProviderConnectionSecret[];
  providerOverride?: ProviderKind;
  fallbackProviderOverride?: ProviderKind;
  providerConnectionIdOverride?: string;
  fallbackProviderConnectionIdOverride?: string;
}) {
  const claimed = await input.repository.claimNextProjectAudit();
  if (!claimed) return undefined;

  const stopAuditHeartbeat = startProjectAuditHeartbeat(
    input.repository,
    claimed.job.id,
    Number(process.env.FORGEMIND_QUEUE_CLAIM_TIMEOUT_MINUTES ?? 2)
  );
  let cleanup: (() => Promise<void>) | undefined;
  try {
    const contract = claimed.project.projectContract;
    if (!contract) throw new Error('Project contract is required before the completion audit can run.');
    const githubConnection = await input.repository.getGitHubConnectionSecret();
    const github = githubConnection
      ? new GitHubAppAdapter({ token: githubConnection.token, apiBaseUrl: githubConnection.apiBaseUrl })
      : await createGitHubAdapterFromEnv();
    const projectConfig = parseProjectConfig(claimed.project.configYaml);
    const selection = await resolveProviderSelection({
      repository: input.repository,
      projectConfig,
      projectProviderConnectionId: claimed.project.aiProviderConnectionId,
      defaultConnection: input.defaultConnection,
      availableConnections: input.availableConnections,
      providerOverride: input.providerOverride,
      fallbackProviderOverride: input.fallbackProviderOverride,
      providerConnectionIdOverride: input.providerConnectionIdOverride,
      fallbackProviderConnectionIdOverride: input.fallbackProviderConnectionIdOverride
    });
    const modelProfile = resolveConfiguredModelProfile(projectConfig?.ai.model_profile);
    const { provider, getLastProviderKind } = createPolicyAwareProvider({
      primary: buildRuntimeProvider(selection.primary.kind, selection.primary.connection, modelProfile),
      fallbacks: selection.fallbacks.map((candidate) => buildRuntimeProvider(candidate.kind, candidate.connection, modelProfile)),
      refreshCandidate: createRuntimeProviderRefresher(input.repository, modelProfile),
      audit: (event) => input.repository.writeAudit({
        actorType: 'system',
        eventType: event.eventType,
        projectId: claimed.project.id,
        taskId: claimed.job.triggerTaskId,
        payload: {
          auditJobId: claimed.job.id,
          cycleId: claimed.cycle.id,
          ...event.payload
        }
      })
    });
    const nativeRepositoryAudit = provider.supportsNativeRepositoryAudit?.() === true;
    const triggerTask = claimed.job.triggerTaskId
      ? await input.repository.getTask(claimed.job.triggerTaskId)
      : undefined;
    const workspace = await prepareCapabilityAuditWorkspace({
      workspaceRoot: resolveWorkerWorkspaceRoot(),
      project: claimed.project,
      github,
      preferredBranch: triggerTask?.branchName,
      includeRepositoryContext: !nativeRepositoryAudit
    });
    cleanup = workspace.cleanup;

    let lastActivityAt = 0;
    const onActivity = async (activity: { kind: string; message: string; elapsedMs: number }) => {
      const now = Date.now();
      if (activity.kind !== 'lifecycle' && now - lastActivityAt < 2_000) return;
      lastActivityAt = now;
      await input.repository.writeAudit({
        actorType: 'agent',
        eventType: 'project_audit_activity',
        projectId: claimed.project.id,
        taskId: claimed.job.triggerTaskId,
        payload: {
          auditJobId: claimed.job.id,
          cycleId: claimed.cycle.id,
          kind: activity.kind,
          message: activity.message.slice(0, 4_000),
          elapsedMs: activity.elapsedMs
        }
      });
    };

    const targetRequirementIds = new Set(
      claimed.job.requirementIds.length > 0
        ? claimed.job.requirementIds
        : activeProjectContractRequirements(contract).map((requirement) => requirement.id)
    );
    let deferredRequirementCount = 0;
    for (const requirement of contract.requirements.filter((item) => targetRequirementIds.has(item.id))) {
      const roadmap = await input.repository.getProjectRoadmap(claimed.project.id);
      const capability = roadmap?.capabilities.find((item) => item.requirement.id === requirement.id);
      if (capability?.status === 'satisfied') continue;

      const requirementWorkItems = (roadmap?.steps ?? []).filter((step) =>
        step.requirementIds.includes(requirement.id)
      );
      if (requirementWorkItems.some((step) => step.status === 'pending' || step.status === 'running')) {
        deferredRequirementCount += 1;
        continue;
      }
      const workItems = requirementWorkItems.filter((step) => step.status === 'completed');
      const audit = await runCapabilityAudit({
        repository: input.repository,
        provider,
        project: claimed.project,
        cycleId: claimed.cycle.id,
        requirement,
        workItems,
        workspacePath: workspace.workspacePath,
        commitSha: workspace.commitSha,
        repositoryContext: nativeRepositoryAudit ? undefined : workspace.repositoryContext,
        supplementalContext: formatProjectArchitectureContext(
          claimed.project.projectArchitecture,
          `${requirement.title} ${requirement.description}`
        ),
        onActivity
      });

      if (audit.verdict === 'blocked') {
        await input.repository.finalizeProjectAudit(claimed.job.id, 'blocked', audit.summary);
        return { claimed: true, kind: 'project_audit', projectId: claimed.project.id, status: 'blocked', provider: getLastProviderKind() };
      }
      if (audit.verdict === 'partial') {
        const steps = audit.gapWorkItems.map((step) => ({
          title: step.title,
          description: formatGapStepDescription(step),
          acceptanceCriteria: step.acceptanceCriteria,
          requirementIds: step.requirementIds,
          deliverables: step.deliverables,
          changeRationale: step.changeRationale,
          dependsOnStepTitles: step.dependsOnStepTitles,
          validationFocus: step.validationFocus
        }));
        if (steps.length === 0) {
          const message = 'Capability audit found a gap but did not produce a new, traceable work item.';
          await input.repository.finalizeProjectAudit(claimed.job.id, 'blocked', message);
          return { claimed: true, kind: 'project_audit', projectId: claimed.project.id, status: 'blocked', provider: getLastProviderKind() };
        }
        await input.repository.saveProjectAuditGapProposal(claimed.job.id, {
          kind: 'capability', summary: audit.summary, commitSha: workspace.commitSha, newRequirements: [],
          steps: audit.gapWorkItems.map((step) => ({
            title: step.title,
            description: formatGapStepDescription(step),
            acceptanceCriteria: step.acceptanceCriteria,
            requirementIds: step.requirementIds,
            deliverables: step.deliverables,
            changeRationale: step.changeRationale,
            dependsOnStepTitles: step.dependsOnStepTitles,
            validationFocus: step.validationFocus
          }))
        });
        await input.repository.updateProjectRoadmapCycleStatus(claimed.cycle.id, 'partial');
        await input.repository.finalizeProjectAudit(claimed.job.id, 'succeeded');
        return {
          claimed: true,
          kind: 'project_audit',
          projectId: claimed.project.id,
          status: 'gaps_proposed',
          gapStepCount: steps.length,
          provider: getLastProviderKind()
        };
      }
    }

    const finalRoadmap = await input.repository.getProjectRoadmap(claimed.project.id);
    const remainingSteps = finalRoadmap?.steps.filter((step) =>
      step.cycleId === claimed.cycle.id && (step.status === 'pending' || step.status === 'running')
    ) ?? [];
    if (remainingSteps.length > 0) {
      await input.repository.updateProjectRoadmapCycleStatus(claimed.cycle.id, 'active');
      await input.repository.finalizeProjectAudit(claimed.job.id, 'succeeded');
      const nextTask = await startNextRoadmapStep(input.repository, claimed.project.id, claimed.cycle.id);
      return {
        claimed: true,
        kind: 'project_audit',
        projectId: claimed.project.id,
        status: deferredRequirementCount > 0 ? 'roadmap_continued' : 'capabilities_satisfied',
        nextTaskId: nextTask?.id,
        provider: getLastProviderKind()
      };
    }
    const allSatisfied = Boolean(finalRoadmap?.capabilities.length)
      && finalRoadmap!.capabilities.every((capability) => capability.status === 'satisfied');
    if (!allSatisfied) throw new Error('Capability audit finished without satisfying every project requirement.');

    if (!hasSatisfiedReleaseAudit(finalRoadmap?.evidence ?? [], contract, workspace.commitSha)) {
      const releaseAudit = await runReleaseAudit({
        repository: input.repository,
        provider,
        project: claimed.project,
        cycleId: claimed.cycle.id,
        workspacePath: workspace.workspacePath,
        commitSha: workspace.commitSha,
        repositoryContext: nativeRepositoryAudit ? undefined : workspace.repositoryContext,
        supplementalContext: formatProjectArchitectureContext(claimed.project.projectArchitecture, contract.summary),
        onActivity
      });
      if (releaseAudit.verdict === 'blocked') {
        await input.repository.finalizeProjectAudit(claimed.job.id, 'blocked', releaseAudit.summary);
        return { claimed: true, kind: 'project_audit', projectId: claimed.project.id, status: 'blocked', provider: getLastProviderKind() };
      }
      if (releaseAudit.verdict === 'partial') {
        const steps = releaseAudit.gapWorkItems.map((step) => ({
          title: step.title, description: formatGapStepDescription(step), acceptanceCriteria: step.acceptanceCriteria,
          requirementIds: step.requirementIds, deliverables: step.deliverables, changeRationale: step.changeRationale,
          dependsOnStepTitles: step.dependsOnStepTitles, validationFocus: step.validationFocus
        }));
        if (steps.length === 0) {
          const message = 'Release audit found a gap but did not produce a new, traceable work item.';
          await input.repository.finalizeProjectAudit(claimed.job.id, 'blocked', message);
          return { claimed: true, kind: 'project_audit', projectId: claimed.project.id, status: 'blocked', provider: getLastProviderKind() };
        }
        await input.repository.saveProjectAuditGapProposal(claimed.job.id, {
          kind: 'release', summary: releaseAudit.summary, commitSha: workspace.commitSha,
          newRequirements: releaseAudit.contractAmendments,
          steps: releaseAudit.gapWorkItems.map((step) => ({
            title: step.title,
            description: formatGapStepDescription(step),
            acceptanceCriteria: step.acceptanceCriteria,
            requirementIds: step.requirementIds,
            deliverables: step.deliverables,
            changeRationale: step.changeRationale,
            dependsOnStepTitles: step.dependsOnStepTitles,
            validationFocus: step.validationFocus
          }))
        });
        await input.repository.updateProjectRoadmapCycleStatus(claimed.cycle.id, 'partial');
        await input.repository.finalizeProjectAudit(claimed.job.id, 'succeeded');
        return {
          claimed: true,
          kind: 'project_audit',
          projectId: claimed.project.id,
          status: 'release_gaps_proposed',
          gapStepCount: steps.length,
          provider: getLastProviderKind()
        };
      }
    }

    const configuredPlanningModel = resolveProviderModel(selection.primary.kind, selection.primary.connection);
    const planningProviderModel = selection.primary.kind === 'github_copilot'
      ? configuredPlanningModel
      : resolveModelRoute({
          profile: resolveConfiguredModelProfile(projectConfig?.ai.model_profile),
          workload: 'standard',
          configuredModel: configuredPlanningModel
        }).model;
    const planningConnectionId = selection.primary.connection?.id;
    const hasCompatiblePlanningSession = claimed.project.planningSessionProvider === selection.primary.kind
      && claimed.project.planningSessionModel === planningProviderModel
      && claimed.project.planningSessionConnectionId === planningConnectionId;
    const planningSession: ProviderSessionContext = {
      id: hasCompatiblePlanningSession ? claimed.project.planningSessionId : undefined,
      provider: selection.primary.kind,
      model: planningProviderModel,
      onUpdate: async (session) => {
        const connectionId = session.provider === selection.primary.kind
          ? selection.primary.connection?.id
          : selection.fallback?.connection?.id;
        await input.repository.updateProjectPlanningSession({
          projectId: claimed.project.id,
          sessionId: session.id,
          provider: session.provider,
          model: session.model,
          connectionId
        });
      }
    };
    const extensionPlan = await provider.plan({
      taskId: `project-extension:${claimed.cycle.id}`,
      title: `Next extension for ${claimed.project.name}`,
      prompt: buildProjectExtensionProposalPrompt({
        projectName: claimed.project.name,
        completedObjective: claimed.cycle.objective,
        contractVersion: contract.version,
        contractSummary: contract.summary,
        completedCapabilities: activeProjectContractRequirements(contract).map((requirement) => requirement.title),
        projectBrief: claimed.project.brief,
        continuation: hasCompatiblePlanningSession
      }),
      repositoryPath: workspace.workspacePath,
      onActivity,
      session: planningSession
    });
    const extensionProposal = formatProjectExtensionProposal(extensionPlan);
    await input.repository.updateProjectRoadmapCycleStatus(claimed.cycle.id, 'completed');
    await input.repository.setProjectRoadmapCycleExtensionProposal(claimed.cycle.id, {
      proposal: extensionProposal,
      status: 'awaiting_extension_decision'
    });
    await input.repository.finalizeProjectAudit(claimed.job.id, 'succeeded');
    return { claimed: true, kind: 'project_audit', projectId: claimed.project.id, status: 'awaiting_extension_decision', provider: getLastProviderKind() };
  } catch (error) {
    const message = sanitizeAuditErrorMessage(toErrorMessage(error));
    const finalized = await input.repository.finalizeProjectAudit(claimed.job.id, 'failed', message);
    return {
      claimed: true,
      kind: 'project_audit',
      projectId: claimed.project.id,
      status: finalized.retryScheduled ? 'retry_scheduled' : 'failed',
      errorMessage: message
    };
  } finally {
    stopAuditHeartbeat();
    await cleanup?.();
  }
}

function formatGapStepDescription(step: {
  description: string;
  inScope: string[];
  outOfScope: string[];
}): string {
  return [
    step.description,
    step.inScope.length > 0 ? `In scope:\n${step.inScope.map((item) => `- ${item}`).join('\n')}` : '',
    step.outOfScope.length > 0 ? `Out of scope:\n${step.outOfScope.map((item) => `- ${item}`).join('\n')}` : ''
  ].filter(Boolean).join('\n\n');
}

interface RuntimeProvider {
  kind: ProviderKind;
  contextId: string;
  connectionId: string | null;
  model: string | null;
  refreshableCredential: boolean;
  provider: AIProvider;
}

function resolveConfiguredModelProfile(projectProfile?: AgentConfig['ai']['model_profile']): AgentConfig['ai']['model_profile'] {
  const environmentProfile = process.env.FORGEMIND_MODEL_PROFILE;
  if (environmentProfile === 'fast' || environmentProfile === 'balanced' || environmentProfile === 'deep') return environmentProfile;
  return projectProfile ?? 'balanced';
}

function buildRuntimeProvider(
  kind: ProviderKind,
  connection?: AIProviderConnectionSecret,
  modelProfile: AgentConfig['ai']['model_profile'] = 'balanced',
  routingState?: ModelRoutingState
): RuntimeProvider {
  if (connection?.authMode === 'codex_oauth') {
    throw new Error(`Provider connection "${connection.id}" uses removed ChatGPT OAuth authentication. Replace it with an OpenAI API key connection.`);
  }
  const contextId = connection?.id ?? `${kind}:env`;

  return {
    kind,
    contextId,
    connectionId: connection?.id ?? null,
    model: resolveProviderModel(kind, connection),
    refreshableCredential: connection?.authMode === 'chatgpt_plan_oauth',
    provider: createProvider(kind, {
      ...(connection?.provider === kind ? {
        apiKey: connection.apiKey,
        accessToken: connection.accessToken,
        authMode: connection.authMode,
        codexHome: connection.codexHome,
        model: connection.model,
        allowedModels: connection.allowedModels
      } : {}),
      modelProfile,
      routingState,
      useCli: kind === 'codex'
    })
  };
}

interface ProviderPolicyAuditEvent {
  eventType: string;
  payload: Record<string, unknown>;
}

interface PolicyAwareProviderInput {
  primary: RuntimeProvider;
  fallback?: RuntimeProvider;
  fallbacks?: RuntimeProvider[];
  refreshCandidate?: (provider: RuntimeProvider) => Promise<RuntimeProvider>;
  audit?: (event: ProviderPolicyAuditEvent) => Promise<unknown>;
  onConnectionSwitch?: (provider: RuntimeProvider) => void | Promise<void>;
}

function createPolicyAwareProvider(input: PolicyAwareProviderInput): {
  provider: AIProvider;
  getLastProviderKind: () => ProviderKind;
  getLastConnectionId: () => string | null;
} {
  let lastProviderKind: ProviderKind = input.primary.kind;
  let lastConnectionId: string | null = input.primary.connectionId;
  const failureThreshold = clampNumber(Number(process.env.FORGEMIND_PROVIDER_CIRCUIT_BREAKER_FAILURE_THRESHOLD ?? 3), 1, 10);
  const openMs = clampNumber(Number(process.env.FORGEMIND_PROVIDER_CIRCUIT_BREAKER_OPEN_MS ?? 300_000), 1_000, 3_600_000);
  const candidates = [input.primary, ...(input.fallbacks ?? (input.fallback ? [input.fallback] : []))]
    .filter((candidate, index, all) => all.findIndex((item) => item.contextId === candidate.contextId) === index);

  const callWithFallback = async <T>(operation: string, action: (provider: AIProvider) => Promise<T>, signal?: AbortSignal): Promise<T> => {
    let lastError: unknown = new Error('No provider connection is available.');
    let lastRetryable = true;
    let mayFailOver = true;
    for (const [index, configuredCandidate] of candidates.entries()) {
      let candidate = configuredCandidate;
      if (index > 0 && !providersAreSemanticallyEquivalent(input.primary, candidate)) {
        await input.audit?.({ eventType: 'provider_fallback_skipped', payload: {
          operation, primaryProvider: input.primary.kind, primaryConnectionId: input.primary.connectionId,
          fallbackProvider: candidate.kind, fallbackConnectionId: candidate.connectionId,
          fallbackModel: candidate.model, reason: 'fallback_not_semantically_equivalent'
        } });
        continue;
      }
      if (index > 0 && !mayFailOver) break;
      const breaker = getProviderCircuitBreaker(candidate.contextId, failureThreshold);
      if (resolveCircuitBreakerAvailability(breaker).state === 'open') {
        await auditProviderCircuitBreaker(input, candidate, operation, 'primary_skipped', breaker);
        continue;
      }
      if (input.refreshCandidate) {
        try {
          candidate = await input.refreshCandidate(candidate);
        } catch (error) {
          if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new TaskCancellationError();
          const normalized = normalizeProviderError(candidate.kind, error);
          await recordProviderFailure(input, candidate, operation, breaker, normalized.toDetails(), openMs);
          lastError = error;
          lastRetryable = normalized.retryable;
          mayFailOver = normalized.failoverEligible;
          continue;
        }
      }
      const connectionChanged = candidate.connectionId !== lastConnectionId || candidate.kind !== lastProviderKind;
      if (connectionChanged) await input.onConnectionSwitch?.(candidate);
      lastProviderKind = candidate.kind;
      lastConnectionId = candidate.connectionId;
      if (index > 0) {
        await input.audit?.({ eventType: 'provider_fallback_used', payload: {
          operation, primaryProvider: input.primary.kind, primaryConnectionId: input.primary.connectionId,
          fallbackProvider: candidate.kind, fallbackConnectionId: candidate.connectionId,
          fallbackModel: candidate.model, fallbackIndex: index,
          policy: 'ordered_connection_pool_failover'
        } });
      }
      try {
        const result = await action(candidate.provider);
        await recordProviderSuccess(input, candidate, operation, breaker);
        return result;
      } catch (error) {
        if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new TaskCancellationError();
        let failure = error;
        let normalized = normalizeProviderError(candidate.kind, failure);
        if (normalized.toDetails().kind === 'authentication' && candidate.refreshableCredential && input.refreshCandidate) {
          try {
            candidate = await input.refreshCandidate(candidate);
            await input.audit?.({ eventType: 'provider_credential_refresh_retry', payload: {
              operation, provider: candidate.kind, connectionId: candidate.connectionId
            } });
            const result = await action(candidate.provider);
            await recordProviderSuccess(input, candidate, operation, breaker);
            return result;
          } catch (refreshError) {
            if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new TaskCancellationError();
            failure = refreshError;
            normalized = normalizeProviderError(candidate.kind, failure);
          }
        }
        await recordProviderFailure(input, candidate, operation, breaker, normalized.toDetails(), openMs);
        lastError = failure;
        lastRetryable = normalized.retryable;
        mayFailOver = normalized.failoverEligible;
      }
    }
    throw new ProviderExecutionError(operation, toErrorMessage(lastError), lastProviderKind, lastRetryable);
  };

  const provider: AIProvider = {
    kind: input.primary.kind,
    async preflight(signal) {
      return callWithFallback('preflight', (provider) => provider.preflight(signal), signal);
    },
    async routeTask(routeInput) {
      return callWithFallback('route_task', (provider) => {
        if (!provider.routeTask) throw new Error('Configured provider does not support task model routing.');
        return provider.routeTask(routeInput);
      }, routeInput.signal);
    },
    supportsLocalRepo: () => input.primary.provider.supportsLocalRepo(),
    supportsGitHubNativeFlow: () => input.primary.provider.supportsGitHubNativeFlow(),
    supportsNativeRepositoryReview: () => input.primary.provider.supportsNativeRepositoryReview?.() === true,
    supportsNativeRepositoryAudit: () => input.primary.provider.supportsNativeRepositoryAudit?.() === true,
    async plan(planInput) {
      return callWithFallback('plan', (provider) => provider.plan(planInput), planInput.signal);
    },
    async implement(implementInput) {
      return callWithFallback('implement', (provider) => provider.implement(implementInput), implementInput.signal);
    },
    async review(reviewInput) {
      return callWithFallback('review', (provider) => provider.review(reviewInput), reviewInput.signal);
    },
    async auditCapability(auditInput) {
      return callWithFallback('audit_capability', async (provider) => {
        if (!provider.auditCapability) throw new Error('Configured provider does not support capability audits.');
        return provider.auditCapability(await prepareAuditInputForProvider(provider, auditInput));
      });
    },
    async auditRelease(auditInput) {
      return callWithFallback('audit_release', async (provider) => {
        if (!provider.auditRelease) throw new Error('Configured provider does not support release audits.');
        return provider.auditRelease(await prepareAuditInputForProvider(provider, auditInput));
      });
    },
    async estimateCost(costInput) {
      return callWithFallback('estimate_cost', (provider) => provider.estimateCost(costInput));
    }
  };

  return {
    provider,
    getLastProviderKind: () => lastProviderKind,
    getLastConnectionId: () => lastConnectionId
  };
}

function createRuntimeProviderRefresher(
  repository: {
    getAIProviderConnectionSecretById?: (connectionId: string) => Promise<AIProviderConnectionSecret | undefined>;
  },
  modelProfile: AgentConfig['ai']['model_profile'],
  routingState?: ModelRoutingState
): (candidate: RuntimeProvider) => Promise<RuntimeProvider> {
  return async (candidate) => {
    if (!candidate.connectionId || !repository.getAIProviderConnectionSecretById) return candidate;
    const connection = await repository.getAIProviderConnectionSecretById(candidate.connectionId);
    // A task may outlive an account token. Re-resolving the secret here lets
    // the repository refresh ChatGPT-plan OAuth before every provider phase
    // and failover attempt, instead of reusing the credential captured when
    // the queue job was first claimed.
    if (!connection) return candidate;
    if (connection.provider !== candidate.kind) {
      throw new Error(`Provider connection "${candidate.connectionId}" changed from ${candidate.kind} to ${connection.provider} while in use.`);
    }
    return buildRuntimeProvider(candidate.kind, connection, modelProfile, routingState);
  };
}

async function prepareAuditInputForProvider<T extends CapabilityAuditInput | ReleaseAuditInput>(
  provider: AIProvider,
  input: T
): Promise<T> {
  if (provider.supportsNativeRepositoryAudit?.() === true) {
    return { ...input, repositoryAccess: 'read_only_checkout' };
  }

  const repositoryContext = input.repositoryContext?.trim()
    ? input.repositoryContext
    : await buildCompleteRepositoryContext(input.repositoryPath);
  return {
    ...input,
    repositoryAccess: 'complete_snapshot',
    repositoryContext
  };
}

function providersAreSemanticallyEquivalent(primary: RuntimeProvider, fallback: RuntimeProvider): boolean {
  return primary.kind === fallback.kind;
}

interface ProviderCircuitBreakerRuntimeState extends ProviderCircuitBreakerSnapshot {
  halfOpenInFlight?: boolean;
}

const providerCircuitBreakers = new Map<string, ProviderCircuitBreakerRuntimeState>();

export function resetProviderCircuitBreakersForTests(): void {
  providerCircuitBreakers.clear();
}

function getProviderCircuitBreaker(contextId: string, failureThreshold: number): ProviderCircuitBreakerRuntimeState {
  const existing = providerCircuitBreakers.get(contextId);
  if (existing) {
    existing.failureThreshold = failureThreshold;
    return existing;
  }
  const created: ProviderCircuitBreakerRuntimeState = {
    state: 'closed',
    failureCount: 0,
    failureThreshold
  };
  providerCircuitBreakers.set(contextId, created);
  return created;
}

function resolveCircuitBreakerAvailability(state: ProviderCircuitBreakerRuntimeState): { state: 'closed' | 'open' | 'half_open' } {
  if (state.state !== 'open' || !state.openedUntil) return { state: state.state };
  const openedUntilMs = Date.parse(state.openedUntil);
  if (Number.isFinite(openedUntilMs) && openedUntilMs > Date.now()) return { state: 'open' };
  if (state.halfOpenInFlight) return { state: 'open' };
  state.state = 'half_open';
  state.halfOpenInFlight = true;
  return { state: 'half_open' };
}

async function recordProviderSuccess(
  input: PolicyAwareProviderInput,
  runtimeProvider: RuntimeProvider,
  operation: string,
  breaker: ProviderCircuitBreakerRuntimeState
): Promise<void> {
  const wasRecovering = breaker.state !== 'closed' || breaker.failureCount > 0;
  breaker.state = 'closed';
  breaker.failureCount = 0;
  breaker.openedAt = undefined;
  breaker.openedUntil = undefined;
  breaker.lastFailureAt = undefined;
  breaker.lastFailureKind = undefined;
  breaker.lastFailureMessage = undefined;
  breaker.halfOpenInFlight = false;
  await input.audit?.({
    eventType: 'provider_request_succeeded',
    payload: {
      operation,
      provider: runtimeProvider.kind,
      connectionId: runtimeProvider.connectionId,
      model: runtimeProvider.model,
      circuitBreaker: snapshotProviderCircuitBreaker(breaker),
      recoveredCircuitBreaker: wasRecovering
    }
  });
}

async function recordProviderFailure(
  input: PolicyAwareProviderInput,
  runtimeProvider: RuntimeProvider,
  operation: string,
  breaker: ProviderCircuitBreakerRuntimeState,
  error: NormalizedProviderErrorDetails,
  openMs: number
): Promise<void> {
  const now = new Date();
  breaker.failureCount = error.failoverEligible && !error.retryable
    ? breaker.failureThreshold
    : Math.min(breaker.failureCount + 1, breaker.failureThreshold);
  breaker.lastFailureAt = now.toISOString();
  breaker.lastFailureKind = error.kind;
  breaker.lastFailureMessage = error.auditSafeMessage;
  breaker.halfOpenInFlight = false;
  if ((error.retryable || error.failoverEligible) && breaker.failureCount >= breaker.failureThreshold) {
    breaker.state = 'open';
    breaker.openedAt = now.toISOString();
    breaker.openedUntil = new Date(now.getTime() + Math.max(openMs, error.retryAfterMs ?? 0)).toISOString();
  } else if (breaker.state === 'half_open') {
    breaker.state = 'open';
    breaker.openedAt = now.toISOString();
    breaker.openedUntil = new Date(now.getTime() + openMs).toISOString();
  }

  await auditProviderCircuitBreaker(input, runtimeProvider, operation, 'failure_recorded', breaker, error);
}

async function auditProviderCircuitBreaker(
  input: PolicyAwareProviderInput,
  runtimeProvider: RuntimeProvider,
  operation: string,
  reason: 'failure_recorded' | 'primary_skipped',
  breaker: ProviderCircuitBreakerRuntimeState,
  error?: NormalizedProviderErrorDetails
): Promise<void> {
  await input.audit?.({
    eventType: 'provider_circuit_breaker_state',
    payload: {
      operation,
      reason,
      provider: runtimeProvider.kind,
      connectionId: runtimeProvider.connectionId,
      model: runtimeProvider.model,
      circuitBreaker: snapshotProviderCircuitBreaker(breaker),
      error: error
        ? {
            kind: error.kind,
            retryable: error.retryable,
            failoverEligible: error.failoverEligible,
            statusCode: error.statusCode ?? null,
            errorCode: error.errorCode ?? null,
            retryAfterMs: error.retryAfterMs ?? null,
            auditSafeMessage: error.auditSafeMessage
          }
        : null
    }
  });
}

function snapshotProviderCircuitBreaker(state: ProviderCircuitBreakerRuntimeState): ProviderCircuitBreakerSnapshot {
  return {
    state: state.state,
    failureCount: state.failureCount,
    failureThreshold: state.failureThreshold,
    openedAt: state.openedAt,
    openedUntil: state.openedUntil,
    lastFailureAt: state.lastFailureAt,
    lastFailureKind: state.lastFailureKind,
    lastFailureMessage: state.lastFailureMessage
  };
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

function parseProjectConfig(configYaml?: string): AgentConfig | undefined {
  if (!configYaml) return undefined;

  try {
    return parseAgentConfigYaml(configYaml);
  } catch {
    return undefined;
  }
}

async function readAIProviderConnectionSecret(repository: {
  getAIProviderConnectionSecret?: () => Promise<AIProviderConnectionSecret | undefined>;
}): Promise<AIProviderConnectionSecret | undefined> {
  return repository.getAIProviderConnectionSecret ? repository.getAIProviderConnectionSecret() : undefined;
}

async function listAIProviderConnectionSecrets(repository: {
  listAIProviderConnectionSecrets?: () => Promise<AIProviderConnectionSecret[]>;
}): Promise<AIProviderConnectionSecret[]> {
  return repository.listAIProviderConnectionSecrets ? repository.listAIProviderConnectionSecrets() : [];
}

async function readAIProviderConnectionSecretById(
  repository: {
    getAIProviderConnectionSecretById?: (connectionId: string) => Promise<AIProviderConnectionSecret | undefined>;
  },
  connectionId: string
): Promise<AIProviderConnectionSecret | undefined> {
  return repository.getAIProviderConnectionSecretById ? repository.getAIProviderConnectionSecretById(connectionId) : undefined;
}

async function resolveProviderSelection(input: {
  repository: {
    getAIProviderConnectionSecretById?: (connectionId: string) => Promise<AIProviderConnectionSecret | undefined>;
  };
  projectConfig: AgentConfig | undefined;
  projectProviderConnectionId?: string;
  defaultConnection?: AIProviderConnectionSecret;
  providerOverride?: ProviderKind;
  fallbackProviderOverride?: ProviderKind;
  providerConnectionIdOverride?: string;
  fallbackProviderConnectionIdOverride?: string;
  availableConnections?: AIProviderConnectionSecret[];
}): Promise<{
  primary: { kind: ProviderKind; connection?: AIProviderConnectionSecret };
  fallback?: { kind: ProviderKind; connection?: AIProviderConnectionSecret };
  fallbacks: Array<{ kind: ProviderKind; connection?: AIProviderConnectionSecret }>;
}> {
  const connections = input.availableConnections ?? [];
  const findConnection = async (connectionId: string): Promise<AIProviderConnectionSecret | undefined> =>
    connections.find((connection) => connection.id === connectionId)
      ?? readAIProviderConnectionSecretById(input.repository, connectionId);
  const primaryConnectionId = input.providerConnectionIdOverride
    ?? input.projectConfig?.ai.primary_connection_id?.trim()
    ?? input.projectProviderConnectionId;
  const primaryConnection = primaryConnectionId
    ? await findConnection(primaryConnectionId)
    : input.defaultConnection;

  if (primaryConnectionId && !primaryConnection) {
    throw new Error(`Primary provider connection "${primaryConnectionId}" does not exist.`);
  }

  const primaryKind = input.providerOverride
    ?? primaryConnection?.provider
    ?? input.projectConfig?.ai.primary_provider
    ?? 'codex';
  const normalizedPrimaryConnection = primaryConnection?.provider === primaryKind ? primaryConnection : undefined;

  const fallbackConnectionId = input.fallbackProviderConnectionIdOverride
    ?? input.projectConfig?.ai.fallback_connection_id?.trim();
  const fallbackConnection = fallbackConnectionId
    ? await findConnection(fallbackConnectionId)
    : undefined;

  if (fallbackConnectionId && !fallbackConnection) {
    throw new Error(`Fallback provider connection "${fallbackConnectionId}" does not exist.`);
  }

  const fallbackKind = input.fallbackProviderOverride
    ?? fallbackConnection?.provider
    ?? input.projectConfig?.ai.fallback_provider;

  const orderedConnectionIds = [
    ...(input.projectConfig?.ai.connection_pool_ids ?? []),
    ...(fallbackConnectionId ? [fallbackConnectionId] : [])
  ];
  const automaticConnections = connections
    .filter((connection) => connection.automaticFailover)
    .sort((left, right) => left.failoverPriority - right.failoverPriority || left.connectedAt.localeCompare(right.connectedAt));
  const candidateConnections: AIProviderConnectionSecret[] = [];
  for (const connectionId of orderedConnectionIds) {
    const connection = await findConnection(connectionId);
    if (!connection) throw new Error(`Provider pool connection "${connectionId}" does not exist.`);
    candidateConnections.push(connection);
  }
  candidateConnections.push(...automaticConnections);

  const fallbacks: Array<{ kind: ProviderKind; connection?: AIProviderConnectionSecret }> = [];
  if (fallbackKind && !fallbackConnection) fallbacks.push({ kind: fallbackKind });
  for (const connection of candidateConnections) {
    const duplicate = connection.id === normalizedPrimaryConnection?.id
      || fallbacks.some((candidate) => candidate.connection?.id === connection.id);
    if (!duplicate) fallbacks.push({ kind: connection.provider, connection });
  }

  return {
    primary: { kind: primaryKind, connection: normalizedPrimaryConnection },
    fallback: fallbacks[0],
    fallbacks
  };
}

async function resolveReviewerSelection(input: {
  repository: {
    getAIProviderConnectionSecretById?: (connectionId: string) => Promise<AIProviderConnectionSecret | undefined>;
  };
  projectConfig: AgentConfig | undefined;
  primary: { kind: ProviderKind; connection?: AIProviderConnectionSecret };
  fallback?: { kind: ProviderKind; connection?: AIProviderConnectionSecret };
  defaultConnection?: AIProviderConnectionSecret;
}): Promise<{ kind: ProviderKind; connection?: AIProviderConnectionSecret }> {
  const kind = input.projectConfig?.ai.reviewer_provider ?? input.primary.kind;
  const connectionId = input.projectConfig?.ai.reviewer_connection_id?.trim();
  if (connectionId) {
    const connection = await readAIProviderConnectionSecretById(input.repository, connectionId);
    if (!connection) throw new Error(`Reviewer provider connection "${connectionId}" does not exist.`);
    if (connection.provider !== kind) {
      throw new Error(`Reviewer provider connection "${connectionId}" is configured for ${connection.provider}, not ${kind}.`);
    }
    return { kind, connection };
  }
  if (input.primary.kind === kind) return { kind, connection: input.primary.connection };
  if (input.fallback?.kind === kind) return { kind, connection: input.fallback.connection };
  if (input.defaultConnection?.provider === kind) return { kind, connection: input.defaultConnection };
  return { kind };
}

function resolveProviderModel(provider: ProviderKind, connection: AIProviderConnectionSecret | undefined): string {
  if (connection?.provider === provider) {
    return connection.model;
  }

  if (provider === 'github_copilot' && process.env.COPILOT_MODEL) {
    return process.env.COPILOT_MODEL;
  }

  if (provider === 'openai' && process.env.OPENAI_MODEL) {
    return process.env.OPENAI_MODEL;
  }

  if (provider === 'codex' && process.env.CODEX_MODEL) {
    return process.env.CODEX_MODEL;
  }

  if (provider === 'github_copilot') {
    return 'gpt-5.4';
  }

  return provider;
}

class ProviderExecutionError extends Error {
  constructor(
    readonly operation: string,
    message: string,
    readonly providerKind: ProviderKind,
    readonly retryable: boolean
  ) {
    super(`Provider ${providerKind} ${operation} failed: ${message}`);
    this.name = 'ProviderExecutionError';
  }
}

export class WindowsAuthoringExecutionError extends Error {
  constructor(message: string, readonly retryable: boolean, readonly failureKind: string) {
    super(message);
    this.name = 'WindowsAuthoringExecutionError';
  }
}

export function resolveTaskFailureRetryability(error: unknown): boolean {
  if (error instanceof ProviderExecutionError || error instanceof WindowsAuthoringExecutionError) return error.retryable;
  const message = toErrorMessage(error).toLowerCase();
  if (/windows authoring job cancelled|windows result reconciliation failed|configured codex_model .* is not available|model .* does not exist|do not have access to it|collab spawn failed|no thread with id|input_too_large|input exceeds the maximum/.test(message)) return false;
  return true;
}
