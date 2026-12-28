// Main-thread side of the native mic worker: starts it, and adapts it to the CaptureController's backend, so
// native capture keeps the same session queue, device switching, silence watch and session-tagged audio as the
// browser path. Holding the stream open after a recording (the warm period) is decided by WarmMic.
import { MessageChannel, Worker } from 'node:worker_threads';
import type { CaptureBackend, MicStream, SttMsg, WorkletMsg } from '../core/capture';
import type { ChunkerOut } from '../core/chunker';
import type { WarmMic } from '../core/warm';
import type { FromMic, ToMic } from '../native/mic-worker';

export interface NativeMicDeps {
  /** The endpoint name for a browser deviceId (null: the system default). */
  labelFor(deviceId: string | null): string | null;
  stt(m: SttMsg): void;
  /** Chunker output for the CaptureController. */
  onAudio(m: ChunkerOut): void;
  /** The first audio of session `sid` arrived, `ms` after its key down; `warm` when the stream was already open. */
  onFirst(sid: number, ms: number, warm: boolean): void;
  onOpened(label: string, bluetooth: boolean, warm: boolean, openMs: number): void;
  log(level: 'info' | 'warn' | 'error', msg: string): void;
  /** Key-down time (performance.timeOrigin + performance.now()) of the recording being opened. */
  keyDownAt(): number;
}

const WORKER_TIMEOUT_MS = 10_000;
type Endpoints = Extract<FromMic, { type: 'endpoints' }>['list'];
type Opened = Extract<FromMic, { type: 'opened' }>;

export class NativeMic implements CaptureBackend {
  private readonly worker: Worker;
  private readonly port: MessageChannel['port1'];
  readonly ready: Promise<boolean>;
  private finishReady!: (ok: boolean) => void;
  private waiting: ((m: Opened | Error) => void) | null = null;
  private listing?: { result: Promise<Endpoints>; resolve: (list: Endpoints) => void };
  private stopped = false;
  private current?: { gen: number; ended?: () => void };
  private lastWarm = false;
  /** A named mic failed to open natively in this start: the default must not stand in for it. */
  private namedFailed = false;
  warm?: WarmMic;

  constructor(
    script: string,
    private readonly deps: NativeMicDeps,
    fakeWav?: string,
  ) {
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    this.worker = new Worker(script, { workerData: { port: port2, fakeWav }, transferList: [port2] });
    this.ready = new Promise((resolve) => {
      const timer = setTimeout(() => this.shutdown('startup timed out'), WORKER_TIMEOUT_MS);
      this.finishReady = (ok) => {
        clearTimeout(timer);
        resolve(ok);
      };
      this.worker.once('message', (m: { type: string; message?: string }) => {
        if (m.type === 'ready') this.finishReady(true);
        else this.shutdown(m.message ?? 'startup failed');
      });
    });
    this.worker.on('error', (err) => this.shutdown(err.message));
    this.worker.on('exit', (code) => this.shutdown(`worker exited with code ${code}`));
    this.port.on('message', (m: FromMic) => this.onMessage(m));
  }

  private shutdown(reason?: string): void {
    if (this.stopped) return;
    this.stopped = true;
    if (reason) this.deps.log('warn', `native mic: ${reason}`);
    this.finishReady(false);
    this.waiting?.(new Error(reason ?? 'native mic stopped'));
    this.waiting = null;
    this.listing?.resolve([]);
    this.port.close();
    void this.worker.terminate();
    const ended = this.current?.ended;
    this.current = undefined;
    if (reason) ended?.();
  }

  private send(m: ToMic): void {
    if (this.stopped) return;
    this.port.postMessage(m);
  }

  private onMessage(m: FromMic): void {
    switch (m.type) {
      case 'chunk':
      case 'level':
      case 'flushed':
        this.deps.onAudio(m);
        return;
      case 'opened':
      case 'open-failed':
        this.waiting?.(m.type === 'opened' ? m : new Error(m.message));
        this.waiting = null;
        return;
      case 'first':
        this.deps.onFirst(m.sid, m.ms, this.lastWarm);
        return;
      case 'ended': {
        if (this.current?.gen !== m.gen) return;
        const { ended } = this.current;
        this.current = undefined;
        ended?.();
        return;
      }
      case 'endpoints':
        this.listing?.resolve(m.list);
        return;
      case 'error':
        this.deps.log('warn', `native mic: ${m.message}`);
        return;
    }
  }

  /** Closes a warm stream (WarmMic's decision). */
  closeWarm(): void {
    if (this.current) this.send({ type: 'close', gen: this.current.gen });
    this.current = undefined;
  }

  // ---------- CaptureBackend ----------

  async prepare(): Promise<void> {
    if (!(await this.ready) || this.stopped) throw new Error('native mic unavailable');
  }

  async open(deviceId: string | null): Promise<MicStream> {
    if (this.stopped) throw new Error('native mic unavailable');
    if (this.waiting) throw new Error('native mic already opening');
    if (deviceId === null && this.namedFailed) {
      this.namedFailed = false;
      throw new Error('the chosen mic could not be opened natively');
    }
    const label = deviceId === null ? null : this.deps.labelFor(deviceId);
    const opened = await new Promise<Opened | Error>((resolve) => {
      const timer = setTimeout(() => this.shutdown('open timed out'), WORKER_TIMEOUT_MS);
      this.waiting = (m) => {
        clearTimeout(timer);
        resolve(m);
      };
      this.send({ type: 'open', label, t0: this.deps.keyDownAt() });
    });
    if (opened instanceof Error) {
      if (deviceId !== null) this.namedFailed = true;
      throw opened;
    }
    this.namedFailed = false;
    // Reopening the same endpoint reuses the worker generation, but transfers ownership to a new handle.
    const handle = { gen: opened.gen };
    this.current = handle;
    this.lastWarm = opened.warm;
    this.warm?.started();
    this.deps.onOpened(opened.label, opened.bluetooth, opened.warm, opened.openMs);
    return {
      label: opened.label,
      stop: () => {
        if (this.current !== handle) return;
        this.current.ended = undefined;
        // WarmMic keeps it open, or closes it through closeWarm().
        if (this.warm) this.warm.ended();
        else this.closeWarm();
      },
      onEnded: (cb) => {
        if (this.current === handle) this.current.ended = cb;
      },
    };
  }

  connect(): void {
    this.send({ type: 'forward', on: true });
  }

  disconnect(): void {
    this.send({ type: 'forward', on: false });
  }

  async resume(): Promise<void> {}

  async suspend(): Promise<void> {}

  worklet(m: WorkletMsg): void {
    this.send(m);
  }

  stt(m: SttMsg): void {
    this.deps.stt(m);
  }

  endpoints(): Promise<Endpoints> {
    if (this.stopped) return Promise.resolve([]);
    if (this.listing) return this.listing.result;
    let resolve!: (list: Endpoints) => void;
    const promise = new Promise<Endpoints>((done) => { resolve = done; });
    const timer = setTimeout(() => this.shutdown('endpoint lookup timed out'), WORKER_TIMEOUT_MS);
    this.listing = {
      result: promise,
      resolve: (list) => {
        clearTimeout(timer);
        this.listing = undefined;
        resolve(list);
      },
    };
    this.send({ type: 'endpoints' });
    return promise;
  }

  stop(): void {
    this.shutdown();
  }
}
