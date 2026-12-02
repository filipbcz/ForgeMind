import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Prisma, type PrismaClient } from '@prisma/client';
import { Client as PostgreSqlClient, type QueryArrayConfig } from 'pg';
import { canonicalizeWorkerProbeEvidence, deferLegacyWindowsExecutionPacket, isWindowsAuthoringPacket, isWindowsAuthoringResult, isWindowsExecutionPacket, isWindowsExecutionResult, reconcileRealEngineEvidence, WINDOWS_AUTHORING_BLOB_CHUNK_BYTES, WINDOWS_DEVICE_OFFLINE_AFTER_MS } from '@forgemind/core';
import type {
  WorkerCapability, WorkerProbeEvidence, WindowsExecutionJob, WindowsExecutionLease,
  WindowsAuthoringPacket, WindowsCapabilityWaitReason, WindowsExecutionPacket, WindowsExecutionResult, WindowsJobPacket, WindowsJobResult, WindowsPendingPhase
} from '@forgemind/core';
import type { WindowsEvidenceUpload, WindowsWorkerOperationsReadModel } from '@forgemind/core';
import type { WindowsAuthoringProgress } from '@forgemind/core';

type TransactionClient = Omit<PrismaClient, '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'>;

function hasExactRequiredToolchain(real: import('@forgemind/core').RealEngineEvidence): boolean {
  const required = real.settings.requiredToolVersions;
  if (!required || typeof required !== 'object' || Array.isArray(required)) return false;
  const entries = Object.entries(required);
  return entries.length > 0 && entries.every(([tool, version]) => typeof version === 'string'
    && real.toolVersions.some((observed) => observed.tool === tool && observed.version === version));
}

function qualificationEvidenceIdentity(projectId: string, real: import('@forgemind/core').RealEngineEvidence): string {
  const tools = [...real.toolVersions].map(({ tool, version, driverVersion }) => ({ tool, version, driverVersion: driverVersion ?? '' }))
    .sort((left, right) => `${left.tool}:${left.version}:${left.driverVersion}`.localeCompare(`${right.tool}:${right.version}:${right.driverVersion}`));
  return JSON.stringify({ projectId, buildId: real.buildId, resultTreeSha: real.resultTreeSha,
    flyingCommitSha: real.settings.flyingCommitSha, tools });
}

function hasReadableRealArtifacts(packet: any, real: import('@forgemind/core').RealEngineEvidence): boolean {
  if (real.artifacts.length === 0) return false;
  const uploaded = packet.evidenceUpload?.artifacts as Array<{ sha256: string; sizeBytes: number; contentBase64: string }> | undefined;
  if (uploaded) return real.artifacts.every((artifact) => uploaded.some((candidate) => {
    const content = Buffer.from(candidate.contentBase64, 'base64');
    return candidate.sha256.toLowerCase() === artifact.sha256.toLowerCase() && candidate.sizeBytes === artifact.sizeBytes
      && content.length === candidate.sizeBytes && createHash('sha256').update(content).digest('hex') === candidate.sha256.toLowerCase();
  }));
  const result = packet.authoringResult;
  const readablePayload = (entry: any, sha256: string, sizeBytes: number) => {
    if (entry?.sha256 !== sha256 || entry?.sizeBytes !== sizeBytes) return false;
    if (entry.blobSha256 === sha256 && entry.contentBase64 === undefined) return true;
    if (typeof entry.contentBase64 !== 'string') return false;
    const content = Buffer.from(entry.contentBase64, 'base64');
    return content.length === sizeBytes && createHash('sha256').update(content).digest('hex') === sha256.toLowerCase();
  };
  return real.artifacts.every((artifact: { relativePath: string; sha256: string; sizeBytes: number }) => {
    if (result?.resultBundle?.outputs?.some((entry: any) => entry.path === artifact.relativePath
      && readablePayload(entry, artifact.sha256, artifact.sizeBytes))) return true;
    const tree = result?.tree?.find((entry: any) => entry.path === artifact.relativePath && entry.sha256 === artifact.sha256
      && entry.sizeBytes === artifact.sizeBytes);
    if (!tree) return false;
    if (!tree.binary) return typeof result.patch === 'string';
    return result.resultBundle?.lfsObjects?.some((entry: any) => readablePayload(entry, artifact.sha256, artifact.sizeBytes));
  });
}

export interface RegisterWorkerDeviceInput {
  id: string;
  runnerVersion: string;
  displayName: string;
  capabilities: WorkerCapability[];
  probeEvidence: WorkerProbeEvidence[];
  metadata?: Prisma.InputJsonValue;
}

export interface EnqueueWindowsExecutionInput {
  id?: string;
  projectId: string;
  taskId: string;
  runId: string;
  requiredCapabilities: string[];
  packet: WindowsExecutionPacket;
  pendingPhase?: WindowsPendingPhase;
}

export interface EnqueueWindowsAuthoringInput extends Omit<EnqueueWindowsExecutionInput, 'packet'> {
  packet: WindowsAuthoringPacket;
  priorPatch?: Buffer;
}

export function hasSameWindowsAuthoringScope(previous: WindowsAuthoringPacket, request: WindowsAuthoringPacket): boolean {
  return previous.projectId === request.projectId && previous.taskId === request.taskId
    && previous.repository === request.repository && previous.baseCommitSha === request.baseCommitSha
    && previous.step.prompt === request.step.prompt
    && previous.step.previousValidationError === request.step.previousValidationError
    && isDeepStrictEqual(previous.step.previousReviewBlockers, request.step.previousReviewBlockers)
    && isDeepStrictEqual(previous.step.acceptanceCriteria, request.step.acceptanceCriteria)
    && isDeepStrictEqual(previous.executionIntent, request.executionIntent)
    && isDeepStrictEqual(previous.artifactExpectations, request.artifactExpectations)
    && isDeepStrictEqual(previous.contentPolicy, request.contentPolicy);
}

export interface ClaimedWindowsExecution {
  job: WindowsExecutionJob;
  lease: WindowsExecutionLease;
}

export interface WindowsRunnerControlState {
  deviceStatus: string;
  sessionStatus: string;
  leaseStatus?: string;
  jobStatus?: string;
}

export interface SubmittedWindowsResult {
  accepted: boolean;
  packet?: WindowsJobPacket;
}

export interface WindowsAuthoringBlobChunkInput {
  jobId: string; leaseId: string; sessionId: string; nonce: string; inputHash: string;
  sha256: string; sizeBytes: number; chunkIndex: number; totalChunks: number; contentBase64: string;
}

export interface WindowsAuthoringBlobCompleteInput {
  jobId: string; leaseId: string; sessionId: string; nonce: string; inputHash: string;
  sha256: string; sizeBytes: number; totalChunks: number;
}

const asJson = (value: unknown): Prisma.InputJsonValue => value as Prisma.InputJsonValue;
const sameCapabilitySet = (left: string[], right: string[]): boolean => left.length === right.length
  && new Set(left).size === left.length && new Set(right).size === right.length
  && left.every((capability) => right.includes(capability));
const PROBE_MAX_AGE_MS = 5 * 60_000;
const LARGE_FLYING_FREE_BYTES = 100 * 1024 ** 3;

function verifiedCapabilities(input: RegisterWorkerDeviceInput, now = new Date()): WorkerCapability[] {
  return input.capabilities.filter((capability) => input.probeEvidence.some((evidence) => {
    if (evidence.status !== 'supported' || evidence.provenance !== 'local-probe' || JSON.stringify(evidence.capability) !== JSON.stringify(capability)) return false;
    const age = now.getTime() - Date.parse(evidence.probedAt);
    if (!Number.isFinite(age) || age < -60_000 || age > PROBE_MAX_AGE_MS || !/^[a-f0-9]{64}$/i.test(evidence.evidenceHash)) return false;
    const canonical = canonicalizeWorkerProbeEvidence(evidence);
    return createHash('sha256').update(canonical).digest('hex') === evidence.evidenceHash;
  }));
}

// Registration accepts only fresh, hash-verified probe evidence. Once a manual
// session is live, its heartbeats—not the original probe timestamp—bound how
// long that verified capability set may be used.
function capabilitySatisfies(device: { capabilities: WorkerCapability[]; probeEvidence: WorkerProbeEvidence[] }, key: string): boolean {
  if (key === 'disk-free-100gb') {
    const disk = device.capabilities.find((item) => item.key === 'disk-capacity');
    const evidence = device.probeEvidence.find((item) => item.status === 'supported' && item.provenance === 'local-probe' && JSON.stringify(item.capability) === JSON.stringify(disk));
    return Boolean(evidence) && typeof disk?.metadata?.freeBytes === 'number' && disk.metadata.freeBytes >= LARGE_FLYING_FREE_BYTES;
  }
  const advertised = device.capabilities.find((item) => item.key === key);
  if (!advertised) return false;
  const evidence = device.probeEvidence.find((item) => item.status === 'supported' && item.provenance === 'local-probe' && JSON.stringify(item.capability) === JSON.stringify(advertised));
  return Boolean(evidence);
}

/** Persistence boundary for the manually activated Windows validation executor. */
export class WindowsWorkerRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async registerDevice(input: RegisterWorkerDeviceInput): Promise<void> {
    const capabilities = verifiedCapabilities(input);
    await this.prisma.workerDevice.upsert({
      where: { id: input.id },
      create: {
        id: input.id, platform: 'windows', runnerVersion: input.runnerVersion, displayName: input.displayName,
        status: 'offline', capabilities: asJson(capabilities), probeEvidence: asJson(input.probeEvidence),
        metadata: input.metadata ?? {}
      },
      update: {
        runnerVersion: input.runnerVersion, displayName: input.displayName, capabilities: asJson(capabilities),
        probeEvidence: asJson(input.probeEvidence), metadata: input.metadata ?? {}
      }
    });
  }

  async getControlState(deviceId: string, sessionId: string, leaseId?: string): Promise<WindowsRunnerControlState | undefined> {
    const session = await this.prisma.workerSession.findFirst({
      where: { id: sessionId, deviceId },
      include: { device: true }
    });
    if (!session) return undefined;
    const lease = leaseId ? await this.prisma.windowsExecutionLease.findFirst({
      where: { id: leaseId, sessionId, deviceId }, include: { job: true }
    }) : undefined;
    return {
      deviceStatus: session.device.status,
      sessionStatus: session.status,
      leaseStatus: lease?.status,
      jobStatus: lease?.job.status
    };
  }

  async startManualSession(deviceId: string, expiresAt: Date, authorizedProjectIds: string[]): Promise<string> {
    if (expiresAt.getTime() <= Date.now()) throw new Error('Worker session expiry must be in the future.');
    if (authorizedProjectIds.length === 0 || new Set(authorizedProjectIds).size !== authorizedProjectIds.length) throw new Error('At least one unique authorized project is required.');
    await this.recoverExpired();
    return this.prisma.$transaction(async (tx) => {
      const devices = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "worker_devices" WHERE "id" = ${deviceId} AND "status" <> 'revoked' FOR UPDATE`;
      if (devices.length !== 1) throw new Error('Worker device is missing or revoked.');
      const projects = await tx.project.count({ where: { id: { in: authorizedProjectIds } } });
      if (projects !== authorizedProjectIds.length) throw new Error('One or more authorized projects do not exist.');
      const previousSessions = await tx.workerSession.findMany({ where: { deviceId, status: { in: ['active', 'draining'] } }, select: { id: true } });
      const previousSessionIds = previousSessions.map(({ id }) => id);
      const previousLeases = await tx.windowsExecutionLease.findMany({ where: { sessionId: { in: previousSessionIds }, status: 'active' }, select: { jobId: true } });
      if (previousLeases.length > 0) throw new Error('The device still owns an active process; stop it and wait for cancellation reconciliation before starting another session.');
      const previousJobIds = previousLeases.map(({ jobId }) => jobId);
      const now = new Date();
      await tx.workerSession.updateMany({ where: { id: { in: previousSessionIds } }, data: { status: 'expired', endedAt: now } });
      await tx.windowsExecutionLease.updateMany({ where: { sessionId: { in: previousSessionIds }, status: 'active' }, data: { status: 'expired', releasedAt: now } });
      await tx.windowsExecutionJob.updateMany({ where: { id: { in: previousJobIds }, status: { in: ['leased', 'running'] } }, data: { status: 'queued' } });
      const session = await tx.workerSession.create({ data: { deviceId, expiresAt, authorizedProjectIds: asJson(authorizedProjectIds) } });
      await tx.workerDevice.update({ where: { id: deviceId }, data: { status: 'idle', lastHeartbeatAt: new Date() } });
      return session.id;
    });
  }

  async enqueue(input: EnqueueWindowsExecutionInput): Promise<string> {
    const id = input.id ?? randomUUID();
    if (input.packet.jobId !== id || input.packet.taskId !== input.taskId || input.packet.projectId !== input.projectId
      || input.packet.runId !== input.runId || !sameCapabilitySet(input.packet.requiredCapabilities, input.requiredCapabilities)
      || !isWindowsExecutionPacket(input.packet)) {
      throw new Error('Windows execution enqueue identity is invalid.');
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.windowsExecutionJob.create({ data: {
        id, projectId: input.projectId, taskId: input.taskId, runId: input.runId,
        requiredCapabilities: asJson(input.requiredCapabilities), packet: asJson(input.packet), pendingPhase: input.pendingPhase ?? 'validate'
      } });
    });
    return id;
  }

  async enqueueAuthoring(input: EnqueueWindowsAuthoringInput): Promise<string> {
    const id = input.id ?? randomUUID();
    if (input.packet.jobId !== id || input.packet.taskId !== input.taskId || input.packet.projectId !== input.projectId
      || input.packet.runId !== input.runId || !sameCapabilitySet(input.packet.requiredCapabilities, input.requiredCapabilities)
      || !isWindowsAuthoringPacket(input.packet)) throw new Error('Windows authoring enqueue identity is invalid.');
    const data = { id, projectId: input.projectId, taskId: input.taskId, runId: input.runId,
      requiredCapabilities: asJson(input.requiredCapabilities), packet: asJson(input.packet), pendingPhase: input.pendingPhase ?? 'author' };
    const ref = input.packet.step.priorPatchRef;
    const patch = input.priorPatch;
    if (!ref && !patch) {
      await this.prisma.windowsExecutionJob.create({ data, select: { id: true } });
      return id;
    }
    if (!ref || !patch || patch.length !== ref.sizeBytes || createHash('sha256').update(patch).digest('hex') !== ref.sha256) {
      throw new Error('Windows authoring input patch does not match its reference.');
    }
    // Publish the job atomically with all input chunks. No claim may observe
    // an incomplete patch, and neither Prisma request nor response is large.
    await this.prisma.$transaction(async (tx) => {
      await tx.windowsExecutionJob.create({ data, select: { id: true } });
      for (let offset = 0, index = 0; offset < patch.length; offset += WINDOWS_AUTHORING_BLOB_CHUNK_BYTES, index += 1) {
        await tx.$executeRaw`INSERT INTO "windows_authoring_input_chunks" ("job_id", "chunk_index", "content")
          VALUES (${id}, ${index}::integer, ${patch.subarray(offset, offset + WINDOWS_AUTHORING_BLOB_CHUNK_BYTES)})`;
      }
    }, { timeout: 300_000 });
    return id;
  }

  async readAuthoringInputChunk(deviceId: string, input: { jobId: string; leaseId: string; sessionId: string;
    sha256: string; chunkIndex: number }): Promise<Buffer | undefined> {
    const rows = await this.prisma.$queryRaw<Array<{ content: Uint8Array }>>`
      SELECT c."content" FROM "windows_authoring_input_chunks" c
      JOIN "windows_execution_jobs" j ON j."id" = c."job_id"
      JOIN "windows_execution_leases" l ON l."job_id" = j."id"
      JOIN "worker_sessions" s ON s."id" = l."session_id" AND s."device_id" = l."device_id"
      WHERE c."job_id" = ${input.jobId} AND c."chunk_index" = ${input.chunkIndex}::integer
        AND j."status" IN ('leased','running') AND j."packet" #>> '{step,priorPatchRef,sha256}' = ${input.sha256}
        AND l."id" = ${input.leaseId} AND l."session_id" = ${input.sessionId} AND l."device_id" = ${deviceId}
        AND l."status" = 'active' AND l."expires_at" > CURRENT_TIMESTAMP
        AND s."status" IN ('active','draining') AND s."expires_at" > CURRENT_TIMESTAMP
    `;
    return rows[0] ? Buffer.from(rows[0].content) : undefined;
  }

  /** Reuses completed native work when only server-side reconciliation or
   * delivery failed. This avoids another AI turn, Unreal pass, and artifact
   * upload for the same semantic task result. */
  async findReusableAuthoringResult(request: WindowsAuthoringPacket, options: {
    verifyMaterialized?: (result: import('@forgemind/core').WindowsAuthoringResult) => Promise<boolean>;
  } = {}): Promise<import('@forgemind/core').WindowsAuthoringResult | undefined> {
    // Project the large prior patch out inside PostgreSQL. Loading several
    // 100+ MB JSON packets through Prisma can multiply memory use enough to
    // exhaust a small production host before tree verification even starts.
    // Keep the prior patch's digest so an omitted string cannot be mistaken
    // for an empty patch. Modern results already store their output by hash.
    const jobs = await this.prisma.$queryRaw<Array<{ packet: Prisma.JsonValue; priorPatchSha: string }>>(Prisma.sql`
      SELECT packet #- '{step,priorPatch}' AS packet,
        COALESCE(packet #>> '{step,priorPatchRef,sha256}',
          encode(sha256(convert_to(COALESCE(packet #>> '{step,priorPatch}', ''), 'UTF8')), 'hex')) AS "priorPatchSha"
      FROM "windows_execution_jobs"
      WHERE "project_id" = ${request.projectId}
        AND "task_id" = ${request.taskId}
        AND status = 'succeeded'
        AND "pending_phase" = 'author'
      ORDER BY "updated_at" DESC
      LIMIT 10
    `);
    const currentPatchSha = request.step.priorPatchRef?.sha256
      ?? createHash('sha256').update(request.step.priorPatch ?? '', 'utf8').digest('hex');
    for (const job of jobs) {
      if (!isWindowsAuthoringPacket(job.packet)) continue;
      const previous = job.packet as WindowsAuthoringPacket & { authoringResult?: import('@forgemind/core').WindowsAuthoringResult };
      const result = previous.authoringResult;
      if (!isWindowsAuthoringResult(result) || result.status !== 'succeeded' || !hasSameWindowsAuthoringScope(previous, request)) continue;
      if (currentPatchSha === job.priorPatchSha || currentPatchSha === result.resultBundle.sha256.toLowerCase()) return result;
      // Git can serialize two patches for the same staged tree differently
      // (notably after legacy Windows CRLF canonicalization). Reuse is still
      // safe when the caller proves that its current index is the authenticated
      // result tree. A merely similar prompt or patch is never enough.
      if (options.verifyMaterialized && await options.verifyMaterialized(result)) return result;
    }
    return undefined;
  }

  /** Waits for the lease result without imposing a workflow retry or duration
   * limit. Cancellation remains controlled by the owning task run. */
  async waitForAuthoringResult(jobId: string, signal?: AbortSignal): Promise<import('@forgemind/core').WindowsAuthoringResult> {
    while (!signal?.aborted) {
      const job = await this.prisma.windowsExecutionJob.findUnique({ where: { id: jobId }, select: { status: true, packet: true } });
      if (!job) throw new Error('Windows authoring job was not found.');
      const packet = job.packet as unknown as WindowsAuthoringPacket & { authoringResult?: import('@forgemind/core').WindowsAuthoringResult };
      if (packet.authoringResult && isWindowsAuthoringResult(packet.authoringResult)) {
        // Keep content-addressed payloads as references here. The worker reads
        // each required blob as binary data on demand, avoiding a large
        // Buffer -> base64 string -> Buffer -> UTF-8 string amplification.
        return packet.authoringResult;
      }
      if (job.status === 'cancelled') throw new Error('Windows authoring job cancelled.');
      if (job.status === 'expired') {
        // Expiry is an infrastructure interruption, not a task result. Legacy
        // expired rows are made claimable again while their owning task waits.
        await this.prisma.windowsExecutionJob.updateMany({ where: { id: jobId, status: 'expired' }, data: { status: 'queued' } });
        continue;
      }
      await new Promise<void>((resolve) => { const timer = setTimeout(resolve, 1_000); signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });
    }
    throw new Error('Windows authoring was cancelled.');
  }

  async readAuthoringBlob(jobId: string, sha256: string): Promise<Buffer | undefined> {
    const identity = { jobId, sha256: sha256.toLowerCase() };
    const metadata = await this.prisma.windowsAuthoringBlob.findUnique({
      where: { jobId_sha256: identity }, select: { sizeBytes: true }
    });
    if (!metadata) return undefined;
    const sizeBytes = Number(metadata.sizeBytes);
    const databaseUrl = process.env.DATABASE_URL;
    if (databaseUrl && sizeBytes >= 8 * 1024 * 1024) {
      // Prisma transports Bytes through its JSON protocol, which amplifies a
      // 100+ MB Unreal patch to roughly a gigabyte of transient allocations on
      // ARM. PostgreSQL's binary result format returns the bytea payload as one
      // Buffer without the base64/string copies.
      const client = new PostgreSqlClient({ connectionString: databaseUrl, application_name: 'forgemind-authoring-blob-reader' });
      try {
        await client.connect();
        const config = {
          text: 'SELECT content FROM windows_authoring_blobs WHERE job_id = $1 AND sha256 = $2',
          values: [identity.jobId, identity.sha256], rowMode: 'array', binary: true
        } as unknown as QueryArrayConfig<[string, string]>;
        const query = await client.query<[Buffer], [string, string]>(config);
        const content = query.rows[0]?.[0];
        if (content === undefined) return undefined;
        return Buffer.isBuffer(content) ? content : Buffer.from(content);
      } finally {
        await client.end();
      }
    }
    const blob = await this.prisma.windowsAuthoringBlob.findUnique({
      where: { jobId_sha256: { jobId, sha256: sha256.toLowerCase() } },
      select: { content: true }
    });
    return blob ? (Buffer.isBuffer(blob.content) ? blob.content : Buffer.from(blob.content)) : undefined;
  }

  async uploadAuthoringBlobChunk(deviceId: string, input: WindowsAuthoringBlobChunkInput): Promise<'accepted' | 'duplicate' | 'conflict'> {
    const content = Buffer.from(input.contentBase64, 'base64');
    if (content.length > WINDOWS_AUTHORING_BLOB_CHUNK_BYTES || content.length !== input.sizeBytes
      || input.chunkIndex < 0 || input.chunkIndex >= input.totalChunks || input.totalChunks <= 0) return 'conflict';
    return this.prisma.$transaction(async (tx) => {
      const lease = await tx.windowsExecutionLease.findFirst({ where: { id: input.leaseId, jobId: input.jobId, sessionId: input.sessionId,
        deviceId, nonce: input.nonce, status: 'active' }, include: { job: true } });
      if (!lease || !isWindowsAuthoringPacket(lease.job.packet) || lease.job.packet.inputHash !== input.inputHash) return 'conflict';
      const completed = await tx.windowsAuthoringBlob.findUnique({ where: { jobId_sha256: { jobId: input.jobId, sha256: input.sha256 } } });
      if (completed) return 'duplicate';
      const existing = await tx.windowsAuthoringBlobChunk.findUnique({ where: { jobId_sha256_chunkIndex: {
        jobId: input.jobId, sha256: input.sha256, chunkIndex: input.chunkIndex } } });
      if (existing) return existing.totalChunks === input.totalChunks && existing.sizeBytes === input.sizeBytes
        && Buffer.from(existing.content).equals(content) ? 'duplicate' : 'conflict';
      await tx.windowsAuthoringBlobChunk.create({ data: { jobId: input.jobId, sha256: input.sha256, chunkIndex: input.chunkIndex,
        totalChunks: input.totalChunks, sizeBytes: input.sizeBytes, content } });
      return 'accepted';
    });
  }

  async completeAuthoringBlob(deviceId: string, input: WindowsAuthoringBlobCompleteInput): Promise<'accepted' | 'duplicate' | 'conflict'> {
    // Completion must remain idempotent after the source chunks are deleted.
    // A large blob can commit successfully while its HTTP response is lost or
    // times out, in which case the runner repeats this exact request.
    const completed = await this.prisma.windowsAuthoringBlob.findUnique({
      where: { jobId_sha256: { jobId: input.jobId, sha256: input.sha256 } },
      select: { sizeBytes: true }
    });
    if (completed) return Number(completed.sizeBytes) === input.sizeBytes ? 'duplicate' : 'conflict';

    // Keep large authoring payloads inside PostgreSQL. Loading all chunks via
    // Prisma, concatenating them in Node and then serializing the resulting
    // Buffer back through the query engine creates several full-size copies.
    // A 136 MB Unreal result was enough to exhaust the Raspberry Pi API
    // container. This single statement validates, hashes, stores and removes
    // the chunks atomically without returning the payload to Node.
    const sha256 = input.sha256.toLowerCase();
    const [outcome] = await this.prisma.$queryRaw<Array<{ inserted: boolean; completed: boolean }>>(Prisma.sql`
      WITH valid_lease AS (
        SELECT 1
        FROM "windows_execution_leases" l
        JOIN "windows_execution_jobs" j ON j."id" = l."job_id"
        WHERE l."id" = ${input.leaseId}
          AND l."job_id" = ${input.jobId}
          AND l."session_id" = ${input.sessionId}
          AND l."device_id" = ${deviceId}
          AND l."nonce" = ${input.nonce}
          AND l."status" = 'active'
          AND j."packet"->>'kind' = 'authoring'
          AND j."packet"->>'inputHash' = ${input.inputHash}
      ), assembled AS (
        SELECT count(*)::integer AS "chunkCount",
          min(c."chunk_index") AS "minIndex",
          max(c."chunk_index") AS "maxIndex",
          coalesce(sum(c."size_bytes"), 0)::bigint AS "totalSize",
          bool_and(c."total_chunks" = ${input.totalChunks}) AS "matchingTotal",
          string_agg(c."content", ''::bytea ORDER BY c."chunk_index") AS "content"
        FROM "windows_authoring_blob_chunks" c
        CROSS JOIN valid_lease
        WHERE c."job_id" = ${input.jobId} AND c."sha256" = ${sha256}
      ), inserted AS (
        INSERT INTO "windows_authoring_blobs" ("job_id", "sha256", "size_bytes", "content", "created_at")
        SELECT ${input.jobId}, ${sha256}, ${BigInt(input.sizeBytes)}, a."content", now()
        FROM assembled a
        WHERE a."chunkCount" = ${input.totalChunks}
          AND a."minIndex" = 0
          AND a."maxIndex" = ${input.totalChunks - 1}
          AND a."totalSize" = ${BigInt(input.sizeBytes)}
          AND a."matchingTotal" = true
          AND octet_length(a."content") = ${input.sizeBytes}
          AND encode(public.digest(a."content", 'sha256'), 'hex') = ${sha256}
        ON CONFLICT ("job_id", "sha256") DO NOTHING
        RETURNING "size_bytes"
      ), valid_blob AS (
        SELECT "size_bytes", true AS "inserted" FROM inserted
        UNION ALL
        SELECT b."size_bytes", false AS "inserted"
        FROM "windows_authoring_blobs" b
        WHERE b."job_id" = ${input.jobId} AND b."sha256" = ${sha256}
          AND NOT EXISTS (SELECT 1 FROM inserted)
      ), deleted AS (
        DELETE FROM "windows_authoring_blob_chunks" c
        USING valid_blob b
        WHERE c."job_id" = ${input.jobId} AND c."sha256" = ${sha256}
          AND b."size_bytes" = ${BigInt(input.sizeBytes)}
        RETURNING 1
      )
      SELECT coalesce(bool_or(v."inserted"), false) AS "inserted",
        coalesce(bool_or(v."size_bytes" = ${BigInt(input.sizeBytes)}), false) AS "completed"
      FROM valid_blob v
      CROSS JOIN (SELECT count(*) FROM deleted) cleanup
    `);
    return outcome?.inserted ? 'accepted' : outcome?.completed ? 'duplicate' : 'conflict';
  }

  async uploadEvidence(deviceId: string, upload: WindowsEvidenceUpload): Promise<'accepted' | 'duplicate' | 'conflict'> {
    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT j."id" FROM "windows_execution_jobs" j
        JOIN "windows_execution_leases" l ON l."job_id" = j."id"
        WHERE j."id" = ${upload.jobId} AND l."id" = ${upload.leaseId} AND l."device_id" = ${deviceId} AND l."status" = 'active'
        FOR UPDATE OF j, l`;
      if (locked.length !== 1) return 'conflict';
      const lease = await tx.windowsExecutionLease.findFirst({ where: { id: upload.leaseId, jobId: upload.jobId, deviceId, status: 'active' }, include: { job: true } });
      if (!lease || !isWindowsExecutionPacket(lease.job.packet)) return 'conflict';
      const packet = lease.job.packet;
      if (packet.inputHash !== upload.inputHash || packet.commitSha !== upload.commitSha) return 'conflict';
      if (!reconcileRealEngineEvidence(packet.realEngineEvidence, upload.realEngineEvidence, {
        projectId: packet.projectId, taskId: packet.taskId, runId: packet.runId, inputHash: packet.inputHash, resultTreeSha: packet.commitSha
      })) return 'conflict';
      const existing = (packet as unknown as { evidenceUpload?: WindowsEvidenceUpload }).evidenceUpload;
      if (existing) return JSON.stringify(existing) === JSON.stringify(upload) ? 'duplicate' : 'conflict';
      const packetWithEvidence = Object.assign({}, packet as WindowsExecutionPacket, { evidenceUpload: upload });
      await tx.windowsExecutionJob.update({ where: { id: upload.jobId }, data: { packet: asJson(packetWithEvidence) } });
      return 'accepted';
    });
  }

  async readOperations(projectId?: string, now = new Date()): Promise<WindowsWorkerOperationsReadModel> {
    const [devices, jobRows] = await Promise.all([
      this.prisma.workerDevice.findMany({ include: { sessions: { include: { leases: { where: { status: 'active' }, select: { jobId: true }, take: 1 } }, orderBy: { startedAt: 'desc' }, take: 5 } }, orderBy: { displayName: 'asc' } }),
      this.prisma.windowsExecutionJob.findMany({ where: projectId ? { projectId } : undefined, omit: { packet: true },
        include: { leases: { where: { status: 'active' }, take: 1 } }, orderBy: { createdAt: 'desc' }, take: 100 })
    ]);
    // Phase and lease metadata suffice for nonterminal authoring jobs. Only
    // evidence-bearing records need their packet, and the original authoring
    // input never belongs in the operations feed.
    const packetIds = jobRows.filter((job) => job.pendingPhase !== 'author' || job.status === 'succeeded').map(({ id }) => id);
    const packetRows = packetIds.length ? await this.prisma.$queryRaw<Array<{ id: string; packet: Prisma.JsonValue }>>`
      SELECT "id", "packet" - 'step' AS packet FROM "windows_execution_jobs" WHERE "id" IN (${Prisma.join(packetIds)})
    ` : [];
    const packets = new Map(packetRows.map(({ id, packet }) => [id, packet]));
    const jobs = jobRows.map((job) => ({ ...job, packet: packets.get(job.id) ?? { kind: job.pendingPhase === 'author' ? 'authoring' : 'validation' } }));
    const heartbeatCutoff = now.getTime() - WINDOWS_DEVICE_OFFLINE_AFTER_MS;
    const mappedDevices = devices.map((device) => ({ schemaVersion: 1 as const, id: device.id, platform: 'windows' as const, runnerVersion: device.runnerVersion,
      displayName: device.displayName, status: device.status !== 'revoked' && (!device.lastHeartbeatAt || device.lastHeartbeatAt.getTime() < heartbeatCutoff) ? 'offline' as const : device.status,
      capabilities: device.capabilities as unknown as WorkerCapability[],
      probeEvidence: device.probeEvidence as unknown as WorkerProbeEvidence[],
      lastHeartbeatAt: device.lastHeartbeatAt?.toISOString(), sessions: device.sessions.map((session) => ({ schemaVersion: 1 as const, id: session.id,
        deviceId: session.deviceId, status: ['active', 'draining'].includes(session.status)
          && (session.expiresAt.getTime() <= now.getTime() || session.lastHeartbeatAt.getTime() < heartbeatCutoff) ? 'expired' as const : session.status, startedAt: session.startedAt.toISOString(), expiresAt: session.expiresAt.toISOString(),
        lastHeartbeatAt: session.lastHeartbeatAt.toISOString(), endedAt: session.endedAt?.toISOString(), selectedProjectIds: session.authorizedProjectIds as string[],
        currentJobId: session.leases?.[0]?.jobId })) }));
    const evidence = jobs.flatMap((job) => { const packet = job.packet as unknown as WindowsExecutionPacket & { evidenceUpload?: WindowsEvidenceUpload };
      return packet.evidenceUpload ? [{ jobId: job.id, projectId: job.projectId, taskId: job.taskId, checkId: packet.checkId, criterion: packet.check.criterion,
        commitSha: packet.commitSha, provenance: packet.evidenceUpload.realEngineEvidence
          && packet.evidenceUpload.realEngineEvidence.settings?.fixture !== true ? 'real-toolchain' as const : 'fixture' as const,
        classification: packet.evidenceUpload.realEngineEvidence?.classification, log: packet.evidenceUpload.log,
        artifacts: packet.evidenceUpload.artifacts.map(({ contentBase64: _content, ...artifact }) => ({ ...artifact, previewUrl: `/api/windows-runner/jobs/${job.id}/artifacts/${encodeURIComponent(artifact.sha256)}` })) }] : []; });
    const realSucceeded = jobs.flatMap((job) => { const packet = job.packet as any;
      const real = packet.evidenceUpload?.realEngineEvidence ?? packet.authoringResult?.realEngineEvidence;
      return job.status === 'succeeded' && real?.state === 'succeeded' && real.settings?.fixture !== true && real.scenario === 'borek-filip'
        && real.settings?.qualificationProfile === 'borek-filip' && hasReadableRealArtifacts(packet, real) ? [{ job, packet, real,
        identity: qualificationEvidenceIdentity(job.projectId, real) }] : []; });
    const identityScores = new Map<string, number>();
    for (const record of realSucceeded) identityScores.set(record.identity, (identityScores.get(record.identity) ?? 0) + 1);
    const qualificationIdentity = [...identityScores].sort((left, right) => right[1] - left[1])[0]?.[0];
    const matching = realSucceeded.filter((record) => record.identity === qualificationIdentity);
    const matches = (predicate: (record: typeof matching[number]) => boolean) => matching.filter(predicate).map(({ job }) => job.id);
    const requirements = [
      { key: 'toolchain' as const, evidenceJobIds: matches(({ real }) => hasExactRequiredToolchain(real)) },
      { key: 'flying-content' as const, evidenceJobIds: matches(({ real }) => real.settings?.contentProvenance === 'flying-repository' && typeof real.settings?.flyingCommitSha === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(real.settings.flyingCommitSha)) },
      { key: 'build' as const, evidenceJobIds: matches(({ real }) => ['build-validation', 'shipping'].includes(real.classification)) },
      { key: 'render' as const, evidenceJobIds: matches(({ real }) => real.classification === 'capture') },
      { key: 'binary-delivery' as const, evidenceJobIds: matches(({ real }) => real.classification === 'shipping' && real.shippingExecutable?.current === true) },
      { key: 'interruption-resume' as const, evidenceJobIds: matches(({ job, packet }) => packet.kind === 'authoring' && packet.authoringResult?.status === 'succeeded' && (job.authoringProgress as any)?.checkpoint?.resumedFromCheckpoint === true) }
    ].map((requirement) => ({ ...requirement, satisfied: requirement.evidenceJobIds.length > 0 }));
    const ready = requirements.every(({ satisfied }) => satisfied);
    return { schemaVersion: 1, devices: mappedDevices, activeAuthoring: jobs.flatMap((job) => { const packet = job.packet as any; const lease = job.leases?.[0];
      const device = lease && mappedDevices.find((candidate) => candidate.id === lease.deviceId);
      const liveSession = device?.sessions.find((session) => session.id === lease?.sessionId && ['active', 'draining'].includes(session.status));
      if (!lease || lease.expiresAt.getTime() <= now.getTime() || !liveSession || device?.status === 'offline'
        || packet.kind !== 'authoring' || !['leased', 'running'].includes(job.status)) return [];
      return [{ jobId: job.id, projectId: job.projectId, taskId: job.taskId, sessionId: lease.sessionId, deviceId: lease.deviceId,
        phase: ((job.authoringProgress as any)?.phase ?? 'checkout') as import('@forgemind/core').WindowsAuthoringProgress['phase'], requiredCapabilities: job.requiredCapabilities as string[],
        lastCheckpoint: (job.authoringProgress as any)?.checkpoint?.resultTreeSha,
        resumedFromCheckpoint: (job.authoringProgress as any)?.checkpoint?.resumedFromCheckpoint === true,
        logs: (job.authoringProgress as any)?.log ? [(job.authoringProgress as any).log] : [] }]; }), waitingValidations: jobs.filter((job) => job.status === 'queued').map((job) => {
      const packet = job.packet as unknown as WindowsExecutionPacket; const required = job.requiredCapabilities as string[];
      return { jobId: job.id, taskId: job.taskId, criterion: packet.check?.criterion, requiredCapabilities: required,
        waitReason: (job.waitReason === 'insufficient_capacity' ? 'insufficient_capacity' : 'unavailable_capability') as WindowsCapabilityWaitReason,
        pendingPhase: job.pendingPhase as WindowsPendingPhase,
        compatibleDeviceIds: mappedDevices.filter((device) => device.status === 'idle'
          && device.sessions.some((session) => session.status === 'active' && Date.parse(session.expiresAt) > now.getTime() && Date.parse(session.lastHeartbeatAt) >= heartbeatCutoff)
          && required.every((key) => capabilitySatisfies(device, key))).map((device) => device.id) };
    }), evidence, qualificationReadiness: { profileId: 'borek-filip', state: ready ? 'ready-for-physical-qualification' : 'unverified', requirements,
      reason: ready ? 'Matching real production evidence is complete; physical qualification remains separate.' : `Missing real evidence: ${requirements.filter((item) => !item.satisfied).map((item) => item.key).join(', ')}. Fixtures never satisfy qualification readiness.` } };
  }

  async readArtifact(jobId: string, sha256: string): Promise<{ content: Buffer; mimeType: string } | undefined> {
    const job = await this.prisma.windowsExecutionJob.findUnique({ where: { id: jobId }, select: { packet: true } });
    const upload = (job?.packet as any)?.evidenceUpload as WindowsEvidenceUpload | undefined;
    const artifact = upload?.artifacts.find((item) => item.sha256.toLowerCase() === sha256.toLowerCase());
    if (!artifact) return undefined;
    const content = Buffer.from(artifact.contentBase64, 'base64');
    if (content.length !== artifact.sizeBytes || createHash('sha256').update(content).digest('hex') !== artifact.sha256.toLowerCase()) return undefined;
    return { content, mimeType: artifact.mimeType ?? 'application/octet-stream' };
  }

  async recordAuthoringProgress(deviceId: string, progress: WindowsAuthoringProgress): Promise<boolean> {
    const changed = await this.prisma.windowsExecutionJob.updateMany({ where: { id: progress.jobId, status: { in: ['leased', 'running'] },
      leases: { some: { id: progress.leaseId, sessionId: progress.sessionId, deviceId, status: 'active' } } },
      data: { authoringProgress: asJson(progress) } });
    return changed.count === 1;
  }

  async resumeSession(sessionId: string, now = new Date()): Promise<string> {
    const prior = await this.prisma.workerSession.findUniqueOrThrow({ where: { id: sessionId } });
    return this.startManualSession(prior.deviceId, new Date(now.getTime() + 60_000), prior.authorizedProjectIds as string[]);
  }

  async cancelJob(jobId: string): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const leases = await tx.windowsExecutionLease.findMany({ where: { jobId, status: 'active' } });
      await tx.windowsExecutionLease.updateMany({ where: { jobId, status: 'active' }, data: { status: 'cancelled', releasedAt: new Date() } });
      const changed = await tx.windowsExecutionJob.updateMany({ where: { id: jobId, status: { in: ['queued', 'leased', 'running'] } }, data: { status: 'cancelled' } });
      await tx.workerDevice.updateMany({ where: { id: { in: leases.map((lease) => lease.deviceId) }, status: { in: ['reserved', 'running'] } }, data: { status: 'idle' } });
      return changed.count === 1;
    });
  }

  async claimCompatible(sessionId: string, leaseSeconds: number, requestId: string, deviceId?: string, authoringProtocolVersions: number[] = []): Promise<ClaimedWindowsExecution | undefined> {
    if (!Number.isInteger(leaseSeconds) || leaseSeconds <= 0) throw new Error('Lease duration must be a positive integer.');
    return this.prisma.$transaction(async (tx) => {
      // Serialize only retries from this session; request ids are not global credentials.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${sessionId}:${requestId}`}, 0))`;
      const existing = await this.readClaimByNonce(tx, sessionId, requestId);
      if (existing !== undefined) return existing && (!deviceId || existing.lease.deviceId === deviceId) ? existing : undefined;

      // Lock the session/device before looking at jobs so competing claims cannot lock
      // different jobs and then deadlock or serialize-fail on the same device.
      const sessions = await tx.$queryRaw<Array<{ device_id: string; authorized_project_ids: string[] }>>`
        SELECT s."device_id", s."authorized_project_ids"
        FROM "worker_sessions" s
        JOIN "worker_devices" d ON d."id" = s."device_id"
        WHERE s."id" = ${sessionId} AND s."status" = 'active' AND s."expires_at" > CURRENT_TIMESTAMP
          AND d."status" = 'idle' AND (${deviceId ?? null}::text IS NULL OR d."id" = ${deviceId ?? null})
        FOR UPDATE OF s, d
      `;
      const session = sessions[0];
      if (!session) return undefined;
      const jobs = await tx.$queryRaw<Array<{ job_id: string }>>`
        SELECT candidate."id" AS job_id FROM "windows_execution_jobs" candidate
        JOIN "tasks" task ON task."id" = candidate."task_id" AND (
          (candidate."packet"->>'kind' = 'authoring' AND task."status" = 'running_ai')
          OR (candidate."packet"->>'kind' IS DISTINCT FROM 'authoring'
            AND task."status" IN ('completed', 'ready_for_user_review'))
        )
        JOIN "task_runs" run ON run."id" = candidate."run_id" AND run."task_id" = task."id"
          AND (candidate."packet"->>'kind' IS DISTINCT FROM 'authoring' OR run."status" = 'running')
        JOIN "worker_devices" d ON d."id" = ${session.device_id}
        WHERE candidate."status" = 'queued'
          AND candidate."project_id" IN (SELECT jsonb_array_elements_text(${JSON.stringify(session.authorized_project_ids)}::jsonb))
          AND (candidate."packet"->>'kind' IS DISTINCT FROM 'authoring' OR d."runner_version" LIKE '%+authoring-v2%')
          AND (candidate."packet"->>'kind' IS DISTINCT FROM 'authoring'
            OR candidate."packet"->>'protocolVersion' = ANY(${authoringProtocolVersions.map(String)}::text[]))
          AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(candidate."required_capabilities") required(key)
            WHERE required.key <> 'disk-free-100gb' AND (NOT (d."capabilities" @> jsonb_build_array(jsonb_build_object('key', required.key)))
               OR NOT (d."probe_evidence" @> jsonb_build_array(jsonb_build_object('capability', jsonb_build_object('key', required.key), 'status', 'supported'))))
          )
          AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(d."capabilities") capability
            WHERE capability->>'key' = ANY(ARRAY(SELECT jsonb_array_elements_text(candidate."required_capabilities")))
              AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(d."probe_evidence") evidence
                WHERE evidence->>'status' = 'supported' AND evidence->>'provenance' = 'local-probe' AND evidence->'capability' = capability
                  AND evidence->>'evidenceHash' ~ '^[a-f0-9]{64}$')
          )
          AND (NOT (candidate."required_capabilities" @> '["disk-free-100gb"]'::jsonb)
            OR EXISTS (SELECT 1 FROM jsonb_array_elements(d."capabilities") disk
              JOIN LATERAL jsonb_array_elements(d."probe_evidence") evidence ON evidence->'capability' = disk
              WHERE disk->>'key' = 'disk-capacity' AND (disk->'metadata'->>'freeBytes')::numeric >= ${LARGE_FLYING_FREE_BYTES}
                AND evidence->>'status' = 'supported' AND evidence->>'provenance' = 'local-probe'
                AND evidence->>'evidenceHash' ~ '^[a-f0-9]{64}$'))
        ORDER BY candidate."created_at", candidate."id"
        FOR UPDATE OF candidate SKIP LOCKED LIMIT 1
      `;
      const selected = jobs[0];
      if (!selected) {
        await tx.$executeRaw`
          UPDATE "windows_execution_jobs" candidate SET "wait_reason" =
            CASE WHEN candidate."required_capabilities" @> '["disk-free-100gb"]'::jsonb
              AND NOT EXISTS (SELECT 1 FROM "worker_devices" capacity_device,
                LATERAL jsonb_array_elements(capacity_device."capabilities") disk,
                LATERAL jsonb_array_elements(capacity_device."probe_evidence") evidence
                WHERE capacity_device."id" = ${session.device_id} AND disk->>'key' = 'disk-capacity'
                  AND evidence->'capability' = disk AND evidence->>'status' = 'supported'
                  AND evidence->>'provenance' = 'local-probe'
                  AND evidence->>'evidenceHash' ~ '^[a-f0-9]{64}$'
                  AND (disk->'metadata'->>'freeBytes')::numeric >= ${LARGE_FLYING_FREE_BYTES})
              THEN 'insufficient_capacity' ELSE 'unavailable_capability' END
          WHERE candidate."status" = 'queued'
            AND candidate."project_id" IN (SELECT jsonb_array_elements_text(${JSON.stringify(session.authorized_project_ids)}::jsonb))`;
        return undefined;
      }

      const selectedJob = await tx.windowsExecutionJob.findUniqueOrThrow({ where: { id: selected.job_id } });
      const selectedPacket = selectedJob.packet;
      const leasedPacket: WindowsJobPacket = isWindowsExecutionPacket(selectedPacket) || isWindowsAuthoringPacket(selectedPacket)
        ? selectedPacket
        : deferLegacyWindowsExecutionPacket(selectedPacket) ?? quarantineInvalidPacket(selectedJob, selectedPacket);
      const leaseId = randomUUID();
      const expiresAt = new Date(Date.now() + leaseSeconds * 1_000);
      await tx.windowsExecutionLease.create({ data: {
        id: leaseId, jobId: selected.job_id, deviceId: session.device_id, sessionId,
        expiresAt, nonce: requestId
      } });
      await tx.windowsExecutionJob.update({
        where: { id: selected.job_id },
        data: { status: 'leased', waitReason: null, packet: asJson({ ...leasedPacket, leaseId, nonce: requestId }) }
      });
      await tx.workerDevice.update({ where: { id: session.device_id }, data: { status: 'reserved' } });
      const created = await this.readClaimByNonce(tx, sessionId, requestId);
      if (!created) throw new Error('New execution lease could not be read back.');
      return created;
    });
  }

  async heartbeat(sessionId: string, leaseId: string | undefined, leaseSeconds: number, deviceId?: string): Promise<boolean> {
    if (!Number.isInteger(leaseSeconds) || leaseSeconds <= 0) throw new Error('Lease duration must be a positive integer.');
    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      const sessions = await tx.$queryRaw<Array<{ id: string; device_id: string }>>`
        SELECT "id", "device_id" FROM "worker_sessions"
        WHERE "id" = ${sessionId} AND "status" IN ('active', 'draining') AND "expires_at" > ${now}
          AND (${deviceId ?? null}::text IS NULL OR "device_id" = ${deviceId ?? null})
        FOR UPDATE
      `;
      const session = sessions[0];
      if (!session) return false;
      await tx.workerSession.update({ where: { id: sessionId }, data: { lastHeartbeatAt: now, expiresAt: new Date(now.getTime() + leaseSeconds * 1_000) } });
      if (leaseId) {
        await tx.$queryRaw`SELECT "id" FROM "windows_execution_leases" WHERE "id" = ${leaseId} FOR UPDATE`;
        const renewed = await tx.windowsExecutionLease.updateMany({
          where: { id: leaseId, sessionId, status: 'active', expiresAt: { gt: now } },
          data: { expiresAt: new Date(now.getTime() + leaseSeconds * 1_000) }
        });
        if (renewed.count !== 1) return false;
        const lease = await tx.windowsExecutionLease.findUnique({ where: { id: leaseId }, select: { jobId: true } });
        if (!lease) return false;
        await tx.windowsExecutionJob.updateMany({ where: { id: lease.jobId, status: 'leased' }, data: { status: 'running' } });
        await tx.workerDevice.updateMany({ where: { id: session.device_id, status: 'reserved' }, data: { status: 'running' } });
      }
      // Recovery locks leases before devices; heartbeat must use the same order.
      await tx.workerDevice.update({ where: { id: session.device_id }, data: { lastHeartbeatAt: now } });
      return true;
    });
  }

  async submitResult(deviceId: string, result: WindowsJobResult): Promise<SubmittedWindowsResult> {
    if ((!isWindowsExecutionResult(result) && !isWindowsAuthoringResult(result)) || result.deviceId !== deviceId) return { accepted: false };
    if (isWindowsAuthoringResult(result) && result.patchBlobSha256 === undefined
      && createHash('sha256').update(Buffer.from(result.patch, 'utf8')).digest('hex') !== result.resultBundle.sha256.toLowerCase()) return { accepted: false };
    if (isWindowsAuthoringResult(result) && result.resultBundle.lfsObjects.some((object) => object.contentBase64 !== undefined && (() => {
      const content = Buffer.from(object.contentBase64, 'base64');
      return content.length !== object.sizeBytes || createHash('sha256').update(content).digest('hex') !== object.oid.toLowerCase();
    })())) return { accepted: false };
    if (isWindowsAuthoringResult(result) && result.resultBundle.outputs.some((output) => output.contentBase64 !== undefined && (() => {
      const content = Buffer.from(output.contentBase64, 'base64');
      return content.length !== output.sizeBytes || createHash('sha256').update(content).digest('hex') !== output.sha256.toLowerCase();
    })())) return { accepted: false };
    if (isWindowsAuthoringResult(result)) {
      const references = [...result.resultBundle.lfsObjects, ...result.resultBundle.outputs].filter((entry) => entry.blobSha256 !== undefined);
      if (result.patchBlobSha256) references.push({ sha256: result.patchBlobSha256, blobSha256: result.patchBlobSha256,
        sizeBytes: result.resultBundle.sizeBytes } as any);
      if (references.length > 0) {
        const blobs = await this.prisma.windowsAuthoringBlob.findMany({ where: { jobId: result.jobId,
          sha256: { in: [...new Set(references.map((entry) => entry.blobSha256!))] } } });
        if (references.some((entry) => !blobs.some((blob) => blob.sha256 === entry.blobSha256 && Number(blob.sizeBytes) === entry.sizeBytes))) return { accepted: false };
      }
      const jobStore = (this.prisma as any).windowsExecutionJob;
      const completed = typeof jobStore?.findUnique === 'function'
        ? await jobStore.findUnique({ where: { id: result.jobId }, select: { status: true, packet: true } }) : undefined;
      const existing = (completed?.packet as any)?.authoringResult;
      if (completed?.status === 'succeeded' && existing && JSON.stringify(existing) === JSON.stringify(result)) {
        return { accepted: true, packet: completed.packet as unknown as WindowsJobPacket };
      }
    }
    return this.prisma.$transaction(async (tx) => {
      const leases = await tx.$queryRaw<Array<{ jobId: string; projectId: string; taskId: string; runId: string; packet: Prisma.JsonValue; sessionStatus: string }>>`
        SELECT l."job_id" AS "jobId", j."project_id" AS "projectId", j."task_id" AS "taskId", j."run_id" AS "runId", j."packet", s."status"::text AS "sessionStatus"
        FROM "windows_execution_leases" l JOIN "windows_execution_jobs" j ON j."id" = l."job_id"
        JOIN "worker_sessions" s ON s."id" = l."session_id"
        WHERE l."id" = ${result.leaseId} AND l."job_id" = ${result.jobId} AND l."device_id" = ${deviceId}
          AND l."session_id" = ${result.sessionId} AND l."nonce" = ${result.nonce} AND l."status" = 'active'
        FOR UPDATE OF l, j`;
      const persisted = leases[0];
      if (!persisted || (!isWindowsExecutionPacket(persisted.packet) && !isWindowsAuthoringPacket(persisted.packet))) return { accepted: false };
      const packet = persisted.packet as WindowsJobPacket;
      if (persisted.projectId !== result.projectId || persisted.taskId !== result.taskId || persisted.runId !== result.runId
        || packet.projectId !== result.projectId || packet.taskId !== result.taskId || packet.runId !== result.runId
        || packet.jobId !== result.jobId || packet.leaseId !== result.leaseId || packet.nonce !== result.nonce || packet.inputHash !== result.inputHash) return { accepted: false };
      if (isWindowsAuthoringPacket(packet)) {
        if (!isWindowsAuthoringResult(result) || result.protocolVersion !== packet.protocolVersion
          || result.baseCommitSha !== packet.baseCommitSha
          || result.completedOperationIds.some((id) => !packet.operations.some((operation) => operation.id === id))
          || result.checkpointIds.some((id) => !packet.checkpoints.some((checkpoint) => checkpoint.id === id))
          || !reconcileRealEngineEvidence(packet.realEngineEvidence, result.realEngineEvidence, { projectId: packet.projectId,
            taskId: packet.taskId, runId: packet.runId, inputHash: packet.inputHash, resultTreeSha: result.resultTreeSha })) return { accepted: false };
      } else {
        if (!isWindowsExecutionResult(result) || packet.checkId !== result.checkId || packet.commitSha !== result.commitSha) return { accepted: false };
      }
      if (isWindowsAuthoringPacket(packet) && isWindowsAuthoringResult(result)) {
        const status = result.status === 'succeeded' ? 'succeeded' : result.status === 'cancelled' ? 'cancelled' : 'failed';
        const updated = await tx.windowsExecutionJob.updateMany({ where: { id: result.jobId, status: { in: ['leased', 'running'] } }, data: { status,
          packet: asJson({ ...packet, authoringResult: result }) } });
        if (updated.count !== 1) throw new Error('Execution job changed while its result was being reconciled.');
        if (result.providerUsage?.length) {
          await tx.providerUsage.createMany({ data: result.providerUsage.map((usage) => ({
            taskId: result.taskId,
            taskRunId: result.runId,
            provider: usage.provider,
            model: usage.model,
            phase: 'windows-authoring',
            attempt: usage.attempt,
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
          })) });
        }
        await tx.windowsExecutionLease.update({ where: { id: result.leaseId }, data: { status: result.status === 'cancelled' ? 'cancelled' : 'released', releasedAt: new Date() } });
        await tx.workerDevice.update({ where: { id: deviceId }, data: { status: persisted.sessionStatus === 'active' ? 'idle' : 'offline' } });
        return { accepted: true, packet };
      }
      const validationResult = result as WindowsExecutionResult;
      const validationPacket = packet as WindowsExecutionPacket & { evidenceUpload?: WindowsEvidenceUpload };
      const evidence = validationPacket.evidenceUpload;
      if (!evidence || evidence.log.sha256.toLowerCase() !== validationResult.logHash.toLowerCase()
        || !reconcileRealEngineEvidence(validationPacket.realEngineEvidence, validationResult.realEngineEvidence, { projectId: validationPacket.projectId,
          taskId: validationPacket.taskId, runId: validationPacket.runId, inputHash: validationPacket.inputHash, resultTreeSha: validationPacket.commitSha })
        || JSON.stringify(evidence.realEngineEvidence) !== JSON.stringify(validationResult.realEngineEvidence)
        || evidence.artifacts.length !== validationResult.artifacts.length
        || validationResult.artifacts.some((artifact) => !evidence.artifacts.some((uploaded) => uploaded.name === artifact.name
          && uploaded.relativePath === artifact.relativePath && uploaded.sizeBytes === artifact.sizeBytes
          && uploaded.sha256.toLowerCase() === artifact.sha256.toLowerCase()))) return { accepted: false };
      const status = result.status === 'succeeded' ? 'succeeded' : result.status === 'cancelled' ? 'cancelled' : 'failed';
      const updated = await tx.windowsExecutionJob.updateMany({ where: { id: result.jobId, status: { in: ['leased', 'running'] } }, data: { status } });
      if (updated.count !== 1) throw new Error('Execution job changed while its result was being reconciled.');
      await tx.windowsExecutionLease.update({ where: { id: result.leaseId }, data: { status: result.status === 'cancelled' ? 'cancelled' : 'released', releasedAt: new Date() } });
      await tx.workerDevice.update({ where: { id: deviceId }, data: { status: persisted.sessionStatus === 'active' ? 'idle' : 'offline' } });
      if (status === 'succeeded' && validationPacket.realEngineEvidence?.classification === 'capture') {
        await tx.task.updateMany({ where: { id: result.taskId, status: 'completed' }, data: { status: 'submitted', finishedAt: null } });
        const activeRepair = await tx.taskQueueJob.count({ where: { taskId: result.taskId, status: { in: ['pending', 'claimed'] } } });
        if (activeRepair === 0) await tx.taskQueueJob.create({ data: {
          taskId: result.taskId, reason: 'runtime_capture_ready', status: 'pending', nextAttemptAt: new Date()
        } });
      }
      return { accepted: true, packet };
    });
  }

  async drainSession(sessionId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const session = await tx.workerSession.update({ where: { id: sessionId }, data: { status: 'draining' } });
      const activeLease = await tx.windowsExecutionLease.count({ where: { sessionId, status: 'active' } });
      await tx.workerDevice.update({ where: { id: session.deviceId }, data: { status: activeLease ? 'draining' : 'offline' } });
    });
  }

  async cancelSession(sessionId: string): Promise<void> {
    await this.finishSession(sessionId, 'cancelled', 'cancelled');
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.finishSession(sessionId, 'closed', 'released');
  }

  /** Expires stale sessions/leases and makes interrupted work claimable again. */
  async recoverExpired(now = new Date()): Promise<{ sessions: number; leases: number; jobs: number }> {
    return this.prisma.$transaction(async (tx) => {
      const expiringSessions = await tx.$queryRaw<Array<{ id: string; deviceId: string }>>`
        SELECT "id", "device_id" AS "deviceId" FROM "worker_sessions"
        WHERE "status" IN ('active', 'draining') AND "expires_at" <= ${now}
        FOR UPDATE
      `;
      const sessions = await tx.workerSession.updateMany({
        where: { id: { in: expiringSessions.map(({ id }) => id) }, status: { in: ['active', 'draining'] } },
        data: { status: 'expired', endedAt: now }
      });
      const stale = await tx.$queryRaw<Array<{ id: string; jobId: string; deviceId: string }>>`
        SELECT l."id", l."job_id" AS "jobId", l."device_id" AS "deviceId"
        FROM "windows_execution_leases" l JOIN "worker_sessions" s ON s."id" = l."session_id"
        WHERE l."status" = 'active' AND (l."expires_at" <= ${now} OR s."status" IN ('expired', 'closed'))
        FOR UPDATE OF l
      `;
      const leaseIds = stale.map(({ id }) => id);
      const jobIds = [...new Set(stale.map(({ jobId }) => jobId))];
      const deviceIds = [...new Set([...expiringSessions.map(({ deviceId }) => deviceId), ...stale.map(({ deviceId }) => deviceId)])];
      await tx.windowsExecutionLease.updateMany({ where: { id: { in: leaseIds }, status: 'active' }, data: { status: 'expired', releasedAt: now } });
      const requeuedJobs = await tx.windowsExecutionJob.updateMany({ where: { id: { in: jobIds }, status: { in: ['leased', 'running'] } }, data: { status: 'queued' } });
      await tx.workerDevice.updateMany({
        where: { id: { in: deviceIds }, status: { in: ['reserved', 'running'] }, sessions: { some: { status: 'active', expiresAt: { gt: now } } } },
        data: { status: 'idle' }
      });
      await tx.workerDevice.updateMany({
        where: { id: { in: deviceIds }, status: { in: ['idle', 'reserved', 'running', 'draining'] }, sessions: { none: { status: { in: ['active', 'draining'] }, expiresAt: { gt: now } } } },
        data: { status: 'offline' }
      });
      return { sessions: sessions.count, leases: stale.length, jobs: requeuedJobs.count };
    });
  }

  private async finishSession(sessionId: string, sessionStatus: 'cancelled' | 'closed', leaseStatus: 'cancelled' | 'released'): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const sessions = await tx.$queryRaw<Array<{ deviceId: string; status: string; expiresAt: Date }>>`
        SELECT "device_id" AS "deviceId", "status"::text, "expires_at" AS "expiresAt"
        FROM "worker_sessions" WHERE "id" = ${sessionId} FOR UPDATE
      `;
      const session = sessions[0];
      if (!session) throw new Error('Worker session was not found.');
      const interruption = session.expiresAt.getTime() <= now.getTime() || ['expired', 'closed'].includes(session.status);
      const finalSessionStatus = interruption ? 'expired' : sessionStatus;
      const finalLeaseStatus = interruption ? 'expired' : leaseStatus;
      await tx.workerSession.update({ where: { id: sessionId }, data: { status: finalSessionStatus, endedAt: now } });
      const leases = await tx.windowsExecutionLease.findMany({ where: { sessionId, status: 'active' }, select: { jobId: true } });
      await tx.windowsExecutionLease.updateMany({ where: { sessionId, status: 'active' }, data: { status: finalLeaseStatus, releasedAt: now } });
      if (sessionStatus === 'cancelled' && !interruption) {
        await tx.windowsExecutionJob.updateMany({ where: { id: { in: leases.map(({ jobId }) => jobId) }, status: { in: ['leased', 'running'] } }, data: { status: 'cancelled' } });
      } else {
        await tx.windowsExecutionJob.updateMany({ where: { id: { in: leases.map(({ jobId }) => jobId) }, status: { in: ['leased', 'running'] } }, data: { status: 'queued' } });
      }
      await tx.workerDevice.update({ where: { id: session.deviceId }, data: { status: 'offline' } });
    });
  }

  private async readClaimByNonce(tx: TransactionClient, sessionId: string, nonce: string): Promise<ClaimedWindowsExecution | null | undefined> {
    const lease = await tx.windowsExecutionLease.findUnique({
      where: { sessionId_nonce: { sessionId, nonce } }, include: { job: true, session: true, device: true }
    });
    const now = Date.now();
    if (!lease) return undefined;
    if (lease.status !== 'active' || lease.expiresAt.getTime() <= now
      || !['active', 'draining'].includes(lease.session.status) || lease.session.expiresAt.getTime() <= now
      || lease.session.deviceId !== lease.deviceId || !['reserved', 'running', 'draining'].includes(lease.device.status)
      || !this.isCompatible(lease.job.requiredCapabilities, lease.device.capabilities, lease.device.probeEvidence)) return null;
    return {
      lease: { schemaVersion: 1, id: lease.id, jobId: lease.jobId, deviceId: lease.deviceId, sessionId: lease.sessionId,
        status: lease.status, claimedAt: lease.claimedAt.toISOString(), expiresAt: lease.expiresAt.toISOString(), nonce: lease.nonce },
      job: { schemaVersion: 1, id: lease.job.id, projectId: lease.job.projectId, taskId: lease.job.taskId, runId: lease.job.runId,
        status: lease.job.status, requiredCapabilities: lease.job.requiredCapabilities as string[], packet: lease.job.packet as unknown as WindowsJobPacket,
        createdAt: lease.job.createdAt.toISOString(), updatedAt: lease.job.updatedAt.toISOString() }
    };
  }

  private isCompatible(requiredValue: Prisma.JsonValue, capabilityValue: Prisma.JsonValue, evidenceValue: Prisma.JsonValue): boolean {
    if (!Array.isArray(requiredValue) || !Array.isArray(capabilityValue) || !Array.isArray(evidenceValue)) return false;
    const required = requiredValue.filter((value): value is string => typeof value === 'string');
    const capabilities = new Set(capabilityValue.flatMap((value) => value && typeof value === 'object' && !Array.isArray(value)
      && typeof value.key === 'string' ? [value.key] : []));
    const supported = new Set(evidenceValue.flatMap((value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value) || value.status !== 'supported') return [];
      const capability = value.capability;
      return capability && typeof capability === 'object' && !Array.isArray(capability) && typeof capability.key === 'string' ? [capability.key] : [];
    }));
    return required.length === requiredValue.length && required.every((key) => capabilities.has(key) && supported.has(key));
  }

  async listCaptureEvidence(taskId: string): Promise<Array<{ artifactHash: string; resultTreeSha: string; buildId: string; scene: string; settings: Record<string, import('@forgemind/shared').JsonValue>; contentBase64: string }>> {
    const jobs = await this.prisma.windowsExecutionJob.findMany({ where: { taskId, status: 'succeeded' }, orderBy: { updatedAt: 'desc' }, take: 10 });
    return jobs.flatMap((job) => {
      const packet = job.packet as unknown as WindowsExecutionPacket & { evidenceUpload?: WindowsEvidenceUpload };
      if (!isWindowsExecutionPacket(packet) || packet.realEngineEvidence?.classification !== 'capture' || packet.evidenceUpload?.realEngineEvidence?.state !== 'succeeded') return [];
      return packet.evidenceUpload.artifacts.filter((artifact) => artifact.mimeType === 'image/png').map((artifact) => ({
        artifactHash: artifact.sha256, resultTreeSha: packet.commitSha, buildId: packet.realEngineEvidence!.buildId,
        scene: packet.realEngineEvidence!.scenario, settings: packet.realEngineEvidence!.settings, contentBase64: artifact.contentBase64
      }));
    });
  }

  async activatePendingCaptureRepair(taskId: string): Promise<boolean> {
    const pending = await this.prisma.taskQueueJob.count({ where: { taskId, status: 'pending', reason: 'runtime_capture_ready' } });
    if (!pending) return false;
    const updated = await this.prisma.task.updateMany({ where: { id: taskId, status: 'completed' }, data: { status: 'submitted', finishedAt: null } });
    return updated.count === 1;
  }
}

function quarantineInvalidPacket(
  job: { id: string; projectId: string; taskId: string; runId: string; requiredCapabilities: unknown },
  value: unknown
): WindowsExecutionPacket {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const rawCheck = raw.check && typeof raw.check === 'object' && !Array.isArray(raw.check) ? raw.check as Record<string, unknown> : {};
  const capabilities = Array.isArray(job.requiredCapabilities)
    ? Array.from(new Set(job.requiredCapabilities.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())))
    : [];
  if (!capabilities.includes('windows')) capabilities.unshift('windows');
  const commitSha = typeof raw.commitSha === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(raw.commitSha) ? raw.commitSha : '0'.repeat(40);
  const inputHash = typeof raw.inputHash === 'string' && /^[a-f0-9]{64}$/i.test(raw.inputHash)
    ? raw.inputHash
    : createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');
  return {
    schemaVersion: 2, projectId: job.projectId, taskId: job.taskId, runId: job.runId,
    checkId: typeof raw.checkId === 'string' && raw.checkId.trim() ? raw.checkId : `invalid:${job.id}`,
    jobId: job.id, leaseId: 'pending', repository: typeof raw.repository === 'string' && raw.repository.trim() ? raw.repository : 'invalid/packet',
    sourceUrl: typeof raw.sourceUrl === 'string' && raw.sourceUrl.trim() ? raw.sourceUrl : 'invalid-packet', commitSha,
    workspaceRoot: 'runner-managed', artifactRoot: 'runner-managed',
    check: { command: typeof rawCheck.command === 'string' && rawCheck.command.trim() ? rawCheck.command : 'Invalid Windows validation packet',
      category: 'smoke', requiredCapabilities: capabilities },
    dispatch: { kind: 'deferred', reason: raw.schemaVersion === 1 ? 'legacy_unsafe_packet' : 'unsupported_validation_intent', handling: 'manual-local' }, requiredCapabilities: capabilities,
    resourcePolicy: { timeoutSeconds: 60, maxLogBytes: 256_000, maxArtifactBytes: 0 }, expectedArtifacts: [], nonce: 'pending', inputHash
  };
}
