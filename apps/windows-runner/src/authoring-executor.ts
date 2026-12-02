import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { access, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { basename, dirname, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AuthoringTreeEntry, WindowsAuthoringPacket, WindowsAuthoringProcessResult, WindowsAuthoringResult, WindowsProviderUsage } from '@forgemind/core';
import { isWindowsAuthoringResult, redactSecrets } from '@forgemind/core';
import { resolveCodexBinary, type AIProvider, type ProviderSessionContext } from '@forgemind/providers';
import { buildSandboxedProcessInvocation, buildUnrealAuthoringArgs, buildUnrealBuildToolArgs, containsUnrealBuildInvocation, containsUnrealEditorInvocation } from './native-sandbox.js';
import { runBoundedProcess } from './process-runner.js';
import { truncateUtf8Tail } from './utf8.js';
import { recoveredUnrealEditorTarget, resolveUnrealBuildRuntime } from './unreal-build-runtime.js';

const AUTHORING_PATCH_TIMEOUT_MS = 10 * 60_000;

export interface NativeAuthoringTools {
  root: string;
  managedRoots: { inputs: string; sourceAssets: string; cache: string; outputs: string; projectData?: string; diagnostics: string };
  read(path: string): Promise<Buffer>;
  write(path: string, content: Buffer | string): Promise<void>;
  remove(path: string): Promise<void>;
  record(result: Omit<WindowsAuthoringProcessResult, 'leaseId' | 'sessionId'>): Promise<void>;
  nativeToolChannel: { command: string; args: string[] };
  drainNativeProcesses(): Promise<void>;
  progress?(message: string): Promise<void>;
  run(input: { command: string; shell: 'powershell' | 'cmd' | 'system'; checkId?: string }): Promise<WindowsAuthoringProcessResult>;
}

export interface NativeImplementationProvider {
  implement(input: { prompt: string; acceptanceCriteria: string[]; previousValidationError?: string; previousReviewBlockers?: string[];
    operations: WindowsAuthoringPacket['operations']; tools: NativeAuthoringTools; signal?: AbortSignal;
    verifyCompletion?: () => Promise<void> }): Promise<{ summary: string; completedOperationIds: string[]; checkpointIds: string[]; providerUsage?: WindowsProviderUsage[] }>;
}

/** Bridges the runner lease to the ordinary implementation provider lifecycle.
 * Validation commands returned by the AI are executed through the native tool
 * channel without command-name or argument allowlists. */
export class LifecycleNativeImplementationProvider implements NativeImplementationProvider {
  constructor(private readonly provider: AIProvider) {}
  async implement(input: Parameters<NativeImplementationProvider['implement']>[0]) {
    const passed = new Map<string, WindowsAuthoringProcessResult>();
    const failedFingerprints = new Set<string>();
    const providerSession: ProviderSessionContext = {};
    let failure: WindowsAuthoringProcessResult | undefined;
    let result;
    const providerUsage: WindowsProviderUsage[] = [];
    for (let attempt = 1; ; attempt += 1) {
      if (input.signal?.aborted) throw new Error('Native implementation was cancelled.');
      const providerStarted = new Date();
      let providerStdout = '';
      let providerStderr = '';
      let processEvidenceError: Error | undefined;
      const processStarts = new Map<string, string>();
      let providerProcessIndex = 0;
      try {
        result = await this.provider.implement({
          taskId: 'native-windows-authoring', prompt: input.prompt,
          plan: { summary: input.prompt, steps: input.operations.map((operation) => operation.rationale), acceptanceCriteria: input.acceptanceCriteria },
          repositoryPath: input.tools.root, signal: input.signal, attemptNumber: attempt, session: providerSession,
          previousValidationError: failure ? formatNativeValidationFailure(failure) : input.previousValidationError,
          previousReviewBlockers: input.previousReviewBlockers,
          nativeToolChannel: input.tools.nativeToolChannel,
          onActivity: async (activity) => {
            if (activity.usage) providerUsage.push({ ...activity.usage, attempt });
            if (activity.kind === 'stdout') providerStdout += `${activity.message}\n`; else if (activity.kind === 'stderr') providerStderr += `${activity.message}\n`;
            await input.tools.progress?.(activity.message);
            await input.tools.drainNativeProcesses();
            if (!activity.process) return;
            const identity = activity.process.id ?? activity.process.command;
            if (activity.process.event === 'started') { processStarts.set(identity, new Date().toISOString()); return; }
            if (activity.process.stdout === undefined || activity.process.stderr === undefined) {
              processEvidenceError = new Error(`Provider command ${activity.process.id ?? activity.process.command} did not return separate stdout and stderr streams.`);
              return;
            }
            const shell = inferWindowsShell(activity.process.command);
            await input.tools.record({ checkId: activity.process.id ?? `implementation-tool-${++providerProcessIndex}`,
              command: activity.process.command, shell, exitCode: activity.process.exitCode,
              stdout: activity.process.stdout, stderr: activity.process.stderr,
              startedAt: processStarts.get(identity) ?? providerStarted.toISOString(), completedAt: new Date().toISOString() });
          }
        });
        await input.tools.drainNativeProcesses();
        if (processEvidenceError) throw processEvidenceError;
        await input.tools.record({ checkId: `implementation-provider-${attempt}`, command: 'provider.implement', shell: 'system', exitCode: 0,
          stdout: providerStdout || result.summary, stderr: providerStderr, startedAt: providerStarted.toISOString(), completedAt: new Date().toISOString() });
      } catch (error) {
        await input.tools.drainNativeProcesses();
        await input.tools.record({ checkId: `implementation-provider-${attempt}`, command: 'provider.implement', shell: 'system', exitCode: 1,
          stdout: providerStdout, stderr: [providerStderr, error instanceof Error ? error.message : String(error)].filter(Boolean).join('\n'), startedAt: providerStarted.toISOString(), completedAt: new Date().toISOString() });
        if (error && typeof error === 'object') Object.assign(error, { providerUsage });
        throw error;
      }
      failure = undefined;
      for (const [index, check] of (result.validationChecks ?? []).entries()) {
        const identity = `${check.shell ?? 'system'}\0${check.command}`;
        if (passed.has(identity)) continue;
        const shell = check.shell === 'cmd' ? 'cmd' : check.shell === 'system' ? 'system' : 'powershell';
        if (containsUnrealEditorInvocation(check.command)) {
          const recordedAt = new Date().toISOString();
          await input.tools.record({
            checkId: `provider-check-${index + 1}`,
            command: `deferred Unreal validation: ${check.command}`,
            shell,
            exitCode: 0,
            stdout: 'Deferred to the mandatory structured final Unreal verification.',
            stderr: '',
            startedAt: recordedAt,
            completedAt: recordedAt
          });
          continue;
        }
        if (containsUnrealBuildInvocation(check.command)) {
          throw new Error('Unreal build validation must use run_unreal_authoring with tool=unreal-build so the runner-probed toolchain and writable build environment are applied.');
        }
        const process = await input.tools.run({ command: check.command, shell, checkId: `provider-check-${index + 1}` });
        if (process.exitCode === 0) passed.set(identity, process); else { failure = process; break; }
      }
      if (!failure && input.verifyCompletion) {
        const verifiedAt = new Date().toISOString();
        try {
          await input.verifyCompletion();
        } catch (error) {
          failure = {
            leaseId: 'local-verification', sessionId: 'local-verification', checkId: 'mandatory-final-verification',
            command: 'runner.verify-authored-result', shell: 'system', exitCode: 1, stdout: '',
            stderr: error instanceof Error ? error.message : String(error), startedAt: verifiedAt, completedAt: new Date().toISOString()
          };
          await input.tools.record(failure);
        }
      }
      if (!failure) break;
      const fingerprint = createHash('sha256').update(JSON.stringify({ command: failure.command, shell: failure.shell,
        exitCode: failure.exitCode, stdout: failure.stdout, stderr: failure.stderr })).digest('hex');
      if (failedFingerprints.has(fingerprint)) {
        throw new Error(`The same Windows validation failed again without progress: ${formatNativeValidationFailure(failure)}`);
      }
      failedFingerprints.add(fingerprint);
    }
    if (!result) throw new Error('Implementation provider returned no result.');
    return { summary: result.summary, completedOperationIds: input.operations.map(({ id }) => id), checkpointIds: [], providerUsage };
  }
}

function formatNativeValidationFailure(failure: WindowsAuthoringProcessResult): string {
  const detail = `${failure.checkId}: ${failure.command}\n${failure.stderr || failure.stdout}`;
  return /waiting_for_capability/i.test(detail)
    ? `${detail}\nThe runner leased this job only after its required capabilities passed local probes. Do not preserve waiting_for_capability after a concrete tool failure; repair the failure using the structured native tools and rerun the check.`
    : detail;
}

function inferWindowsShell(command: string): 'powershell' | 'cmd' | 'system' {
  return /^\s*(?:cmd(?:\.exe)?)(?:\s|$)/i.test(command) ? 'cmd'
    : /^\s*(?:powershell|pwsh)(?:\.exe)?(?:\s|$)/i.test(command) ? 'powershell'
    : 'system';
}

export async function executeWindowsAuthoring(packet: WindowsAuthoringPacket, context: {
  deviceId: string; sessionId: string; workspaceRoot: string; artifactRoot: string;
  managedRoots?: NativeAuthoringTools['managedRoots']; signal?: AbortSignal; provider: NativeImplementationProvider;
  observedCapabilities?: import('@forgemind/core').WorkerCapability[];
  onProgress?: (progress: import('@forgemind/core').WindowsAuthoringProgress) => Promise<void>;
  onStatus?: (message: string) => void;
  downloadPriorPatch?: () => Promise<Buffer>;
}): Promise<{ result: WindowsAuthoringResult; workspacePath: string }> {
  if (process.platform !== 'win32') throw new Error('Windows authoring can run only on Windows.');
  const evidenceDirectory = managedChild(context.artifactRoot, packet.taskId);
  await mkdir(evidenceDirectory, { recursive: true });
  const suppliedRoots = context.managedRoots ?? { inputs: resolve(context.artifactRoot, 'inputs'), sourceAssets: resolve(context.artifactRoot, 'source-assets'),
    cache: resolve(context.artifactRoot, 'cache'), outputs: resolve(context.artifactRoot, 'outputs'),
    projectData: resolve(context.artifactRoot, 'project-data'), diagnostics: context.artifactRoot };
  await Promise.all(Object.values(suppliedRoots).map((path) => mkdir(path, { recursive: true })));
  const inputDirectory = managedChild(suppliedRoots.inputs, packet.projectId);
  const sourceAssetDirectory = managedChild(suppliedRoots.sourceAssets, packet.taskId);
  const cacheDirectory = managedChild(suppliedRoots.cache, packet.taskId);
  const outputDirectory = managedChild(suppliedRoots.outputs, packet.taskId);
  const projectDataDirectory = managedChild(suppliedRoots.projectData ?? suppliedRoots.outputs, packet.projectId);
  const cacheIdentityPath = resolve(cacheDirectory, 'forgemind-cache-identity.json');
  try {
    const identity = JSON.parse(await readFile(cacheIdentityPath, 'utf8')) as { taskId?: string; baseCommitSha?: string };
    if (identity.taskId !== packet.taskId || identity.baseCommitSha?.toLowerCase() !== packet.baseCommitSha.toLowerCase()) await rm(cacheDirectory, { recursive: true, force: true });
  } catch { await rm(cacheDirectory, { recursive: true, force: true }); }
  await Promise.all([inputDirectory, sourceAssetDirectory, cacheDirectory, outputDirectory, projectDataDirectory]
    .map((path) => mkdir(path, { recursive: true })));
  await writeFile(cacheIdentityPath, JSON.stringify({ version: 2, taskId: packet.taskId, baseCommitSha: packet.baseCommitSha }), 'utf8');
  const selectedUnrealCapability = context.observedCapabilities?.find((capability) => capability.key === 'unreal');
  const selectedUnrealExecutableValue = selectedUnrealCapability?.metadata?.executable;
  const selectedUnrealExecutable = typeof selectedUnrealExecutableValue === 'string' ? selectedUnrealExecutableValue : undefined;
  const selectedUnrealCommandletValue = selectedUnrealCapability?.metadata?.commandletExecutable;
  const selectedUnrealCommandletExecutable = typeof selectedUnrealCommandletValue === 'string'
    ? selectedUnrealCommandletValue
    : selectedUnrealExecutable;
  const selectedUnrealIdentity = selectedUnrealCapability ? createHash('sha256').update(JSON.stringify(selectedUnrealCapability)).digest('hex') : undefined;
  const checkpointPath = resolve(evidenceDirectory, 'authoring-checkpoint.json');
  const checkout = await prepareCheckout(packet, context.workspaceRoot, checkpointPath, outputDirectory, selectedUnrealIdentity, context.signal);
  const workspacePath = checkout.path;
  let downloadedCheckpoint: { tree: string; unrealPackages: number } | undefined;
  if (!checkout.resumed && packet.step.priorPatchRef) {
    if (!context.downloadPriorPatch) throw new Error('Runner cannot download the checkpoint patch.');
    context.onStatus?.(`Restoring saved server checkpoint patch ${packet.step.priorPatchRef.sha256.slice(0, 12)} (${packet.step.priorPatchRef.sizeBytes} bytes).`);
    await materializePriorPatch(workspacePath, await context.downloadPriorPatch(), context.signal);
    const tree = await gitTree(workspacePath, context.signal);
    const unrealPackages = (await indexedChangedPaths(workspacePath, context.signal)).filter((path) => /\.(?:uasset|umap)$/i.test(path)).length;
    downloadedCheckpoint = { tree, unrealPackages };
  } else if (!checkout.resumed && packet.step.priorPatch?.trim()) {
    await materializePriorPatch(workspacePath, packet.step.priorPatch, context.signal);
  }
  const processes = restoreCheckpointAuthoringProvenance(checkout.checkpoint, packet.leaseId, context.sessionId);
  const reusableResult = await readReusableCompletedResult(evidenceDirectory, packet, context, workspacePath, projectDataDirectory);
  if (reusableResult) return { workspacePath, result: reusableResult };
  const resumedUnrealPackages = checkout.checkpoint?.tree.filter((entry) => /\.(?:uasset|umap)$/i.test(entry.path)) ?? [];
  const restoredMessage = checkout.resumed && checkout.checkpoint
    ? `Recovered workspace checkpoint ${checkout.checkpoint.resultTreeSha.slice(0, 12)} with ${resumedUnrealPackages.length} Unreal package(s).`
    : downloadedCheckpoint
      ? `Recovered server checkpoint ${downloadedCheckpoint.tree.slice(0, 12)} with ${downloadedCheckpoint.unrealPackages} Unreal package(s).`
      : undefined;
  context.onStatus?.(restoredMessage ?? 'No compatible authored workspace checkpoint was recovered; starting from the canonical checkout.');
  let latestCheckpoint: AuthoringDiskCheckpoint | undefined = checkout.checkpoint;
  let liveActivity = restoredMessage ?? '';
  let progressDelivery = Promise.resolve();
  const emitProgress = async (phase: import('@forgemind/core').WindowsAuthoringProgress['phase']) => {
    if (!context.onProgress || !latestCheckpoint) return;
    const processLog = processes.map((process) => `${process.command}\n${process.stdout}\n${process.stderr}`).join('\n');
    const text = truncateUtf8Tail(redactSecrets(`${liveActivity}\n${processLog}`), packet.resourcePolicy.maxLogBytes);
    const progress = { schemaVersion: 1 as const, jobId: packet.jobId, leaseId: packet.leaseId, sessionId: context.sessionId, phase,
      checkpoint: { resultTreeSha: latestCheckpoint.resultTreeSha, updatedAt: latestCheckpoint.updatedAt,
        resumedFromCheckpoint: checkout.resumed || downloadedCheckpoint !== undefined },
      log: { text, sizeBytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') } };
    progressDelivery = progressDelivery.then(() => context.onProgress!(progress)).catch(() => undefined);
    await progressDelivery;
  };
  let checkpointDelivery = Promise.resolve();
  const publishCheckpoint = async (status: string) => {
    const delivery = checkpointDelivery.then(async () => {
      const checkpoint = await persistCheckpoint(checkpointPath, packet, workspacePath, status, processes, selectedUnrealIdentity, context.signal, outputDirectory);
      latestCheckpoint = checkpoint;
      await emitProgress(processes.at(-1)?.authoring?.phase ?? 'checkout');
    });
    checkpointDelivery = delivery.catch(() => undefined);
    await delivery;
  };
  const tools = createTools(workspacePath, resolve(evidenceDirectory, `native-processes-${packet.jobId}.jsonl`), packet.resourcePolicy.timeoutSeconds * 1_000,
    context.signal, processes, packet.leaseId, context.sessionId, {
      inputs: inputDirectory, sourceAssets: sourceAssetDirectory, cache: cacheDirectory, outputs: outputDirectory,
      projectData: projectDataDirectory,
      diagnostics: evidenceDirectory }, async () => publishCheckpoint('in-progress'),
    selectedUnrealExecutable, selectedUnrealCommandletExecutable, context.observedCapabilities ?? [], packet.executionIntent, packet.taskId,
    async (message) => { liveActivity = truncateUtf8Tail(`${liveActivity}\n${message}`, packet.resourcePolicy.maxLogBytes); await emitProgress('author'); });
  await publishCheckpoint('started');
  const startedAt = new Date();
  let status: WindowsAuthoringResult['status'] = 'succeeded';
  let authoringFailureState: import('@forgemind/core').RealEngineEvidenceState | undefined;
  let summary = 'Native implementation completed.';
  let completedOperationIds: string[] = [];
  let checkpointIds: string[] = [];
  let providerUsage: WindowsProviderUsage[] = [];
  let productionReviewRequired = false;
  let completionVerified = false;
  let verifiedPersistentOutputs: PersistentOutputReference[] | undefined;
  let recoveredVerificationFailure: string | undefined;
  const verifyCompletion = async () => {
    await rm(resolve(workspacePath, '.forgemind-tmp'), { recursive: true, force: true });
    await cleanupIgnoredUnrealRuntimeState(workspacePath, processes);
    const currentChangedPaths = await stageChangedPaths(workspacePath, context.signal);
    await rejectProhibitedResultPaths(packet, workspacePath, context.signal);
    const persistentOutputs = await requirePersistentOutputs(packet, projectDataDirectory, outputDirectory);
    verifiedPersistentOutputs = persistentOutputs;
    const unrealReviewRequired = await enforceRequiredUnrealAssets(packet, workspacePath, evidenceDirectory, outputDirectory, currentChangedPaths, processes,
      context.sessionId, packet.resourcePolicy.timeoutSeconds * 1_000, selectedUnrealCommandletExecutable, context.signal, resumedUnrealPackages);
    productionReviewRequired = persistentOutputs.length > 0 || unrealReviewRequired;
    completionVerified = true;
    await publishCheckpoint('verified');
  };
  try {
    if (shouldAttemptRecoveredUnrealFinalization(packet.step.previousValidationError, packet.step.previousReviewBlockers,
      checkout.resumed, resumedUnrealPackages)) {
      try {
        await verifyCompletion();
        summary = 'Recovered Unreal packages were re-authored and verified without repeating AI implementation.';
        completedOperationIds = packet.operations.map(({ id }) => id);
      } catch (error) {
        recoveredVerificationFailure = redactSecrets(error instanceof Error ? error.message : String(error));
        completionVerified = false;
        liveActivity = truncateUtf8Tail(`${liveActivity}\nRecovered workspace verification could not finish the task: ${recoveredVerificationFailure}`,
          packet.resourcePolicy.maxLogBytes);
        await emitProgress('verify');
      }
    }
    if (!completionVerified) {
      const output = await context.provider.implement({ prompt: nativeImplementationPrompt(packet), acceptanceCriteria: packet.step.acceptanceCriteria,
        previousValidationError: [packet.step.previousValidationError, recoveredVerificationFailure].filter(Boolean).join('\n') || undefined,
        previousReviewBlockers: packet.step.previousReviewBlockers,
        operations: packet.operations, tools, signal: context.signal,
        verifyCompletion: packet.contentPolicy.requiresUnrealAssets || (packet.executionIntent?.persistentOutputPaths.length ?? 0) > 0
          ? verifyCompletion
          : undefined });
      summary = output.summary; completedOperationIds = output.completedOperationIds; checkpointIds = output.checkpointIds;
      providerUsage = output.providerUsage ?? [];
    }
  } catch (error) {
    providerUsage = error && typeof error === 'object' && 'providerUsage' in error && Array.isArray(error.providerUsage)
      ? error.providerUsage as WindowsProviderUsage[] : [];
    status = context.signal?.aborted ? 'cancelled' : 'failed';
    summary = redactSecrets(error instanceof Error ? error.message : String(error));
    authoringFailureState = classifyAuthoringFailure(summary, context.signal?.aborted === true, processes);
  }
  await rm(resolve(workspacePath, '.forgemind-tmp'), { recursive: true, force: true });
  await cleanupIgnoredUnrealRuntimeState(workspacePath, processes);
  const changedPaths = await stageChangedPaths(workspacePath, context.signal);
  await rejectProhibitedResultPaths(packet, workspacePath, context.signal);
  if (status === 'succeeded' && !completionVerified) {
    try {
      const persistentOutputs = await requirePersistentOutputs(packet, projectDataDirectory, outputDirectory);
      verifiedPersistentOutputs = persistentOutputs;
      const unrealReviewRequired = await enforceRequiredUnrealAssets(packet, workspacePath, evidenceDirectory, outputDirectory, changedPaths, processes,
        context.sessionId, packet.resourcePolicy.timeoutSeconds * 1_000, selectedUnrealCommandletExecutable, context.signal, resumedUnrealPackages);
      productionReviewRequired = persistentOutputs.length > 0 || unrealReviewRequired;
    } catch (error) {
      status = context.signal?.aborted ? 'cancelled' : 'failed';
      summary = `Final native verification failed: ${redactSecrets(error instanceof Error ? error.message : String(error))}`;
      authoringFailureState = classifyAuthoringFailure(summary, context.signal?.aborted === true, processes);
    }
    await publishCheckpoint(status === 'succeeded' ? 'verified' : 'verification-failed');
  }
  if (status === 'succeeded') {
    await cleanupIgnoredUnrealRuntimeState(workspacePath, processes);
    await copyReviewableChangedImages(workspacePath, outputDirectory, changedPaths);
  }
  const tree = await collectIndexedTree(workspacePath, changedPaths, context.signal);
  const treeSha = await gitTree(workspacePath, context.signal);
  const patchResult = await spawnComplete('git.exe', ['diff', '--binary', '--no-ext-diff', '--cached', 'HEAD'], workspacePath,
    authoringPatchTimeoutMs(packet.resourcePolicy.timeoutSeconds), context.signal,
    authoringPatchOutputLimit(packet.resourcePolicy.maxArtifactBytes));
  if (patchResult.stdoutTruncated) throw new Error('Could not package result tree: the binary Git patch exceeds the bounded authoring result size.');
  if (patchResult.exitCode !== 0 || patchResult.terminationReason) {
    throw new Error(`Could not package result tree: ${boundedProcessFailure(patchResult)}`);
  }
  const patchBytes = Buffer.from(patchResult.stdout, 'utf8');
  const lfsObjects = await collectLfsObjects(workspacePath, changedPaths, context.signal);
  const outputs = await collectManagedOutputs(outputDirectory, packet.resourcePolicy.maxArtifactBytes);
  const persistentOutputs = verifiedPersistentOutputs ?? await collectExistingPersistentOutputs(packet, projectDataDirectory);
  const resultBundle = { version: 1 as const, format: 'git-binary-patch' as const,
    sha256: createHash('sha256').update(patchBytes).digest('hex'), sizeBytes: patchBytes.length, lfsObjects, outputs, persistentOutputs };
  const completedAt = new Date();
  const artifacts = [
    ...outputs.map((output) => ({ name: `managed-output:${output.path}`, relativePath: output.path, sizeBytes: output.sizeBytes, sha256: output.sha256 })),
    ...persistentOutputs.map((output) => ({ name: `persistent-output:${output.path}`, relativePath: output.path, sizeBytes: output.sizeBytes, sha256: output.sha256 }))
  ];
  const evidenceArtifacts = [...artifacts, ...tree.filter((entry) => changedPaths.includes(entry.path)).map((entry) => ({
    name: `result-tree:${entry.path}`, relativePath: entry.path, sizeBytes: entry.sizeBytes, sha256: entry.sha256
  }))];
  const unrealProjectDirectories = await discoverUnrealProjectDirectories(workspacePath, processes);
  const missingArtifactExpectations = missingRequiredAuthoringArtifacts(packet.artifactExpectations, artifacts, tree, unrealProjectDirectories);
  const incomplete = missingArtifactExpectations.length > 0;
  if (status === 'succeeded' && incomplete) {
    status = 'failed';
    summary = `Required authoring artifacts are missing: ${missingArtifactExpectations.map((expectation) => expectation.relativePath).join(', ')}`;
    authoringFailureState = 'failed';
    await publishCheckpoint('verification-failed');
  }
  const failure = status === 'succeeded' ? undefined : classifyWindowsAuthoringFailure(summary, status === 'cancelled', processes);
  const classified = packet.realEngineEvidence ? {
    ...packet.realEngineEvidence, projectId: packet.projectId, taskId: packet.taskId, runId: packet.runId,
    inputHash: packet.inputHash, resultTreeSha: treeSha, toolVersions: collectAuthoringToolVersions(processes), startedAt: startedAt.toISOString(), completedAt: completedAt.toISOString(),
    durationMs: completedAt.getTime() - startedAt.getTime(), state: (incomplete ? 'incomplete-output'
      : authoringFailureState ?? (status === 'cancelled' ? 'cancelled' : status === 'succeeded' ? 'succeeded' : 'failed')) as import('@forgemind/core').RealEngineEvidenceState,
    artifacts: evidenceArtifacts
  } : undefined;
  const result: WindowsAuthoringResult = {
    kind: 'authoring-result', protocolVersion: packet.protocolVersion, projectId: packet.projectId, taskId: packet.taskId,
    runId: packet.runId, jobId: packet.jobId, leaseId: packet.leaseId, deviceId: context.deviceId, sessionId: context.sessionId,
    nonce: packet.nonce, inputHash: packet.inputHash, baseCommitSha: packet.baseCommitSha, resultTreeSha: treeSha, resultBundle,
    tree, patch: patchResult.stdout, completedOperationIds, checkpointIds,
    artifacts, ...(providerUsage.length ? { providerUsage } : {}), ...(classified ? { realEngineEvidence: classified } : {}),
    processes: compactProcessResults(processes), status, ...(failure ? { failure } : {}), contentAssessment: { technicalVerification: status !== 'succeeded' ? 'failed'
      : packet.contentPolicy.requiresUnrealAssets || (packet.executionIntent?.persistentOutputPaths.length ?? 0) > 0 ? 'passed' : 'not-required',
      productionReviewRequired, rationale: status !== 'succeeded'
        ? `Technical verification did not complete because Windows authoring ${status}.`
        : productionReviewRequired
          ? 'Technical loadability and provenance are verified; usable production quality requires downstream visual or domain review.'
          : 'No separate production-quality review was requested by the acceptance criteria.' },
    startedAt: startedAt.toISOString(), completedAt: completedAt.toISOString(), summary
  };
  await writeFile(resolve(evidenceDirectory, 'result-checkpoint.json'), JSON.stringify({ version: 2,
    semanticHash: authoringSemanticHash(packet), result }), 'utf8');
  return { workspacePath, result };
}

async function materializePriorPatch(workspacePath: string, patch: string | Buffer, signal?: AbortSignal): Promise<void> {
  const ordinary = await spawnWithInput('git.exe', ['apply', '--binary', '--whitespace=nowarn', '-'], workspacePath, patch, signal);
  if (ordinary.exitCode === 0) return;

  // A patch produced on a case-sensitive host can rename only the casing of a
  // path (for example tests/... -> Tests/...). Applying it directly to an
  // NTFS checkout fails because both names address the same working-tree file.
  // Apply the authoritative patch to Git's index first, remove paths deleted
  // by that index transition, and then materialize the resulting index. This
  // also keeps binary patches intact and avoids re-running the prior AI work.
  const reset = await spawnComplete('git.exe', ['reset', '--hard', 'HEAD'], workspacePath, 30_000, signal);
  if (reset.exitCode !== 0) throw new Error(`Could not reset the fresh correction checkout after patch conflict: ${reset.stderr}`);
  await materializePriorPatchFromIndex(workspacePath, patch, signal);
}

export async function materializePriorPatchFromIndex(
  workspacePath: string,
  patch: string | Buffer,
  signal?: AbortSignal,
  gitExecutable = 'git.exe'
): Promise<void> {
  const indexed = await spawnWithInput(gitExecutable, ['apply', '--binary', '--cached', '--whitespace=nowarn', '-'], workspacePath, patch, signal);
  if (indexed.exitCode !== 0) {
    throw new Error(`Could not apply the previous Windows attempt to the Git index: ${indexed.stderr}`);
  }
  const deleted = await spawnComplete(gitExecutable, ['diff', '--cached', '--name-only', '--diff-filter=D', '-z', 'HEAD'], workspacePath, 30_000, signal);
  if (deleted.exitCode !== 0) throw new Error(`Could not enumerate prior-patch deletions: ${deleted.stderr}`);
  for (const path of deleted.stdout.split('\0').filter(Boolean)) {
    const target = resolve(workspacePath, path);
    const relativeTarget = relative(workspacePath, target);
    if (!relativeTarget || relativeTarget === '..' || relativeTarget.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) {
      throw new Error(`Prior patch deletion escapes the correction checkout: ${path}`);
    }
    await rm(target, { recursive: true, force: true });
  }
  const materialized = await spawnComplete(gitExecutable, ['checkout-index', '--all', '--force'], workspacePath, 30_000, signal);
  if (materialized.exitCode !== 0) throw new Error(`Could not materialize the indexed previous Windows attempt: ${materialized.stderr}`);
  const checked = await spawnComplete(gitExecutable, ['diff', '--cached', '--check', 'HEAD'], workspacePath, 30_000, signal);
  if (checked.exitCode !== 0) throw new Error(`The materialized previous Windows attempt is invalid: ${checked.stdout || checked.stderr}`);
}

export function canFinalizeRecoveredUnrealResult(previousValidationError: string | undefined, resumed: boolean,
  recoveredPackages: AuthoringTreeEntry[]): boolean {
  return resumed && recoveredPackages.length > 0
    && /Required Unreal content was not created or imported through a successful editor authoring API call|Required authoring artifacts are missing:\s*Content\s*$|Could not package result tree(?::|$)|Could not inspect result tree(?::|$)|Authoring result delivery (?:failed|will retry)|ForgeMind API request failed \(400\): Invalid execution result/i
      .test(previousValidationError ?? '');
}

export function shouldAttemptRecoveredUnrealFinalization(previousValidationError: string | undefined,
  previousReviewBlockers: string[] | undefined, resumed: boolean, recoveredPackages: AuthoringTreeEntry[]): boolean {
  if (previousReviewBlockers?.some((blocker) => blocker.trim().length > 0)) return false;
  return canFinalizeRecoveredUnrealResult(previousValidationError, resumed, recoveredPackages)
    || (resumed && recoveredPackages.length > 0 && !previousValidationError?.trim());
}

export function missingRequiredAuthoringArtifacts(
  expectations: WindowsAuthoringPacket['artifactExpectations'],
  artifacts: WindowsAuthoringResult['artifacts'],
  tree: AuthoringTreeEntry[],
  unrealProjectDirectories: string[]
): WindowsAuthoringPacket['artifactExpectations'] {
  const normalize = (value: string) => value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '');
  const treePaths = tree.map(({ path }) => normalize(path));
  const projectRelative = /^(?:Content|Config|Source|Plugins)(?:\/|$)|^[^/]+\.uproject$/i;
  return expectations.filter((expectation) => {
    if (!expectation.required) return false;
    const expected = normalize(expectation.relativePath);
    if (artifacts.some((artifact) => normalize(artifact.relativePath) === expected || artifact.name === expectation.name)) return false;
    const candidates = new Set([expected]);
    if (projectRelative.test(expected)) {
      for (const directory of unrealProjectDirectories) candidates.add(directory === '.' ? expected : `${normalize(directory)}/${expected}`);
    }
    return ![...candidates].some((candidate) => treePaths.some((path) => path === candidate || path.startsWith(`${candidate}/`)));
  });
}

export function nativeImplementationPrompt(packet: Pick<WindowsAuthoringPacket, 'step' | 'contentPolicy' | 'executionIntent'>): string {
  const instructions = [packet.step.prompt];
  instructions.push('LOCAL CAPABILITIES: Use list_capabilities before invoking a required nonstandard tool so you use the probed executable and version rather than guessing an installation path.');
  if (packet.executionIntent?.networkAccess === 'https') {
    instructions.push('MANAGED ACQUISITION: Use fetch_https for public source downloads. It provides resume, free-space enforcement, SHA-256 and provenance. Do not download through run_process or place downloaded datasets in Git.');
  }
  if ((packet.executionIntent?.persistentOutputPaths.length ?? 0) > 0) {
    instructions.push(`MANDATORY PERSISTENT OUTPUTS: Publish the completed project data with publish_project_output at exactly these project-data paths: ${packet.executionIntent!.persistentOutputPaths.join(', ')}. Materialize managed inputs below .forgemind-tmp/managed for processing. Repository files or documentation that merely claim the data exists do not satisfy this requirement.`);
  }
  if (packet.contentPolicy.requiresUnrealAssets) {
    instructions.push(
      'MANDATORY UNREAL DELIVERABLE: This task is incomplete until the selected project contains at least one newly saved or modified .uasset or .umap package.',
      'Before returning, invoke run_unreal_authoring with tool=unreal-python or tool=unreal-editor and phase=author, and make that editor operation save the requested package into the project Content directory.',
      'Writing C++, Python, configuration, or build files alone is not an Unreal authoring result. The runner will immediately verify the saved package and return the exact failure to this same checkout for correction.'
    );
  }
  return instructions.join('\n\n');
}

export function authoringSemanticHash(packet: WindowsAuthoringPacket): string {
  return createHash('sha256').update(JSON.stringify({ taskId: packet.taskId, baseCommitSha: packet.baseCommitSha,
    prompt: packet.step.prompt, acceptanceCriteria: packet.step.acceptanceCriteria, priorPatch: packet.step.priorPatch,
    priorPatchRef: packet.step.priorPatchRef,
    previousReviewBlockers: packet.step.previousReviewBlockers, operations: packet.operations,
    requiredCapabilities: packet.requiredCapabilities, executionIntent: packet.executionIntent,
    contentPolicy: packet.contentPolicy, artifactExpectations: packet.artifactExpectations,
    realEngineEvidence: packet.realEngineEvidence })).digest('hex');
}

async function readReusableCompletedResult(evidenceDirectory: string, packet: WindowsAuthoringPacket,
  context: { deviceId: string; sessionId: string }, workspacePath: string, projectDataRoot: string): Promise<WindowsAuthoringResult | undefined> {
  let checkpoint: { version?: number; semanticHash?: string; result?: unknown };
  try { checkpoint = JSON.parse(await readFile(resolve(evidenceDirectory, 'result-checkpoint.json'), 'utf8')); } catch { return undefined; }
  if (checkpoint.version !== 2 || checkpoint.semanticHash !== authoringSemanticHash(packet) || !isWindowsAuthoringResult(checkpoint.result)
    || checkpoint.result.status !== 'succeeded' || checkpoint.result.taskId !== packet.taskId
    || checkpoint.result.baseCommitSha.toLowerCase() !== packet.baseCommitSha.toLowerCase()) return undefined;
  if ((await gitTree(workspacePath)).toLowerCase() !== checkpoint.result.resultTreeSha.toLowerCase()) return undefined;
  const result = checkpoint.result;
  const persistentOutputs = await collectExistingPersistentOutputs(packet, projectDataRoot);
  if (!persistentOutputReferencesMatch(result.resultBundle.persistentOutputs ?? [], persistentOutputs)) return undefined;
  const processes = result.processes.map((process) => ({ ...process, leaseId: packet.leaseId, sessionId: context.sessionId }));
  const realEngineEvidence = result.realEngineEvidence ? { ...result.realEngineEvidence, projectId: packet.projectId,
    taskId: packet.taskId, runId: packet.runId, inputHash: packet.inputHash } : undefined;
  return { ...result, protocolVersion: packet.protocolVersion, projectId: packet.projectId, taskId: packet.taskId,
    runId: packet.runId, jobId: packet.jobId, leaseId: packet.leaseId, deviceId: context.deviceId, sessionId: context.sessionId,
    nonce: packet.nonce, inputHash: packet.inputHash, processes, ...(realEngineEvidence ? { realEngineEvidence } : {}) };
}

export function persistentOutputReferencesMatch(
  expected: Array<{ path: string; sha256: string; sizeBytes: number; fileCount: number }>,
  actual: Array<{ path: string; sha256: string; sizeBytes: number; fileCount: number }>
): boolean {
  const canonical = (items: typeof expected) => [...items]
    .map((item) => ({ ...item, path: item.path.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '') }))
    .sort((left, right) => left.path.localeCompare(right.path));
  return JSON.stringify(canonical(expected)) === JSON.stringify(canonical(actual));
}

export function compactProcessResults(processes: WindowsAuthoringProcessResult[], maximumEntries = 40,
  maximumStreamBytes = 32_000): WindowsAuthoringProcessResult[] {
  const important = processes.filter((process) => process.authoring || process.exitCode !== 0);
  const selected = important.length >= maximumEntries ? important.slice(-maximumEntries)
    : [...processes.filter((process) => !important.includes(process)).slice(-(maximumEntries - important.length)), ...important]
      .sort((left, right) => left.startedAt.localeCompare(right.startedAt));
  const bound = (value: string) => truncateUtf8Tail(value, maximumStreamBytes);
  return selected.map((process) => ({ ...process, stdout: bound(process.stdout), stderr: bound(process.stderr) }));
}

export function collectAuthoringToolVersions(processes: WindowsAuthoringProcessResult[]): import('@forgemind/core').ExecutionToolVersionEvidence[] {
  const versions = new Map<string, import('@forgemind/core').ExecutionToolVersionEvidence>();
  for (const process of processes) {
    if (!process.authoring) continue;
    const pathVersion = process.authoring.executablePath.match(/(?:UE[_-]?|Unreal(?:Engine)?[_ -]?)(\d+(?:\.\d+){1,2})/i)?.[1]
      ?? process.stdout.match(/Unreal Engine\s*(\d+(?:\.\d+){1,2})/i)?.[1]
      ?? process.stderr.match(/Unreal Engine\s*(\d+(?:\.\d+){1,2})/i)?.[1]
      ?? `selected-executable:${process.authoring.executablePath}`;
    versions.set(`${process.authoring.tool}:${process.authoring.executablePath}`, {
      tool: process.authoring.tool, version: pathVersion, driverVersion: process.authoring.executablePath
    });
  }
  return [...versions.values()];
}

export function classifyAuthoringFailure(summary: string, cancelled: boolean,
  processes: WindowsAuthoringProcessResult[]): import('@forgemind/core').RealEngineEvidenceState {
  return cancelled ? 'cancelled'
    : processes.some((process) => process.terminationReason === 'timed-out') || /timed?\s*out|timeout/i.test(summary) ? 'timed-out'
    : processes.some((process) => process.terminationReason === 'missing-capability') || /missing capability|not found|enoent/i.test(summary) ? 'missing-capability'
    : 'failed';
}

export function classifyWindowsAuthoringFailure(summary: string, cancelled: boolean,
  processes: WindowsAuthoringProcessResult[]): NonNullable<WindowsAuthoringResult['failure']> {
  if (cancelled) return { kind: 'cancelled', retryable: false };
  const normalized = summary.toLowerCase();
  if (/model .*does not exist|do not have access to it|unknown model|model_not_found|collab spawn failed|no thread with id|input exceeds the maximum|input_too_large|oauth session is not active|not logged in|authentication|unauthorized|forbidden/.test(normalized)) {
    return { kind: 'provider-configuration', retryable: false };
  }
  if (processes.some((process) => process.terminationReason === 'missing-capability') || /missing capability|not found|enoent|no runner-probed/.test(normalized)) {
    return { kind: 'missing-capability', retryable: false };
  }
  if (processes.some((process) => process.terminationReason === 'timed-out') || /timed?\s*out|timeout/.test(normalized)) {
    return { kind: 'timeout', retryable: true };
  }
  if (/validation failed|verification failed|required authoring artifacts are missing|failed again without progress/.test(normalized)) {
    return { kind: 'validation', retryable: !/failed again without progress/.test(normalized) };
  }
  if (processes.some((process) => process.exitCode !== undefined && process.exitCode !== 0)) return { kind: 'tool-failure', retryable: false };
  return { kind: 'unknown', retryable: false };
}

export async function discoverUnrealProjectDirectories(root: string, processes: WindowsAuthoringProcessResult[] = []): Promise<string[]> {
  const projectDirectories = new Set<string>(['.']);
  for (const processResult of processes) {
    const projectPath = processResult.authoring?.projectRelativePath.replaceAll('\\', '/');
    if (!projectPath || posix.isAbsolute(projectPath)) continue;
    const directory = posix.dirname(projectPath);
    if (directory === '..' || directory.startsWith('../')) continue;
    projectDirectories.add(directory);
  }
  const excluded = new Set(['.git', 'binaries', 'content', 'deriveddatacache', 'intermediate', 'node_modules', 'saved', 'source']);
  const pending = ['.'];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    let entries;
    try { entries = await readdir(resolve(root, directory), { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const relativePath = directory === '.' ? entry.name : `${directory}/${entry.name}`;
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.uproject')) projectDirectories.add(directory);
      if (entry.isDirectory() && !excluded.has(entry.name.toLowerCase())) pending.push(relativePath);
    }
  }
  return [...projectDirectories].sort();
}

export async function cleanupIgnoredUnrealRuntimeState(root: string, processes: WindowsAuthoringProcessResult[] = []): Promise<void> {
  const projectDirectories = await discoverUnrealProjectDirectories(root, processes);
  for (const projectDirectory of projectDirectories) {
    for (const name of ['DerivedDataCache', 'Intermediate', 'Saved']) {
      const relativePath = projectDirectory === '.' ? name : `${projectDirectory}/${name}`;
      // These directories are always disposable Unreal runtime/build state.
      // Once a checkpoint stages a generated file, `git check-ignore` stops
      // reporting it as ignored, so consulting Git here would leak cache into
      // the result bundle.
      await rm(resolve(root, relativePath), { recursive: true, force: true });
    }
  }
}

function managedChild(root: string, name: string): string {
  const target = resolve(root, name); const rel = relative(resolve(root), target);
  if (!name || rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) throw new Error('Managed authoring path escapes its root.');
  return target;
}

function createTools(root: string, evidencePath: string, timeoutMs: number, signal: AbortSignal | undefined, results: WindowsAuthoringProcessResult[], leaseId: string, sessionId: string,
  managedRoots: NativeAuthoringTools['managedRoots'], checkpoint: () => Promise<void>, unrealExecutable?: string, unrealCommandletExecutable?: string,
  observedCapabilities: import('@forgemind/core').WorkerCapability[] = [],
  executionIntent?: import('@forgemind/core').TaskExecutionIntent,
  taskId?: string,
  progress?: (message: string) => Promise<void>): NativeAuthoringTools {
  let evidenceOffset = 0; let evidenceRemainder = '';
  const sandboxExecutable = resolveCodexBinary();
  const contained = (path: string) => { const target = resolve(root, path); const rel = relative(root, target); if (rel.startsWith('..') || rel === '..') throw new Error('Tool path escapes the leased checkout.'); return target; };
  return {
    root,
    managedRoots,
    nativeToolChannel: { command: process.execPath, args: [fileURLToPath(new URL('./native-tool-server.js', import.meta.url)), root, evidencePath,
      sandboxExecutable, unrealExecutable ?? '', unrealCommandletExecutable ?? '', String(timeoutMs),
      managedRoots.inputs, managedRoots.sourceAssets, managedRoots.cache, managedRoots.outputs, managedRoots.projectData ?? managedRoots.outputs, managedRoots.diagnostics,
      Buffer.from(JSON.stringify(observedCapabilities), 'utf8').toString('base64'),
      Buffer.from(JSON.stringify(executionIntent ?? null), 'utf8').toString('base64'), taskId ?? 'legacy-task'] },
    progress,
    async drainNativeProcesses() {
      let content = '';
      try { content = await readFile(evidencePath, 'utf8'); } catch { return; }
      const additions = evidenceRemainder + content.slice(evidenceOffset); evidenceOffset = content.length;
      const lastNewline = Math.max(additions.lastIndexOf('\n'), additions.lastIndexOf('\r'));
      if (lastNewline < 0) { evidenceRemainder = additions; return; }
      const complete = additions.slice(0, lastNewline); evidenceRemainder = additions.slice(lastNewline + 1);
      let added = false;
      for (const line of complete.split(/\r?\n/).filter(Boolean)) {
        const value = JSON.parse(line) as Omit<WindowsAuthoringProcessResult, 'leaseId' | 'sessionId'>;
        results.push({ ...value, leaseId, sessionId });
        added = true;
      }
      if (added) await checkpoint();
    },
    read: (path) => readFile(contained(path)),
    async write(path, content) { const target = contained(path); await mkdir(resolve(target, '..'), { recursive: true }); await writeFile(target, content); await checkpoint(); },
    async remove(path) { await rm(contained(path), { recursive: true, force: true }); await checkpoint(); },
    async record(result) { results.push({ ...result, leaseId, sessionId, stdout: redactSecrets(result.stdout), stderr: redactSecrets(result.stderr) }); await checkpoint(); },
    async run(input) {
      if (containsUnrealEditorInvocation(input.command)) {
        throw new Error('UnrealEditor validation must use the structured run_unreal_authoring tool so the probed executable and required automation flags are applied.');
      }
      const startedAt = new Date();
      const sandboxed = buildSandboxedProcessInvocation({ sandboxExecutable, checkoutRoot: root, command: input.command, shell: input.shell });
      const output = await spawnComplete(sandboxed.executable, sandboxed.args, root, timeoutMs, signal);
      const result = { leaseId, sessionId, checkId: input.checkId ?? randomUUID(), command: input.command, shell: input.shell, ...output,
        stdout: redactSecrets(output.stdout), stderr: redactSecrets(output.stderr), startedAt: startedAt.toISOString(), completedAt: new Date().toISOString() };
      results.push(result); await checkpoint(); return result;
    }
  };
}

async function prepareCheckout(packet: WindowsAuthoringPacket, root: string, checkpointPath: string, outputRoot: string,
  selectedUnrealIdentity?: string, signal?: AbortSignal): Promise<{ path: string; resumed: boolean; checkpoint?: AuthoringDiskCheckpoint }> {
  await mkdir(root, { recursive: true }); const path = resolve(root, packet.taskId);
  let generations: string[] = [];
  try { generations = (await readdir(dirname(checkpointPath))).filter((name) => name.startsWith(`${basename(checkpointPath)}.generation-`) && name.endsWith('.json')).sort().reverse().map((name) => resolve(dirname(checkpointPath), name)); } catch { /* no generations */ }
  const checkpoints: AuthoringDiskCheckpoint[] = [];
  for (const candidate of [...generations, checkpointPath, `${checkpointPath}.previous`]) {
    try {
      const checkpoint = JSON.parse(await readFile(candidate, 'utf8')) as AuthoringDiskCheckpoint;
      if (canResumeAuthoringCheckpoint(checkpoint, packet, selectedUnrealIdentity, true) && hasRestorableAuthoringCheckpoint(checkpoint)
        && checkpointMatchesPacketBaseline(checkpoint, packet)
        && !checkpoints.some((item) => item.resultTreeSha === checkpoint.resultTreeSha)) checkpoints.push(checkpoint);
    } catch { /* try the other complete generations */ }
  }
  const compatible = selectRecoveryCheckpoint(checkpoints, selectedUnrealIdentity);
  let preservedPaths: string[] = [];
  try { preservedPaths = (await readdir(root)).filter((name) => name.startsWith(`${packet.taskId}.preserved-`)).sort().reverse().map((name) => resolve(root, name)); } catch { /* no preserved workspaces */ }
  const retained: Array<{ path: string; checkpoint: AuthoringDiskCheckpoint }> = [];
  for (const retainedPath of [path, ...preservedPaths]) {
    try {
      await removeAbandonedGitIndexLock(retainedPath);
      const actual = await spawnComplete('git.exe', ['rev-parse', 'HEAD'], retainedPath, 30_000, signal);
      if (actual.exitCode !== 0 || actual.stdout.trim().toLowerCase() !== packet.baseCommitSha.toLowerCase()) continue;
      // A physical workspace can outlive checkpoint metadata. Clean disposable
      // engine state before scoring it, then synthesize recovery metadata from
      // its Git index when the matching checkpoint generation was pruned.
      await cleanupIgnoredUnrealRuntimeState(retainedPath);
      await stageChangedPaths(retainedPath, signal);
      await rejectProhibitedResultPaths(packet, retainedPath, signal);
      const status = await spawnComplete('git.exe', ['status', '--porcelain=v1'], retainedPath, 30_000, signal);
      if (status.exitCode !== 0 || status.stdout.trim().length === 0) continue;
      const retainedTree = await gitTree(retainedPath, signal);
      const checkpoint = checkpoints.find((item) => item.resultTreeSha.toLowerCase() === retainedTree.toLowerCase())
        ?? (priorPatchIdentity(packet.step) ? undefined
          : await captureCheckpoint(packet, retainedPath, 'recovered-physical-workspace', [], selectedUnrealIdentity, signal, outputRoot));
      if (checkpoint && hasRestorableAuthoringCheckpoint(checkpoint)) retained.push({ path: retainedPath, checkpoint });
    } catch { /* inspect the other retained workspaces */ }
  }
  const bestRetained = retained.sort((left, right) => checkpointRecoveryScore(right.checkpoint) - checkpointRecoveryScore(left.checkpoint))[0];
  if (bestRetained) {
    if (bestRetained.path !== path) {
      try { await rename(path, resolve(root, `${packet.taskId}.preserved-rejected-${Date.now()}`)); } catch { /* active checkout may not exist */ }
      await rename(bestRetained.path, path);
    }
    return { path: await realpath(path), resumed: true, checkpoint: bestRetained.checkpoint };
  }
  try { await rename(path, resolve(root, `${packet.taskId}.preserved-${Date.now()}`)); } catch (error) {
    try { await lstat(path); } catch { /* checkout did not exist */ return cloneCheckout(packet, root, path, outputRoot, signal, compatible); }
    throw error;
  }
  return cloneCheckout(packet, root, path, outputRoot, signal, compatible);
}

export function checkpointRecoveryScore(checkpoint: Pick<AuthoringDiskCheckpoint, 'patch' | 'tree' | 'resultBundle' | 'authoringProvenance'>): number {
  const unrealPackages = checkpoint.tree.filter((entry) => /\.(?:uasset|umap)$/i.test(entry.path));
  return (unrealPackages.length > 0 ? 1_000_000_000_000 : 0)
    + unrealPackages.reduce((sum, entry) => sum + entry.sizeBytes, 0)
    + Buffer.byteLength(checkpoint.patch, 'utf8')
    + checkpoint.tree.length * 1_024
    + checkpoint.resultBundle.lfsObjects.reduce((sum, item) => sum + item.sizeBytes, 0)
    + checkpoint.resultBundle.outputs.reduce((sum, item) => sum + item.sizeBytes, 0)
    + (checkpoint.authoringProvenance?.length ?? 0) * 4_096;
}

export function selectRecoveryCheckpoint(checkpoints: AuthoringDiskCheckpoint[], selectedUnrealIdentity?: string): AuthoringDiskCheckpoint | undefined {
  return [...checkpoints].sort((left, right) => {
    const leftExact = left.unrealProbeIdentity === selectedUnrealIdentity ? 1 : 0;
    const rightExact = right.unrealProbeIdentity === selectedUnrealIdentity ? 1 : 0;
    const scoreDifference = checkpointRecoveryScore(right) - checkpointRecoveryScore(left);
    if (Math.abs(scoreDifference) >= 4_096) return scoreDifference;
    if (leftExact !== rightExact) return rightExact - leftExact;
    return Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
  })[0];
}

async function cloneCheckout(packet: WindowsAuthoringPacket, root: string, path: string, outputRoot: string, signal?: AbortSignal, checkpoint?: AuthoringDiskCheckpoint): Promise<{ path: string; resumed: boolean; checkpoint?: AuthoringDiskCheckpoint }> {
  const clone = await spawnComplete('git.exe', ['clone', '--no-checkout', packet.sourceUrl, path], root, packet.resourcePolicy.timeoutSeconds * 1000, signal);
  if (clone.exitCode !== 0) throw new Error(`Checkout clone failed: ${clone.stderr}`);
  const checkout = await spawnComplete('git.exe', ['checkout', '--detach', packet.baseCommitSha], path, packet.resourcePolicy.timeoutSeconds * 1000, signal);
  if (checkout.exitCode !== 0) throw new Error(`Checkout materialization failed: ${checkout.stderr}`);
  const actual = await spawnComplete('git.exe', ['rev-parse', 'HEAD'], path, 30_000, signal);
  if (actual.stdout.trim().toLowerCase() !== packet.baseCommitSha.toLowerCase()) throw new Error('Materialized checkout does not match the authoring base commit.');
  const canonical = await realpath(path);
  await assertReadableAuthoringCheckout(canonical);
  if (checkpoint) {
    await materializeLfsObjects(canonical, checkpoint.resultBundle.lfsObjects);
    await materializeOutputs(outputRoot, checkpoint.resultBundle.outputs);
    if (checkpoint.patch.trim().length > 0) {
      const restored = await spawnWithInput('git.exe', ['apply', '--binary', '--index', '--whitespace=nowarn', '-'], canonical, checkpoint.patch, signal);
      if (restored.exitCode !== 0) throw new Error(`Could not restore durable Windows checkpoint: ${restored.stderr}`);
    }
    if (checkpoint.resultBundle.lfsObjects.length > 0) {
      const checkoutLfs = await spawnComplete('git.exe', ['lfs', 'checkout'], canonical, 30_000, signal);
      if (checkoutLfs.exitCode !== 0) throw new Error(`Could not restore Git LFS working files: ${checkoutLfs.stderr}`);
    }
    const restoredTree = await gitTree(canonical, signal);
    if (restoredTree.toLowerCase() !== checkpoint.resultTreeSha.toLowerCase()) throw new Error('Restored Windows checkpoint tree does not match its recorded tree.');
    return { path: canonical, resumed: true, checkpoint };
  }
  return { path: canonical, resumed: false };
}

export async function assertReadableAuthoringCheckout(path: string, readable: (path: string, mode?: number) => Promise<void> = access): Promise<void> {
  try { await readable(path, fsConstants.R_OK | fsConstants.W_OK); } catch {
    throw new Error(`Authoring checkout is unreadable or not owned for writing: ${path}`);
  }
}

export async function materializeOutputs(root: string, outputs: AuthoringDiskCheckpoint['resultBundle']['outputs']): Promise<void> {
  await rm(root, { recursive: true, force: true }); await mkdir(root, { recursive: true });
  for (const output of outputs) {
    const content = Buffer.from(output.contentBase64, 'base64');
    if (content.length !== output.sizeBytes || createHash('sha256').update(content).digest('hex') !== output.sha256) throw new Error(`Durable checkpoint output is corrupt: ${output.path}`);
    const target = resolve(root, output.path); const rel = relative(root, target);
    if (!rel || rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) throw new Error('Durable checkpoint output escapes its root.');
    await mkdir(resolve(target, '..'), { recursive: true }); await writeFile(target, content);
  }
}

interface AuthoringDiskCheckpoint {
  version: 2; status: string; taskId: string; inputHash: string; baseCommitSha: string; resultTreeSha: string;
  /** Binds a local continuation to the server-confirmed result from which it started. */
  priorPatchSha256?: string;
  tree: AuthoringTreeEntry[]; patch: string;
  resultBundle: { version: 1; format: 'git-binary-patch'; sha256: string; sizeBytes: number;
    lfsObjects: Array<{ oid: string; sha256: string; sizeBytes: number; contentBase64: string }>;
    outputs: Array<{ path: string; sha256: string; sizeBytes: number; contentBase64: string }> };
  authoringProvenance?: AuthoringCheckpointProvenance[];
  unrealProbeIdentity?: string;
  updatedAt: string;
}

interface AuthoringCheckpointProvenance {
  checkId: string; command: string; shell: WindowsAuthoringProcessResult['shell']; startedAt: string; completedAt: string;
  authoring: {
    tool: 'unreal-editor' | 'unreal-python'; phase: 'author'; projectRelativePath: string; executablePath: string;
    args: string[]; sourceRelativePaths: string[];
  };
}

export function collectCheckpointAuthoringProvenance(processes: WindowsAuthoringProcessResult[]): AuthoringCheckpointProvenance[] {
  return processes.flatMap((process) => {
    const authoring = process.authoring;
    if (process.exitCode !== 0 || authoring?.phase !== 'author' || !['unreal-editor', 'unreal-python'].includes(authoring.tool)) return [];
    return [{ checkId: process.checkId, command: process.command, shell: process.shell, startedAt: process.startedAt, completedAt: process.completedAt,
      authoring: { tool: authoring.tool as 'unreal-editor' | 'unreal-python', phase: 'author' as const,
        projectRelativePath: authoring.projectRelativePath, executablePath: authoring.executablePath,
        args: [...authoring.args], sourceRelativePaths: [...authoring.sourceRelativePaths] } }];
  });
}

export function restoreCheckpointAuthoringProvenance(
  checkpoint: Pick<AuthoringDiskCheckpoint, 'authoringProvenance'> | undefined,
  leaseId: string,
  sessionId: string
): WindowsAuthoringProcessResult[] {
  return (checkpoint?.authoringProvenance ?? []).flatMap((entry) => {
    if (!entry || typeof entry.checkId !== 'string' || typeof entry.command !== 'string'
      || !['system', 'powershell', 'cmd'].includes(entry.shell)
      || typeof entry.startedAt !== 'string' || typeof entry.completedAt !== 'string'
      || !entry.authoring || !['unreal-editor', 'unreal-python'].includes(entry.authoring.tool)
      || entry.authoring.phase !== 'author' || typeof entry.authoring.projectRelativePath !== 'string'
      || typeof entry.authoring.executablePath !== 'string' || !Array.isArray(entry.authoring.args)
      || entry.authoring.args.some((value) => typeof value !== 'string') || !Array.isArray(entry.authoring.sourceRelativePaths)
      || entry.authoring.sourceRelativePaths.some((value) => typeof value !== 'string')) return [];
    return [{ leaseId, sessionId, checkId: entry.checkId, command: entry.command, shell: entry.shell,
      exitCode: 0, stdout: '', stderr: '', startedAt: entry.startedAt, completedAt: entry.completedAt,
      authoring: { ...entry.authoring, args: [...entry.authoring.args], sourceRelativePaths: [...entry.authoring.sourceRelativePaths] } }];
  });
}

export function canResumeAuthoringCheckpoint(
  checkpoint: Pick<AuthoringDiskCheckpoint, 'version' | 'taskId' | 'baseCommitSha' | 'unrealProbeIdentity'> | undefined,
  packet: Pick<WindowsAuthoringPacket, 'taskId' | 'baseCommitSha'>,
  selectedUnrealIdentity?: string,
  allowUnrealProbeMismatch = false
): boolean {
  return checkpoint?.version === 2 && checkpoint.taskId === packet.taskId
    && checkpoint.baseCommitSha.toLowerCase() === packet.baseCommitSha.toLowerCase()
    && (allowUnrealProbeMismatch || checkpoint.unrealProbeIdentity === selectedUnrealIdentity);
}

/** A server-provided prior patch is the authoritative accepted result. A local
 * checkpoint may supersede it only when it was created from that exact
 * accepted baseline. The packet input hash may legitimately change after a
 * targeted task-contract correction; the baseline patch hash must not. */
export function checkpointMatchesPacketBaseline(
  checkpoint: Pick<AuthoringDiskCheckpoint, 'inputHash' | 'priorPatchSha256'>,
  packet: Pick<WindowsAuthoringPacket, 'inputHash' | 'step'>
): boolean {
  const expected = priorPatchIdentity(packet.step);
  return expected === undefined || checkpoint.priorPatchSha256 === expected;
}

function priorPatchIdentity(step: WindowsAuthoringPacket['step']): string | undefined {
  return step.priorPatchRef?.sha256
    ?? (step.priorPatch?.trim() ? createHash('sha256').update(step.priorPatch, 'utf8').digest('hex') : undefined);
}

export function hasRestorableAuthoringCheckpoint(
  checkpoint: { patch: string; resultBundle: Pick<AuthoringDiskCheckpoint['resultBundle'], 'lfsObjects' | 'outputs'> } | undefined
): boolean {
  return Boolean(checkpoint && (checkpoint.patch.trim().length > 0
    || checkpoint.resultBundle.lfsObjects.length > 0
    || checkpoint.resultBundle.outputs.length > 0));
}

async function persistCheckpoint(path: string, packet: WindowsAuthoringPacket, workspacePath: string, status: string,
  processes: WindowsAuthoringProcessResult[], unrealProbeIdentity?: string, signal?: AbortSignal, outputRoot?: string): Promise<AuthoringDiskCheckpoint> {
  const checkpoint = await captureCheckpoint(packet, workspacePath, status, processes, unrealProbeIdentity, signal, outputRoot);
  await writeCheckpointAtomically(path, JSON.stringify(checkpoint));
  return checkpoint;
}

async function captureCheckpoint(packet: WindowsAuthoringPacket, workspacePath: string, status: string,
  processes: WindowsAuthoringProcessResult[], unrealProbeIdentity?: string, signal?: AbortSignal, outputRoot?: string): Promise<AuthoringDiskCheckpoint> {
  const resultTreeSha = await gitTree(workspacePath, signal);
  const patchResult = await spawnComplete('git.exe', ['diff', '--binary', '--no-ext-diff', '--cached', 'HEAD'], workspacePath,
    authoringPatchTimeoutMs(packet.resourcePolicy.timeoutSeconds), signal,
    authoringPatchOutputLimit(packet.resourcePolicy.maxArtifactBytes));
  if (patchResult.stdoutTruncated) throw new Error('Could not persist Windows checkpoint: the binary Git patch exceeds the bounded authoring result size.');
  if (patchResult.exitCode !== 0 || patchResult.terminationReason) {
    throw new Error(`Could not persist Windows checkpoint: ${boundedProcessFailure(patchResult)}`);
  }
  const changedPaths = await indexedChangedPaths(workspacePath, signal);
  const patchBytes = Buffer.from(patchResult.stdout, 'utf8'); const lfsObjects = await collectLfsObjects(workspacePath, changedPaths, signal);
  const outputs = outputRoot ? await collectManagedOutputs(outputRoot, packet.resourcePolicy.maxArtifactBytes) : [];
  const tree = await collectIndexedTree(workspacePath, changedPaths, signal);
  const priorPatchSha256 = priorPatchIdentity(packet.step);
  const checkpoint: AuthoringDiskCheckpoint = { version: 2, status, taskId: packet.taskId, inputHash: packet.inputHash,
    baseCommitSha: packet.baseCommitSha,
    ...(priorPatchSha256 ? { priorPatchSha256 } : {}),
    resultTreeSha, tree, patch: patchResult.stdout,
    resultBundle: { version: 1, format: 'git-binary-patch', sha256: createHash('sha256').update(patchBytes).digest('hex'),
      sizeBytes: patchBytes.length, lfsObjects, outputs }, authoringProvenance: collectCheckpointAuthoringProvenance(processes), unrealProbeIdentity,
    updatedAt: new Date().toISOString() };
  return checkpoint;
}

async function writeCheckpointAtomically(path: string, content: string): Promise<void> {
  const generation = `${path}.generation-${Date.now().toString().padStart(16, '0')}-${randomUUID()}.json`; const temporary = `${generation}.tmp`;
  await writeFile(temporary, content, 'utf8');
  await rename(temporary, generation);
  const prefix = `${basename(path)}.generation-`;
  const generations = (await readdir(dirname(path))).filter((name) => name.startsWith(prefix) && name.endsWith('.json')).sort().reverse();
  const candidates: Array<{ name: string; checkpoint: AuthoringDiskCheckpoint }> = [];
  for (const name of generations) {
    try { candidates.push({ name, checkpoint: JSON.parse(await readFile(resolve(dirname(path), name), 'utf8')) as AuthoringDiskCheckpoint }); } catch { /* corrupt generations are not recovery candidates */ }
  }
  const keep = retainedCheckpointGenerations(candidates);
  await Promise.all(generations.filter((name) => !keep.has(name)).map((name) => rm(resolve(dirname(path), name), { force: true })));
}

export function retainedCheckpointGenerations(
  generations: Array<{ name: string; checkpoint: AuthoringDiskCheckpoint }>,
  recentCount = 3
): Set<string> {
  const newest = [...generations].sort((left, right) => right.name.localeCompare(left.name)).slice(0, recentCount);
  const richest = [...generations].sort((left, right) => checkpointRecoveryScore(right.checkpoint) - checkpointRecoveryScore(left.checkpoint))[0];
  return new Set([...newest.map(({ name }) => name), ...(richest ? [richest.name] : [])]);
}

async function materializeLfsObjects(root: string, objects: AuthoringDiskCheckpoint['resultBundle']['lfsObjects']): Promise<void> {
  for (const object of objects) {
    const content = Buffer.from(object.contentBase64, 'base64');
    if (content.length !== object.sizeBytes || createHash('sha256').update(content).digest('hex') !== object.oid) throw new Error(`Durable checkpoint LFS object is corrupt: ${object.oid}`);
    const target = resolve(root, '.git', 'lfs', 'objects', object.oid.slice(0, 2), object.oid.slice(2, 4), object.oid);
    await mkdir(resolve(target, '..'), { recursive: true }); await writeFile(target, content);
  }
}

async function rejectProhibitedResultPaths(packet: WindowsAuthoringPacket, root: string, signal?: AbortSignal): Promise<void> {
  const status = await spawnComplete('git.exe', ['status', '--porcelain=v1', '-z'], root, 30_000, signal);
  const paths = status.stdout.split('\0').filter(Boolean).map((line) => line.slice(3).replaceAll('\\', '/'));
  let prohibited: string | undefined;
  for (const path of paths) {
    let sizeBytes = 0; try { const info = await lstat(resolve(root, path)); if (info.isFile()) sizeBytes = info.size; } catch { /* deleted path */ }
    if (isProhibitedAuthoringPath(path, sizeBytes, packet.contentPolicy)) { prohibited = path; break; }
  }
  if (prohibited) throw new Error(`Generated cache or raw geospatial data cannot enter an authoring result: ${prohibited}`);
}

export function isProhibitedAuthoringPath(path: string, sizeBytes: number, policy: WindowsAuthoringPacket['contentPolicy']): boolean {
  const normalized = path.replaceAll('\\', '/'); const segments = normalized.toLowerCase().split('/');
  const prohibitedExtensions = policy.prohibitedDatasetExtensions.map((extension) => extension.toLowerCase());
  if (segments.some((segment) => ['deriveddatacache', 'intermediate', 'saved'].includes(segment)
    || prohibitedExtensions.some((extension) => segment.endsWith(extension)))) return true;
  const deliverableAsset = /\.(?:uasset|umap)$/i.test(normalized);
  return sizeBytes > policy.maxUnclassifiedFileBytes && !deliverableAsset;
}

async function stageChangedPaths(root: string, signal?: AbortSignal): Promise<string[]> {
  const staged = await spawnComplete('git.exe', ['add', '-A'], root, 30_000, signal);
  if (staged.exitCode !== 0) throw new Error(`Could not stage the complete authored result: ${staged.stderr}`);
  return indexedChangedPaths(root, signal);
}

export async function indexedChangedPaths(root: string, signal?: AbortSignal, gitExecutable = 'git.exe'): Promise<string[]> {
  // Result-tree metadata describes files which exist in the resulting index.
  // Exclude deletions explicitly: on a case-insensitive Windows filesystem an
  // lstat of a deleted `tests/...` path can otherwise resolve the newly added
  // `Tests/...` path and publish both spellings as existing files.
  const changed = await spawnComplete(gitExecutable,
    ['diff', '--cached', '--name-only', '--diff-filter=ACMRTUXB', '-z', 'HEAD'], root, 30_000, signal);
  if (changed.exitCode !== 0) throw new Error(`Could not inspect the staged authored result: ${changed.stderr}`);
  return changed.stdout.split('\0').filter(Boolean).map((path) => path.replaceAll('\\', '/'));
}

async function enforceRequiredUnrealAssets(packet: WindowsAuthoringPacket, root: string, evidenceRoot: string, outputRoot: string, changedPaths: string[], processes: WindowsAuthoringProcessResult[], sessionId: string, timeoutMs: number,
  selectedUnrealExecutable?: string, signal?: AbortSignal, recoveredPackages: AuthoringTreeEntry[] = []): Promise<boolean> {
  if (!packet.contentPolicy.requiresUnrealAssets) return false;
  const assets: string[] = [];
  for (const path of changedPaths.filter((candidate) => /\.(?:uasset|umap)$/i.test(candidate))) {
    try { if ((await lstat(resolve(root, path))).isFile()) assets.push(path); } catch { /* deleted packages are not loadable result assets */ }
  }
  let authored = processes.find((process) => process.exitCode === 0 && process.authoring?.phase === 'author'
    && ['unreal-editor', 'unreal-python'].includes(process.authoring.tool));
  if (assets.length > 0 && !authored && recoveredPackages.length > 0) {
    if (!selectedUnrealExecutable) throw new Error('The currently probed UnrealEditor executable is unavailable for recovered-package authoring.');
    await assertRecoveredPackagesUnchanged(root, assets, recoveredPackages);
    const projectRelativePath = await selectUnrealProjectForPackages(root, assets);
    const recoveredBuild = await buildRecoveredUnrealProject(root, projectRelativePath, selectedUnrealExecutable, timeoutMs, signal);
    if (recoveredBuild) {
      processes.push({ ...recoveredBuild, leaseId: packet.leaseId, sessionId });
      if (recoveredBuild.exitCode !== 0 || recoveredBuild.terminationReason) {
        const diagnostic = redactSecrets([recoveredBuild.stderr, recoveredBuild.stdout].filter(Boolean).join('\n')).slice(-8_000);
        throw new Error(`Unreal failed while rebuilding the recovered C++ Editor target (${recoveredBuild.terminationReason ?? `exit ${recoveredBuild.exitCode ?? 'unknown'}`}): ${diagnostic || 'no diagnostic output'}`);
      }
    }
    const recovery = await reauthorRecoveredUnrealPackages(root, evidenceRoot, assets, projectRelativePath, selectedUnrealExecutable, timeoutMs, signal);
    const recoveredAuthoring = { ...recovery, leaseId: packet.leaseId, sessionId };
    processes.push(recoveredAuthoring);
    if (recovery.exitCode !== 0 || recovery.terminationReason) {
      const diagnostic = redactSecrets([recovery.stderr, recovery.stdout].filter(Boolean).join('\n')).slice(-8_000);
      throw new Error(`Unreal failed while renewing recovered package provenance (${recovery.terminationReason ?? `exit ${recovery.exitCode ?? 'unknown'}`}): ${diagnostic || 'no diagnostic output'}`);
    }
    authored = recoveredAuthoring;
  }
  if (assets.length > 0 && authored?.authoring) {
    if (!selectedUnrealExecutable) throw new Error('The currently probed UnrealEditor executable is unavailable for final verification.');
    const verification = await verifyUnrealPackages(root, evidenceRoot, assets, authored.authoring, selectedUnrealExecutable, timeoutMs, signal);
    processes.push({ ...verification, leaseId: packet.leaseId, sessionId });
    await writeFile(resolve(outputRoot, 'unreal-package-inspection.json'), JSON.stringify({
      schemaVersion: 1,
      projectRelativePath: authored.authoring.projectRelativePath,
      assets,
      loadedPackages: verification.authoring?.loadedPackages ?? [],
      inspections: verification.authoring?.inspections ?? []
    }, null, 2), 'utf8');
  }
  return validateRequiredUnrealAssets(assets, processes, requiresProductionContent(packet.step.acceptanceCriteria));
}

async function assertRecoveredPackagesUnchanged(root: string, assets: string[], recoveredPackages: AuthoringTreeEntry[]): Promise<void> {
  const recovered = new Map(recoveredPackages.map((entry) => [entry.path.replaceAll('\\', '/').toLowerCase(), entry]));
  for (const asset of assets) {
    const entry = recovered.get(asset.toLowerCase());
    if (!entry) throw new Error(`Recovered Unreal package has no durable checkpoint identity: ${asset}`);
    const content = await readFile(resolve(root, asset));
    if (content.length !== entry.sizeBytes || createHash('sha256').update(content).digest('hex') !== entry.sha256) {
      throw new Error(`Recovered Unreal package changed after checkpoint restoration without a successful editor authoring call: ${asset}`);
    }
  }
}

async function buildRecoveredUnrealProject(root: string, projectRelativePath: string, selectedUnrealExecutable: string,
  timeoutMs: number, signal?: AbortSignal): Promise<Omit<WindowsAuthoringProcessResult, 'leaseId' | 'sessionId'> | undefined> {
  const projectPath = await realpath(resolve(root, projectRelativePath));
  const target = await recoveredUnrealEditorTarget(projectPath);
  if (!target) return undefined;
  const runtime = await resolveUnrealBuildRuntime(selectedUnrealExecutable);
  const args = buildUnrealBuildToolArgs({ unrealBuildToolDll: runtime.unrealBuildToolDll, projectPath, target,
    platform: 'Win64', configuration: 'Development' });
  const startedAt = new Date();
  const output = await spawnComplete(runtime.dotnetExecutable, args, root, timeoutMs, signal);
  return { checkId: 'unreal-recovered-editor-build', command: [runtime.dotnetExecutable, ...args].join(' '), shell: 'system',
    ...output, stdout: redactSecrets(output.stdout), stderr: redactSecrets(output.stderr),
    startedAt: startedAt.toISOString(), completedAt: new Date().toISOString(), authoring: { tool: 'unreal-build', phase: 'build',
      projectRelativePath, executablePath: runtime.dotnetExecutable, args: args.slice(1), sourceRelativePaths: [projectRelativePath] } };
}

async function reauthorRecoveredUnrealPackages(root: string, evidenceRoot: string, assets: string[], projectRelativePath: string, selectedUnrealExecutable: string,
  timeoutMs: number, signal?: AbortSignal): Promise<Omit<WindowsAuthoringProcessResult, 'leaseId' | 'sessionId'>> {
  const projectPath = await realpath(resolve(root, projectRelativePath));
  const packages = assets.map((path) => ({ path, objectPath: unrealObjectPath(path, projectRelativePath) }));
  const scriptPath = resolve(evidenceRoot, 'reauthor-recovered-unreal-content.py');
  await writeFile(scriptPath, buildRecoveredUnrealPackageAuthoringScript(packages), 'utf8');
  const args = buildUnrealAuthoringArgs(projectPath, [`-ExecutePythonScript=${scriptPath}`, '-NullRHI'], 'author');
  const startedAt = new Date();
  const output = await spawnComplete(selectedUnrealExecutable, args, root, timeoutMs, signal);
  return { checkId: 'unreal-recovered-content-resave', command: [selectedUnrealExecutable, ...args].join(' '), shell: 'system',
    ...output, stdout: redactSecrets(output.stdout), stderr: redactSecrets(output.stderr),
    startedAt: startedAt.toISOString(), completedAt: new Date().toISOString(), authoring: { tool: 'unreal-python', phase: 'author',
      projectRelativePath, executablePath: selectedUnrealExecutable, args: args.slice(1), sourceRelativePaths: [] } };
}

export async function selectUnrealProjectForPackages(root: string, assets: string[]): Promise<string> {
  const candidates: string[] = [];
  for (const directory of await discoverUnrealProjectDirectories(root)) {
    let entries;
    try { entries = await readdir(resolve(root, directory), { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.uproject')) continue;
      const projectRelativePath = directory === '.' ? entry.name : `${directory}/${entry.name}`;
      const contentPrefix = directory === '.' ? 'content/' : `${directory.toLowerCase()}/content/`;
      if (assets.every((asset) => asset.replaceAll('\\', '/').toLowerCase().startsWith(contentPrefix))) candidates.push(projectRelativePath);
    }
  }
  candidates.sort((left, right) => right.length - left.length || left.localeCompare(right));
  if (candidates.length === 0) throw new Error(`No Unreal project owns all recovered packages: ${assets.join(', ')}`);
  return candidates[0]!;
}

export function buildRecoveredUnrealPackageAuthoringScript(packages: Array<{ path: string; objectPath: string }>): string {
  return [
    'import unreal',
    `packages = ${JSON.stringify(packages)}`,
    'failed = []',
    'editor_subsystem = unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem)',
    'level_subsystem = unreal.get_editor_subsystem(unreal.LevelEditorSubsystem)',
    'for package in packages:',
    "    if package['path'].lower().endswith('.umap'):",
    "        loaded_ok = level_subsystem.load_level(package['objectPath'])",
    '        loaded = editor_subsystem.get_editor_world() if loaded_ok else None',
    '        saved = level_subsystem.save_current_level() if loaded is not None else False',
    '    else:',
    "        loaded = unreal.load_asset(package['objectPath'])",
    "        saved = unreal.EditorAssetLibrary.save_asset(package['objectPath'], False) if loaded is not None else False",
    '    if loaded is None:',
    "        failed.append(package['path'] + ':load')",
    '        continue',
    '    if not saved:',
    "        failed.append(package['path'] + ':save')",
    '    del loaded',
    "if failed: raise RuntimeError('Could not re-save recovered packages: ' + ', '.join(failed))"
  ].join('\n');
}

export function requiresProductionContent(criteria: string[]): boolean {
  return criteria.some((criterion) => /(?:\b(?:usable|production(?:-ready)?|non-placeholder|finished)\b|(?:použiteln|produkčn|hotov|fináln)[a-zá-ž]*)/iu.test(criterion)
    && /(?:\b(?:scene|map|asset|content|environment|level)\b|(?:scén|map|asset|obsah|prostřed|úrovn)[a-zá-ž]*)/iu.test(criterion));
}

export function validateRequiredUnrealAssets(assets: string[], processes: WindowsAuthoringProcessResult[], requireProduction = false): boolean {
  if (assets.length === 0) throw new Error('Required Unreal authoring did not produce a .uasset or .umap payload.');
  const authored = processes.find((process) => process.exitCode === 0 && process.authoring?.phase === 'author'
    && ['unreal-editor', 'unreal-python'].includes(process.authoring.tool));
  if (!authored) throw new Error('Required Unreal content was not created or imported through a successful editor authoring API call.');
  const verified = processes.find((process) => process.exitCode === 0 && process.authoring?.phase === 'verify'
    && ['unreal-editor', 'unreal-python'].includes(process.authoring.tool)
    && process.authoring.projectRelativePath === authored.authoring?.projectRelativePath
    && assets.every((asset) => process.authoring?.loadedPackages?.includes(asset)));
  if (!verified) throw new Error(`Required Unreal packages were not subsequently loaded by the selected project: ${assets.join(', ')}`);
  return requireProduction;
}

async function verifyUnrealPackages(root: string, evidenceRoot: string, assets: string[], authoring: NonNullable<WindowsAuthoringProcessResult['authoring']>,
  selectedUnrealExecutable: string, timeoutMs: number, signal?: AbortSignal): Promise<Omit<WindowsAuthoringProcessResult, 'leaseId' | 'sessionId'>> {
  const marker = 'FORGEMIND_PACKAGE_INSPECTION:';
  const sourceNames = authoring.sourceRelativePaths.map((path) => posix.basename(path.replaceAll('\\', '/')).toLowerCase());
  const packages = assets.map((path) => ({ path, objectPath: unrealObjectPath(path, authoring.projectRelativePath), sourceNames }));
  const projectPath = await realpath(resolve(root, authoring.projectRelativePath));
  const relativeProject = relative(root, projectPath);
  if (relativeProject === '..' || relativeProject.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) throw new Error('Selected Unreal project escapes the leased checkout.');
  const startedAt = new Date();
  const inspections: Array<{ path: string; className: string; technicalObservations: string[] }> = [];
  const stdout: string[] = []; const stderr: string[] = []; const commands: string[] = [];
  for (const [index, packageToInspect] of packages.entries()) {
    const scriptPath = resolve(evidenceRoot, `verify-saved-unreal-content-${index}.py`);
    const inspectionPath = resolve(evidenceRoot, `unreal-package-inspection-${index}.json`);
    await writeFile(scriptPath, buildUnrealPackageVerificationScript([packageToInspect], marker, inspectionPath), 'utf8');
    await rm(inspectionPath, { force: true });
    const args = buildUnrealPackageVerificationArgs(projectPath, scriptPath);
    commands.push([selectedUnrealExecutable, ...args].join(' '));
    const output = await spawnComplete(selectedUnrealExecutable, args, root, timeoutMs, signal);
    stdout.push(output.stdout); stderr.push(output.stderr);
    if (output.exitCode !== 0 || output.terminationReason) {
      const diagnostic = redactSecrets([output.stderr, output.stdout].filter(Boolean).join('\n')).slice(-8_000);
      throw new Error(`Unreal failed while loading ${packageToInspect.path} (${output.terminationReason ?? `exit ${output.exitCode ?? 'unknown'}`}): ${diagnostic || 'no diagnostic output'}`);
    }
    let parsed: unknown;
    try { parsed = JSON.parse(await readFile(inspectionPath, 'utf8')); } catch {
      throw new Error(`Unreal reported success but produced no structured inspection for ${packageToInspect.path}.`);
    }
    if (!Array.isArray(parsed) || parsed.length !== 1) throw new Error(`Unreal produced an invalid structured inspection for ${packageToInspect.path}.`);
    inspections.push(parsed[0] as { path: string; className: string; technicalObservations: string[] });
  }
  const loadedPackages = inspections.map(({ path }) => path);
  return { checkId: 'unreal-saved-content-load', command: commands.join(' && '), shell: 'system', exitCode: 0,
    stdout: stdout.join('\n').slice(-64_000), stderr: stderr.join('\n').slice(-64_000),
    startedAt: startedAt.toISOString(), completedAt: new Date().toISOString(), authoring: { tool: 'unreal-python', phase: 'verify',
      projectRelativePath: authoring.projectRelativePath, executablePath: selectedUnrealExecutable, args: [], sourceRelativePaths: [], loadedPackages, inspections } };
}

export function buildUnrealPackageVerificationScript(packages: Array<{ path: string; objectPath: string; sourceNames: string[] }>, marker: string,
  inspectionPath?: string): string {
  return [
    'import json',
    'import unreal',
    `packages = ${JSON.stringify(packages)}`,
    'failed = []',
    'inspections = []',
    'def inspect_package(package):',
    "    observations = []",
    "    if package['path'].lower().endswith('.umap'):",
    "        editor_subsystem = unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem)",
    "        loaded = editor_subsystem.get_editor_world()",
    "        current_path = loaded.get_path_name().split('.', 1)[0] if loaded else ''",
    "        if current_path != package['objectPath']:",
    "            del loaded",
    "            loaded_ok = unreal.get_editor_subsystem(unreal.LevelEditorSubsystem).load_level(package['objectPath'])",
    "            loaded = editor_subsystem.get_editor_world() if loaded_ok else None",
    "        if loaded is None:",
    "            failed.append(package['path'])",
    "            return None",
    "        non_basic_present = False",
    "        for actor in unreal.get_editor_subsystem(unreal.EditorActorSubsystem).get_all_level_actors():",
    "            class_name = actor.get_class().get_name()",
    "            actor_label = actor.get_actor_label()",
    "            if len(observations) < 50: observations.append('actor:' + actor_label + ':' + class_name)",
    "            if class_name in ['WorldSettings', 'DefaultPhysicsVolume', 'Brush']: continue",
    "            mesh_path = ''",
    "            if class_name == 'StaticMeshActor':",
    "                component = actor.get_component_by_class(unreal.StaticMeshComponent)",
    "                if component and component.static_mesh: mesh_path = component.static_mesh.get_path_name()",
    "                if component:",
    "                    try:",
    "                        for material in component.get_materials():",
    "                            if material and len(observations) < 50: observations.append('actor-material:' + actor_label + ':' + material.get_path_name())",
    "                    except Exception:",
    "                        pass",
    "            if class_name != 'StaticMeshActor' or (mesh_path and not mesh_path.startswith('/Engine/BasicShapes/')):",
    "                non_basic_present = True",
    "        if non_basic_present: observations.append('non-basic-level-actor-present')",
    "        loaded_class_name = loaded.get_class().get_name()",
    "        del loaded",
    "    else:",
    "        loaded = unreal.load_asset(package['objectPath'])",
    "        if loaded is None:",
    "            failed.append(package['path'])",
    "            return None",
    "        try:",
    "            import_data = loaded.get_editor_property('asset_import_data')",
    "            imported_names = [__import__('os').path.basename(path).lower() for path in import_data.extract_filenames()] if import_data else []",
    "            if any(name in package['sourceNames'] for name in imported_names): observations.append('asset-import-data-matches-recorded-source')",
    "        except Exception:",
    "            pass",
    "        loaded_class_name = loaded.get_class().get_name()",
    "        del loaded",
    "    observations = list(dict.fromkeys(observations))[:50]",
    "    return {'path': package['path'], 'className': loaded_class_name, 'technicalObservations': observations}",
    'for package in packages:',
    '    inspection = inspect_package(package)',
    '    if inspection is not None:',
    '        inspections.append(inspection)',
    `        print('${marker}' + json.dumps(inspection, separators=(',', ':')))`,
    inspectionPath ? `with open(${JSON.stringify(inspectionPath.replaceAll('\\', '/'))}, 'w', encoding='utf-8') as inspection_file:` : '',
    inspectionPath ? "    json.dump(inspections, inspection_file, separators=(',', ':'))" : '',
    "if failed: raise RuntimeError('Could not load saved packages: ' + ', '.join(failed))"
  ].filter(Boolean).join('\n');
}

export function buildUnrealPackageVerificationArgs(projectPath: string, scriptPath: string): string[] {
  return buildUnrealAuthoringArgs(projectPath, [`-ExecutePythonScript=${scriptPath}`], 'verify');
}

export function unrealObjectPath(assetPath: string, projectRelativePath: string): string {
  const normalizedAsset = assetPath.replaceAll('\\', '/');
  const projectDirectory = posix.dirname(projectRelativePath.replaceAll('\\', '/'));
  const contentPrefix = projectDirectory === '.' ? 'Content/' : `${projectDirectory}/Content/`;
  if (!normalizedAsset.toLowerCase().startsWith(contentPrefix.toLowerCase())) throw new Error(`Changed Unreal package is outside the selected project's Content directory: ${assetPath}`);
  return `/Game/${normalizedAsset.slice(contentPrefix.length).replace(/\.(?:uasset|umap)$/i, '')}`;
}

async function collectLfsObjects(root: string, changedPaths: string[], signal?: AbortSignal): Promise<Array<{ oid: string; sha256: string; sizeBytes: number; contentBase64: string }>> {
  const objects: Array<{ oid: string; sha256: string; sizeBytes: number; contentBase64: string }> = [];
  for (const path of changedPaths) {
    const indexed = await spawnComplete('git.exe', ['show', `:${path}`], root, 30_000, signal);
    if (indexed.exitCode !== 0) continue;
    const pointer = indexed.stdout.match(/^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\noid sha256:([a-f0-9]{64})\r?\nsize (\d+)\r?\n?$/);
    if (!pointer) continue;
    const oid = pointer[1]!; const object = await readFile(resolve(root, '.git', 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid));
    if (createHash('sha256').update(object).digest('hex') !== oid || object.length !== Number(pointer[2])) throw new Error(`Git LFS object does not match pointer: ${path}`);
    objects.push({ oid, sha256: oid, sizeBytes: object.length, contentBase64: object.toString('base64') });
  }
  return objects;
}

async function collectManagedOutputs(root: string, maxBytes: number): Promise<Array<{ path: string; sha256: string; sizeBytes: number; contentBase64: string }>> {
  const outputs: Array<{ path: string; sha256: string; sizeBytes: number; contentBase64: string }> = []; let total = 0;
  async function visit(directory: string): Promise<void> {
    for (const name of await readdir(directory)) {
      const path = resolve(directory, name); const info = await lstat(path);
      if (info.isDirectory()) await visit(path); else if (info.isFile()) {
        const content = await readFile(path); total += content.length;
        if (total > maxBytes) throw new Error('Managed authoring outputs exceed the configured artifact limit.');
        outputs.push({ path: relative(root, path).replaceAll('\\', '/'), sha256: createHash('sha256').update(content).digest('hex'),
          sizeBytes: content.length, contentBase64: content.toString('base64') });
      }
    }
  }
  await visit(root); return outputs.sort((a, b) => a.path.localeCompare(b.path));
}

type PersistentOutputReference = { path: string; sha256: string; sizeBytes: number; fileCount: number };

async function requirePersistentOutputs(packet: WindowsAuthoringPacket, root: string, receiptRoot: string): Promise<PersistentOutputReference[]> {
  const expected = packet.executionIntent?.persistentOutputPaths ?? [];
  const outputs = await collectPublishedOutputReceipts(root, receiptRoot, expected)
    ?? await collectPersistentOutputReferences(root, expected, true);
  const missing = expected.filter((path) => !outputs.some((output) => output.path === normalizeManagedRelativePath(path)));
  if (missing.length > 0) throw new Error(`Required persistent project outputs are missing: ${missing.join(', ')}`);
  return outputs;
}

async function collectPublishedOutputReceipts(
  projectDataRoot: string,
  receiptRoot: string,
  paths: string[]
): Promise<PersistentOutputReference[] | undefined> {
  if (paths.length === 0) return [];
  const canonicalProjectDataRoot = await realpath(projectDataRoot);
  const outputs: PersistentOutputReference[] = [];
  for (const configured of paths) {
    const path = normalizeManagedRelativePath(configured);
    const receiptName = `persistent-output-${createHash('sha256').update(path).digest('hex').slice(0, 16)}.json`;
    let parsed: unknown;
    try { parsed = JSON.parse(await readFile(resolve(receiptRoot, receiptName), 'utf8')); } catch { return undefined; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const receipt = parsed as Record<string, unknown>;
    if (receipt.path !== path || typeof receipt.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(receipt.sha256)
      || !Number.isSafeInteger(receipt.sizeBytes) || Number(receipt.sizeBytes) < 0
      || !Number.isSafeInteger(receipt.fileCount) || Number(receipt.fileCount) < 1) return undefined;
    const target = await realpath(resolve(canonicalProjectDataRoot, path));
    const rel = relative(canonicalProjectDataRoot, target);
    if (rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) {
      throw new Error('Published output receipt resolves outside project data.');
    }
    outputs.push({ path, sha256: receipt.sha256.toLowerCase(), sizeBytes: Number(receipt.sizeBytes), fileCount: Number(receipt.fileCount) });
  }
  return outputs;
}

async function collectExistingPersistentOutputs(packet: WindowsAuthoringPacket, root: string): Promise<PersistentOutputReference[]> {
  return collectPersistentOutputReferences(root, packet.executionIntent?.persistentOutputPaths ?? [], false);
}

async function collectPersistentOutputReferences(root: string, paths: string[], required: boolean): Promise<PersistentOutputReference[]> {
  const canonicalRoot = await realpath(root);
  const outputs: PersistentOutputReference[] = [];
  for (const configured of paths) {
    const relativePath = normalizeManagedRelativePath(configured);
    const target = resolve(canonicalRoot, relativePath);
    const rel = relative(canonicalRoot, target);
    if (rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) throw new Error('Persistent output path escapes project data.');
    let canonicalTarget: string;
    try { canonicalTarget = await realpath(target); }
    catch (error: any) {
      if (!required && error?.code === 'ENOENT') continue;
      throw error;
    }
    const canonicalRel = relative(canonicalRoot, canonicalTarget);
    if (canonicalRel === '..' || canonicalRel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) throw new Error('Persistent output resolves outside project data.');
    const files: Array<{ path: string; sizeBytes: number; sha256: string }> = [];
    const targetInfo = await lstat(canonicalTarget);
    async function visit(path: string): Promise<void> {
      const info = await lstat(path);
      if (info.isSymbolicLink()) throw new Error(`Persistent output contains a symbolic link: ${relativePath}`);
      if (info.isDirectory()) {
        for (const name of (await readdir(path)).sort()) await visit(resolve(path, name));
        return;
      }
      if (!info.isFile()) throw new Error(`Persistent output contains an unsupported filesystem entry: ${relativePath}`);
      files.push({ path: targetInfo.isFile() ? '.' : relative(canonicalTarget, path).replaceAll('\\', '/'), sizeBytes: info.size, sha256: await hashFile(path) });
    }
    await visit(canonicalTarget);
    if (files.length === 0) {
      if (required) throw new Error(`Required persistent project output is empty: ${relativePath}`);
      continue;
    }
    outputs.push({
      path: relativePath,
      sha256: createHash('sha256').update(JSON.stringify(files)).digest('hex'),
      sizeBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0),
      fileCount: files.length
    });
  }
  return outputs;
}

function normalizeManagedRelativePath(value: string): string {
  const normalized = value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (!normalized || normalized === '.' || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)
    || normalized.split('/').some((part) => !part || part === '.' || part === '..')) throw new Error('Persistent output path must be a safe non-root relative path.');
  return normalized;
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally { await handle.close(); }
  return hash.digest('hex');
}

/** Makes visual evidence available to the server-side read-only reviewer even
 * when the repository stores the image through Git LFS. */
async function copyReviewableChangedImages(root: string, outputRoot: string, changedPaths: string[]): Promise<void> {
  for (const relativePath of changedPaths.filter((path) => /\.(?:png|jpe?g)$/i.test(path))) {
    const source = resolve(root, relativePath);
    let content: Buffer;
    try { content = await readFile(source); } catch { continue; }
    const target = resolve(outputRoot, 'repository-preview', relativePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
}

export function authoringPatchOutputLimit(maxArtifactBytes: number): number {
  return Math.min(512 * 1024 * 1024, Math.max(4 * 1024 * 1024, maxArtifactBytes * 32));
}

export function authoringPatchTimeoutMs(taskTimeoutSeconds: number): number {
  return Math.min(AUTHORING_PATCH_TIMEOUT_MS, Math.max(30_000, taskTimeoutSeconds * 1_000));
}

async function spawnComplete(executable: string, args: string[], cwd: string, timeoutMs: number, signal?: AbortSignal, maxOutputBytes = 1_000_000) {
  return await runBoundedProcess(executable, args, { cwd, timeoutMs, signal, maxOutputBytes });
}

async function spawnWithInput(executable: string, args: string[], cwd: string, input: string | Buffer, signal?: AbortSignal) {
  return await runBoundedProcess(executable, args, { cwd, input, timeoutMs: 300_000, signal, maxOutputBytes: 1_000_000 });
}

async function gitTree(root: string, signal?: AbortSignal): Promise<string> {
  const staged = await spawnComplete('git.exe', ['add', '-A'], root, 30_000, signal);
  if (staged.exitCode !== 0 || staged.terminationReason) {
    throw new Error(`Could not stage result tree: ${boundedProcessFailure(staged)}`);
  }
  const result = await spawnComplete('git.exe', ['write-tree'], root, 30_000, signal);
  if (result.exitCode !== 0 || result.terminationReason || !/^[a-f0-9]{40}$/i.test(result.stdout.trim())) {
    throw new Error(`Could not inspect result tree: ${boundedProcessFailure(result)}`);
  }
  return result.stdout.trim();
}

function boundedProcessFailure(result: Awaited<ReturnType<typeof spawnComplete>>): string {
  const diagnostic = result.stderr.trim() || result.stdout.trim();
  if (diagnostic) return diagnostic;
  if (result.terminationReason) return `process was ${result.terminationReason}`;
  return `process exited with code ${result.exitCode ?? 'unknown'}`;
}

async function removeAbandonedGitIndexLock(root: string): Promise<void> {
  const gitDirectory = await spawnComplete('git.exe', ['rev-parse', '--git-dir'], root, 30_000);
  if (gitDirectory.exitCode !== 0) return;
  const directory = gitDirectory.stdout.trim();
  if (!directory) return;
  const lockPath = resolve(root, directory, 'index.lock');
  let lock;
  try { lock = await lstat(lockPath); } catch { return; }
  // A recent lock may belong to another process. Older locks can only be
  // remnants of a terminated runner because recovery happens before any
  // provider or authoring process is started for this lease.
  if (Date.now() - lock.mtimeMs >= 120_000) await rm(lockPath, { force: true });
}

/** Result metadata must describe the same canonical blobs which `git
 * write-tree` and the binary patch authenticate. Reading the Windows working
 * tree here is incorrect because checkout conversion may expose CRLF while
 * the index contains LF. */
export async function collectIndexedTree(root: string, paths: string[], signal?: AbortSignal,
  gitExecutable = 'git.exe'): Promise<AuthoringTreeEntry[]> {
  if (paths.length === 0) return [];
  const listed = await spawnComplete(gitExecutable, ['ls-files', '--stage', '-z', '--', ...paths], root, 30_000, signal,
    Math.max(1_000_000, paths.length * 512));
  if (listed.exitCode !== 0 || listed.terminationReason) {
    throw new Error(`Could not inspect indexed result entries: ${boundedProcessFailure(listed)}`);
  }
  const entries: AuthoringTreeEntry[] = [];
  for (const record of listed.stdout.split('\0').filter(Boolean)) {
    const match = /^(\d{6}) ([a-f0-9]+) 0\t([\s\S]+)$/i.exec(record);
    if (!match) throw new Error('Could not parse an indexed result entry.');
    const [, mode, objectId, rawPath] = match;
    // A Gitlink is a directory in the checkout, so it was never part of the
    // file payload manifest and has no blob content to hash here.
    if (mode === '160000') continue;
    const inspected = await inspectIndexedBlob(root, objectId!, signal, gitExecutable);
    entries.push({ path: rawPath!.replaceAll('\\', '/'), kind: mode === '120000' ? 'symlink' : 'file',
      sha256: inspected.sha256, sizeBytes: inspected.sizeBytes, binary: inspected.binary, mode: mode! });
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

async function inspectIndexedBlob(root: string, objectId: string, signal?: AbortSignal,
  gitExecutable = 'git.exe'): Promise<{ sha256: string; sizeBytes: number; binary: boolean }> {
  return await new Promise((resolveResult, reject) => {
    const child = spawn(gitExecutable, ['cat-file', 'blob', objectId], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    const hash = createHash('sha256'); let sizeBytes = 0; let binary = false; let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { hash.update(chunk); sizeBytes += chunk.length; if (!binary && chunk.includes(0)) binary = true; });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    const abort = () => child.kill(); signal?.addEventListener('abort', abort, { once: true });
    child.once('error', reject);
    child.once('close', (code) => {
      signal?.removeEventListener('abort', abort);
      if (code !== 0) { reject(new Error(`Could not read indexed result blob ${objectId}: ${stderr.trim() || `exit ${code}`}`)); return; }
      resolveResult({ sha256: hash.digest('hex'), sizeBytes, binary });
    });
  });
}
