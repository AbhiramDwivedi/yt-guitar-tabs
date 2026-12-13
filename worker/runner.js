import { DurableObject } from 'cloudflare:workers';
import runnerRelease from './runner-release.generated.js';
import launchRunner from './launch-runner.py';
import verifyJob from './verify-runner-job.py';
import renderDraft from '../runner/draft.py';

const port = 4191;
const minute = 60_000;
const inactivity = 4 * minute;

// A single job always returns to the same isolated filesystem. Metadata lookups share a separate instance.
export function runnerFetch(env, fallback = fetch) {
  if (!env.RUNNERS) return fallback;
  return async (address, options) => {
    const path = new URL(address).pathname;
    const metadata = path.startsWith('/video-duration/');
    const spec = path === '/jobs' ? JSON.parse(options.body) : null;
    const revision = runnerRelease.RUNNER_SHA256;
    const id = metadata ? 'metadata-' + revision.slice(0,12) : spec?.id ?? path.split('/')[2];
    const stub = env.RUNNERS.getByName(id);
    if (metadata || (spec && !spec.resumeReviews)) {
      // Edge and Durable Object code can roll forward at different times.
      // Prove the guest runtime before forwarding a new job or serving metadata.
      let ready = false;
      try { ready = await stub.confirmFreshRelease(revision, metadata); } catch { /* Older DO has no such RPC. */ }
      if (!ready) return new Response(null,{status:503});
    }
    const response = await stub.fetch(address, options);
    if (response.headers.get('X-Unregistered-Runner') && env.LEGACY_RUNNER_ORIGIN && options.method !== 'POST') {
      await response.body?.cancel();
      return fallback(new URL(path, env.LEGACY_RUNNER_ORIGIN).href, options);
    }
    return response;
  };
}

export class TranscriptionRunner extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // A new Durable Object instance loses its inactivity timeout even when its VM survives a deployment.
    if (ctx.container?.running) ctx.blockConcurrencyWhile(() => ctx.container.setInactivityTimeout(inactivity));
  }

  // The container filesystem is per job. Serialize writes and checkpoints across
  // external awaits so a duplicate POST cannot race a terminal snapshot.
  #exclusive(operation) {
    const next = (this.writing || Promise.resolve()).then(operation);
    this.writing = next.catch(() => {});
    return next;
  }

  async #ready(upgrading = false) {
    const container = this.ctx.container;
    if (!container.running) {
      const snapshot = await this.ctx.storage.get('snapshot');
      container.start({
        ...(snapshot ? {containerSnapshot:snapshot} : {image:container.images.base}),
        instance:'standard-3', enableInternet:true, entrypoint:['python','-c',launchRunner],
        env:{RUNNER_SECRET:this.env.RUNNER_SECRET, ...((!snapshot || upgrading) && runnerRelease)},
      });
    }
    await container.setInactivityTimeout(inactivity);
    const upstream = container.getTcpPort(port);
    for (let attempt = 0; attempt < 80; attempt++) {
      try {
        const response = await upstream.fetch('http://container/health', {
          headers:{Authorization:'Bearer ' + this.env.RUNNER_SECRET}, signal:AbortSignal.timeout(1000),
        });
        await response.body?.cancel();
        if (response.ok) return upstream;
      } catch { /* The VM is booting. Only the health probe is retried. */ }
      await scheduler.wait(350);
    }
    throw new Error('Runner startup timed out');
  }

  async confirmFreshRelease(expected, metadata) {
    if (expected !== runnerRelease.RUNNER_SHA256) return false;
    return this.#exclusive(async () => {
      // A duplicate submission must keep its existing job and pinned filesystem.
      if (await this.ctx.storage.get('job')) return !metadata;
      if (this.confirmedRelease === expected && this.ctx.container.running) return true;
      await this.#ready();
      const revision = () => this.#guestText(['cat','/release/revision']);
      if (await revision() !== expected) {
        // A metadata guest holds no job, no snapshot and no paid work.
        if (!metadata || await this.ctx.storage.get('snapshot')) return false;
        await this.ctx.container.destroy();
        await this.#ready();
        if (await revision() !== expected) return false;
      }
      this.confirmedRelease = expected;
      return true;
    });
  }

  async #guestText(args) {
    const process = await this.ctx.container.exec(args);
    const {stdout,exitCode} = await process.output();
    if (exitCode !== 0) throw new Error('Runner state could not be verified');
    return new TextDecoder().decode(stdout).trim();
  }

  async #jobStatus(id, upstream) {
    const response = await upstream.fetch('http://container/jobs/' + id, {
      headers:{Authorization:'Bearer ' + this.env.RUNNER_SECRET},
    });
    if (!response.ok) throw new Error('Expected runner job is unavailable');
    return response.json();
  }

  async #prepareResume(id, upstream, expectedReady, reconcileReceipts = false) {
    const container = this.ctx.container;
    const storage = this.ctx.storage;
    const pending = await storage.get('upgrade');
    const {status,retryable,needsReceiptReconciliation} = await this.#jobStatus(id,upstream);
    if (status === 'processing' || status === 'queued') return upstream;
    if (expectedReady && status !== 'ready') throw new Error('Published runner checkpoint is missing');
    if (status !== 'ready' || !(retryable || (reconcileReceipts && needsReceiptReconciliation))) return upstream;

    const revision = await this.#guestText(['cat','/release/revision']);
    if (!pending && revision === runnerRelease.RUNNER_SHA256) return upstream;
    const fingerprint = () => this.#guestText(['python','-c',verifyJob,id]);
    const saved = pending || {fingerprint:await fingerprint(), snapshot:await container.snapshotContainer({name:'before-review-upgrade'})};
    if (!/^[0-9a-f]{64}$/.test(saved.fingerprint)) throw new Error('Invalid job fingerprint');
    if (!pending) await storage.put({snapshot:saved.snapshot, upgrade:saved});
    if (revision !== runnerRelease.RUNNER_SHA256) {
      // The immutable checkpoint and its fingerprint are durable before stopping the old process.
      await container.destroy();
      upstream = await this.#ready(true);
    }
    if (await this.#guestText(['cat','/release/revision']) !== runnerRelease.RUNNER_SHA256 ||
        await fingerprint() !== saved.fingerprint) {
      await container.destroy();
      throw new Error('Restored runner failed state verification');
    }
    const snapshot = await container.snapshotContainer({name:'verified-review-upgrade'});
    await storage.transaction(async tx => {
      await tx.put({snapshot, verifiedFingerprint:saved.fingerprint, previousReleaseSnapshot:saved.snapshot});
      await tx.delete('upgrade');
    });
    return upstream;
  }

  // Operator RPC on the bound Durable Object only. Never requests a provider grant,
  // submits a job, or forwards a paid request.
  verifyTerminalRelease() {
    return this.#exclusive(async () => {
      const id = await this.ctx.storage.get('job');
      if (!id) throw new Error('Unregistered runner');
      let upstream = await this.#ready();
      const before = await this.#jobStatus(id,upstream);
      if (before.status !== 'ready') return {eligible:false,status:before.status};
      if (before.retryable || before.needsReceiptReconciliation) {
        upstream = await this.#prepareResume(id,upstream,true,true);
      } else if (!await this.ctx.storage.get('verifiedFingerprint')) {
        return {eligible:false,status:before.status};
      }
      const after = await this.#jobStatus(id,upstream);
      const revision = await this.#guestText(['cat','/release/revision']);
      if (after.status !== 'ready' || revision !== runnerRelease.RUNNER_SHA256) {
        throw new Error('Expected terminal runner was not restored');
      }
      const fingerprint = await this.#guestText(['python','-c',verifyJob,id]);
      // The new service may have published cached reviews in response to its first status read.
      if (fingerprint !== await this.ctx.storage.get('verifiedFingerprint')) {
        const snapshot = await this.ctx.container.snapshotContainer({name:'verified-terminal-publication'});
        await this.ctx.storage.put({snapshot, verifiedFingerprint:fingerprint});
      }
      return {eligible:true, status:after.status, revision, fingerprint, retryable:after.retryable};
    });
  }

  // Binding-only diagnostic: inspect the already-running job's draft without
  // returning any of its notes, opening a grant, or waking a stopped guest.
  async inspectRunningDraft() {
    await this.writing;
    const id = await this.ctx.storage.get('job');
    if (!id || !this.ctx.container.running) return {available:false, running:false};
    const auth = {Authorization:'Bearer ' + this.env.RUNNER_SECRET};
    const draft = await this.#forward(new Request('https://runner/jobs/' + id + '/draft.json', {headers:auth}));
    if (!draft.ok) { await draft.body?.cancel(); return {available:false, running:true, status:draft.status}; }
    const score = await draft.json();
    const groups = score.events;
    const notes = groups.flatMap(event => event.notes);
    const tuning = [64,59,55,50,45,40,35].slice(0,score.stringLabels?.length ?? 6);
    const valid = groups.length > 0 && notes.length > 0 && groups.every((event,i) =>
      event.id === i && Number.isFinite(event.time) && event.time >= 0 && event.time < score.duration) &&
      notes.every(n => Number.isInteger(n.string) && n.string >= 1 && n.string <= tuning.length &&
        Number.isInteger(n.fret) && n.fret >= 0 && n.fret <= 22 && tuning[n.string-1] + n.fret === n.pitch);
    return {available:true, running:true, groups:groups.length, notes:notes.length, valid,
      playbackAvailable:score.playbackAvailable === true};
  }

  async fetch(request) {
    if (request.method === 'POST') return this.#exclusive(() => this.#forward(request));
    await this.writing;
    return this.#forward(request);
  }

  async #forward(request) {
    const path = new URL(request.url).pathname;
    const creating = path === '/jobs' && request.method === 'POST';
    const body = creating ? await request.text() : undefined;
    const spec = creating ? JSON.parse(body) : null;
    const existing = await this.ctx.storage.get('job');
    if (spec?.resumeReviews && existing !== spec.id) return new Response(null,{status:404});
    if (!creating && !path.startsWith('/video-duration/') && !existing) {
      return new Response(null,{status:404,headers:{'X-Unregistered-Runner':'1'}});
    }
    this.starting ??= this.#ready().finally(() => { this.starting = null; });
    let upstream = await this.starting;
    if (spec?.resumeReviews) upstream = await this.#prepareResume(spec.id,upstream,request.headers.get('X-Runner-Expected-State') === 'ready');
    const headers = new Headers(request.headers);
    headers.delete('host');
    headers.delete('X-Runner-Expected-State');
    if (creating) headers.set('Content-Length',String(new TextEncoder().encode(body).length));
    const result = await upstream.fetch('http://container' + path, {
      method:request.method, headers, body, redirect:'manual',
    });
    // A paid job stays on its pinned guest. Read only its committed audio mapping
    // when that guest predates the draft endpoint; never restart it to obtain a draft.
    if (result.status === 404 && !result.headers.has('X-Runner-Draft') && existing && path === '/jobs/' + existing + '/draft.json' &&
        (request.method === 'GET' || request.method === 'HEAD') &&
        request.headers.get('authorization') === 'Bearer ' + this.env.RUNNER_SECRET) {
      await result.body?.cancel();
      if (!this.legacyDraft && !(Date.now() < this.retryDraftAfter)) {
        this.readingDraft ??= this.#guestText(['python','-c',renderDraft,existing]).then(text => {
          if (text === 'null') this.retryDraftAfter = Date.now() + 10_000;
          else this.legacyDraft = text;
        }).finally(() => { this.readingDraft = null; });
        await this.readingDraft;
      }
      if (!this.legacyDraft) return new Response(null, {status:404});
      return new Response(request.method === 'HEAD' ? null : this.legacyDraft, {
        headers:{'Content-Type':'application/json', 'Cache-Control':'private, no-store'},
      });
    }
    if (creating && result.ok) {
      const storage = this.ctx.storage;
      if (existing) {
        const {status} = await result.clone().json().catch(() => ({}));
        if (status === 'queued' || status === 'processing') {
          const [savedStatus] = JSON.parse(await storage.get('checkpoint') ?? '[]');
          // A fast retry may finish at the same coverage before the alarm sees
          // it running. Keep the recovery snapshot and invalidate its marker.
          if (savedStatus === 'ready' || savedStatus === 'failed') await storage.delete('checkpoint');
        }
      }
      await storage.put('job', spec.id);
      await storage.setAlarm(Date.now() + 5000);
    }
    return result;
  }

  alarm() { return this.#exclusive(() => this.#checkpoint()); }

  async #checkpoint() {
    const id = await this.ctx.storage.get('job');
    if (!id || !this.ctx.container.running || await this.ctx.storage.get('upgrade')) return;
    const container = this.ctx.container;
    // Renew the VM lease and schedule the next heartbeat before any fallible guest read or snapshot.
    await this.ctx.storage.setAlarm(Date.now() + minute);
    await container.setInactivityTimeout(inactivity);
    const response = await container.getTcpPort(port).fetch('http://container/jobs/' + id,{
      headers:{Authorization:'Bearer ' + this.env.RUNNER_SECRET},
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error('Runner checkpoint unavailable'); }
    const {status,stage,reviewCoverage} = await response.json();
    const checkpoint = JSON.stringify([status,stage,reviewCoverage]);
    if (checkpoint !== await this.ctx.storage.get('checkpoint')) {
      const snapshot = await container.snapshotContainer({name:'tab-job-checkpoint'});
      await this.ctx.storage.put({snapshot,checkpoint});
    }
    if (status !== 'queued' && status !== 'processing') await this.ctx.storage.deleteAlarm();
  }
}
