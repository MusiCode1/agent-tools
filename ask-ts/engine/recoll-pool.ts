import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { performance } from "node:perf_hooks";

export class RecollTimeout extends Error {}
export class RecollWorkerFailure extends Error {}
export class RecollQueryError extends Error {
  constructor(readonly code?: string) {
    super("Recoll query failed");
  }
}

type Request = Record<string, unknown> & { op: string };
type Reply = Record<string, unknown> & { ok: boolean; code?: string };
type Pending = { resolve: (reply: Reply) => void; reject: (error: Error) => void };
type Waiter = { resolve: (worker: Worker) => void; reject: (error: Error) => void };

class Worker {
  private child?: ChildProcessWithoutNullStreams;
  private pending?: Pending;

  constructor(private readonly binary: string) {}

  private start() {
    const child = spawn(this.binary, { stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (this.child !== child || !this.pending) return;
      let reply: Reply;
      try {
        reply = JSON.parse(line);
        if (!reply || typeof reply.ok !== "boolean") throw new Error("invalid worker reply");
      } catch {
        this.stop(new RecollWorkerFailure("invalid worker reply"));
        return;
      }
      const pending = this.pending;
      this.pending = undefined;
      if (reply.ok) pending.resolve(reply);
      else pending.reject(new RecollQueryError(reply.code));
    });
    const broken = () => {
      if (child === this.child) this.stop(new RecollWorkerFailure("Recoll worker stopped"));
    };
    child.stderr.resume();
    child.stdin.on("error", broken);
    child.once("error", broken);
    child.once("close", broken);
    return child;
  }

  stop(error: Error): void {
    const child = this.child;
    this.child = undefined;
    if (child) {
      child.stdin.destroy();
      child.kill("SIGKILL");
    }
    const pending = this.pending;
    this.pending = undefined;
    pending?.reject(error);
  }

  async send<T>(request: Request): Promise<T> {
    const child = this.child ?? this.start();
    if (this.pending) throw new RecollWorkerFailure("worker already in use");
    return new Promise<T>((resolve, reject) => {
      this.pending = { resolve: (value) => resolve(value as T), reject };
      child.stdin.write(JSON.stringify(request) + "\n");
    });
  }
}

export interface RecollLease {
  confdir: string;
  request<T>(request: Request): Promise<T>;
}

export class RecollPool {
  private readonly workers: Worker[];
  private readonly free: Worker[];
  private readonly waiters: Waiter[] = [];
  private closed = false;

  constructor(binary = process.env.ASK_RECOLL_WORKER || join(dirname(process.execPath), "ask-recoll-worker"),
    size = 2, private readonly timeout = 8000) {
    this.workers = Array.from({ length: size }, () => new Worker(binary));
    this.free = [...this.workers];
  }

  private async borrow(signal?: AbortSignal): Promise<Worker> {
    signal?.throwIfAborted();
    if (this.closed) throw new RecollWorkerFailure("Recoll pool closed");
    const free = this.free.pop();
    if (free) return free;
    let waiter: Waiter | undefined;
    const abort = () => {
      if (waiter) {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        waiter.reject(signal!.reason);
      }
    };
    try {
      return await new Promise((resolve, reject) => {
        waiter = { resolve, reject };
        this.waiters.push(waiter);
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
      });
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  async run<T>(confdir: string, resolveGeneration: boolean, callback: (lease: RecollLease) => Promise<T>,
    signal?: AbortSignal): Promise<T> {
    const worker = await this.borrow(signal);
    const deadline = performance.now() + this.timeout;
    let expired: Error | undefined;
    let began = false;
    const invalidate = (reason: Error) => {
      expired = reason;
      worker.stop(reason);
    };
    const timer = setTimeout(() => invalidate(new RecollTimeout()), this.timeout);
    const abort = () => invalidate(signal!.reason);
    signal?.addEventListener("abort", abort, { once: true });
    const request = <V>(command: Request): Promise<V> => {
      signal?.throwIfAborted();
      if (this.closed) throw new RecollWorkerFailure("Recoll pool closed");
      if (expired) throw expired;
      if (performance.now() >= deadline) {
        const error = new RecollTimeout();
        invalidate(error);
        throw error;
      }
      return worker.send<V>(command);
    };
    try {
      const opened = await request<{ resolved_confdir: string }>({ op: "begin", confdir, resolve_generation: resolveGeneration });
      began = true;
      const result = await callback({ confdir: opened.resolved_confdir, request });
      await request({ op: "end" });
      began = false;
      return result;
    } catch (error) {
      // An interrupted process has already released its lease. A live worker
      // must acknowledge the end before it can be lent to another request.
      if (began && !expired && !(error instanceof RecollWorkerFailure) && !this.closed) {
        try {
          await request({ op: "end" });
        } catch {
          worker.stop(new RecollWorkerFailure("could not release Recoll lease"));
        }
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (!this.closed) {
        const next = this.waiters.shift();
        if (next) next.resolve(worker);
        else this.free.push(worker);
      }
    }
  }

  close(): void {
    this.closed = true;
    const error = new RecollWorkerFailure("Recoll pool closed");
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
    for (const worker of this.workers) worker.stop(error);
  }
}
