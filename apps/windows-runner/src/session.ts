import { randomUUID } from 'node:crypto';
import type { RunnerCredential } from './credential-store.js';
import type { WindowsRunnerTransport, LeaseClaim } from './transport.js';

export interface SessionOptions {
  projectIds: string[];
  pollIntervalMs?: number;
  controlFailureGraceMs?: number;
  signal?: AbortSignal;
  onClaim: (claim: LeaseClaim, context: { sessionId: string; signal: AbortSignal }) => Promise<void>;
  onStatus?: (message: string) => void;
}

/** A renewable foreground session. Nothing is claimed before this method is explicitly called. */
export async function runManualSession(transport: WindowsRunnerTransport, auth: RunnerCredential, options: SessionOptions): Promise<string> {
  const { sessionId } = await transport.startSession(auth, options.projectIds);
  options.onStatus?.(`Session ${sessionId} is active; waiting for a compatible job.`);
  const local = new AbortController();
  let explicitlyStopped = options.signal?.aborted === true;
  const stop = () => { explicitlyStopped = true; local.abort(); }; options.signal?.addEventListener('abort', stop, { once: true });
  const interval = options.pollIntervalMs ?? 5_000;
  const controlFailureGraceMs = options.controlFailureGraceMs ?? 45_000;
  let draining = false; let leaseId: string | undefined;
  let idleControlFailureAt: number | undefined; let claimFailureAt: number | undefined;
  let pendingClaimRequest: string | undefined;
  try {
    while (!local.signal.aborted) {
      try {
        const state = await transport.control(auth, sessionId, leaseId);
        if (['cancelled', 'expired', 'closed'].includes(state.sessionStatus) || state.leaseStatus === 'cancelled' || state.jobStatus === 'cancelled') {
          options.onStatus?.(`ForgeMind ended the session or lease (session: ${state.sessionStatus}, lease: ${state.leaseStatus ?? 'none'}).`);
          break;
        }
        draining ||= state.sessionStatus === 'draining';
        await transport.heartbeat(auth, sessionId, leaseId);
        idleControlFailureAt = undefined;
      } catch (error) {
        if (idleControlFailureAt === undefined) options.onStatus?.(`Heartbeat or control failed; retrying: ${failureDetail(error)}`);
        idleControlFailureAt ??= Date.now();
        if (Date.now() - idleControlFailureAt >= controlFailureGraceMs) {
          options.onStatus?.(`Session stopped after repeated heartbeat or control failures: ${failureDetail(error)}`);
          break;
        }
        await delay(Math.max(1, interval), local.signal);
        continue;
      }
      if (draining && !leaseId) {
        options.onStatus?.('Session drained.');
        break;
      }
      if (!leaseId && !draining) {
        let claim: LeaseClaim;
        try {
          // A lost response can leave the lease committed on the server.
          // Retry the same nonce until the claim response is known.
          pendingClaimRequest ??= randomUUID();
          claim = await transport.claim(auth, sessionId, pendingClaimRequest);
          pendingClaimRequest = undefined;
          claimFailureAt = undefined;
        } catch (error) {
          if (claimFailureAt === undefined) options.onStatus?.(`Job claim failed; retrying: ${failureDetail(error)}`);
          claimFailureAt ??= Date.now();
          if (Date.now() - claimFailureAt >= controlFailureGraceMs) {
            options.onStatus?.(`Session stopped after repeated job claim failures: ${failureDetail(error)}`);
            break;
          }
          await delay(Math.max(1, interval), local.signal);
          continue;
        }
        leaseId = claim.lease?.id;
        if (claim.lease) {
          const activeLeaseId = claim.lease.id;
          const execution = new AbortController();
          const abortExecution = () => execution.abort();
          local.signal.addEventListener('abort', abortExecution, { once: true });
          let executionFinished = false;
          let controlFailureAt: number | undefined;
          const monitor = (async () => {
            while (!executionFinished && !execution.signal.aborted) {
              await delay(Math.min(interval, 15_000), execution.signal);
              if (executionFinished || execution.signal.aborted) break;
              try {
                const active = await transport.control(auth, sessionId, activeLeaseId);
                if (['cancelled', 'expired', 'closed'].includes(active.sessionStatus)
                  || active.leaseStatus === 'cancelled' || active.jobStatus === 'cancelled') {
                  execution.abort();
                  local.abort();
                  break;
                }
                await transport.heartbeat(auth, sessionId, activeLeaseId);
                controlFailureAt = undefined;
              } catch (error) {
                if (controlFailureAt === undefined) options.onStatus?.(`Active lease heartbeat or control failed; retrying: ${failureDetail(error)}`);
                controlFailureAt ??= Date.now();
                if (Date.now() - controlFailureAt >= controlFailureGraceMs) {
                  options.onStatus?.(`Session stopped after repeated active lease failures: ${failureDetail(error)}`);
                  execution.abort();
                  local.abort();
                  break;
                }
              }
            }
          })();
          try {
            await options.onClaim(claim, { sessionId, signal: execution.signal });
          } finally {
            executionFinished = true;
            execution.abort();
            local.signal.removeEventListener('abort', abortExecution);
            await monitor;
            leaseId = undefined;
          }
        }
      }
      await delay(interval, local.signal);
    }
  } finally {
    options.signal?.removeEventListener('abort', stop);
    // Only an operator signal is a cancellation. An expired control session is
    // recoverable: the server requeues the lease and the next session resumes
    // the durable authoring checkpoint.
    if (explicitlyStopped) {
      try { await transport.stop(auth, sessionId); } catch { /* server may already have cancelled or expired it */ }
    }
  }
  return sessionId;
}

function failureDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => { const timer = setTimeout(resolve, ms); signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });
}
