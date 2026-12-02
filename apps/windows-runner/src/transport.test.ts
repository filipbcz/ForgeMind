import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { WINDOWS_AUTHORING_BLOB_CHUNK_BYTES, type WindowsAuthoringPacket } from '@forgemind/core';
import { WindowsRunnerTransport } from './transport.js';

describe('Windows runner transport', () => {
  it('returns parsed JSON and applies a request timeout', async () => {
    const request = vi.fn(async (_url: URL, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response(JSON.stringify({ accepted: true }), { status: 200 });
    });
    const transport = new WindowsRunnerTransport('https://forgemind.test', request as typeof fetch);
    await expect(transport.submitResult({ deviceId: 'device', credential: 'secret' }, {} as never)).resolves.toEqual({ accepted: true });
  });

  it('preserves a bounded redacted server diagnostic', async () => {
    const request = vi.fn(async () => new Response(JSON.stringify({ error: 'token=ghp_abcdefghijklmnopqrstuvwxyz123456 failed validation' }), { status: 413 }));
    const transport = new WindowsRunnerTransport('https://forgemind.test', request as typeof fetch);
    await expect(transport.submitResult({ deviceId: 'device', credential: 'secret' }, {} as never))
      .rejects.toThrow('ForgeMind API request failed (413): token=[secret-redacted] failed validation');
  });

  it('rejects non-JSON success responses explicitly', async () => {
    const transport = new WindowsRunnerTransport('https://forgemind.test', vi.fn(async () => new Response('proxy page', { status: 200 })) as typeof fetch);
    await expect(transport.control({ deviceId: 'device', credential: 'secret' }, 'session')).rejects.toThrow('invalid JSON');
  });

  it('downloads authenticated chunks and rejects a corrupted checkpoint before Git sees it', async () => {
    const patch = Buffer.alloc(WINDOWS_AUTHORING_BLOB_CHUNK_BYTES + 7, 17);
    const sha256 = createHash('sha256').update(patch).digest('hex');
    let corrupt = false;
    const request = vi.fn(async (url: URL, init?: RequestInit) => {
      expect(init?.headers).toEqual({ authorization: 'Bearer credential' });
      expect(url.searchParams.get('leaseId')).toBe('lease');
      expect(url.searchParams.get('sha256')).toBe(sha256);
      const offset = Number(url.searchParams.get('chunkIndex')) * WINDOWS_AUTHORING_BLOB_CHUNK_BYTES;
      const data = Uint8Array.from(patch.subarray(offset, offset + WINDOWS_AUTHORING_BLOB_CHUNK_BYTES));
      if (corrupt) data[0] = 0;
      return new Response(data, { headers: { 'content-length': String(data.length) } });
    });
    const transport = new WindowsRunnerTransport('https://forgemind.test', request as typeof fetch);
    const packet = { jobId: 'job', leaseId: 'lease', step: { priorPatchRef: { sha256, sizeBytes: patch.length } } } as WindowsAuthoringPacket;
    const auth = { deviceId: 'device', credential: 'credential' };
    expect((await transport.downloadAuthoringInput(auth, packet, 'session')).equals(patch)).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    corrupt = true;
    await expect(transport.downloadAuthoringInput(auth, packet, 'session')).rejects.toThrow('SHA-256');
  });
});
