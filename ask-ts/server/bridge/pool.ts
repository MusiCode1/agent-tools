import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

export class WorkerTimeout extends Error {}
export class WorkerFailure extends Error {}

type WorkerRequest =
  | { op: "cli"; argv: string[]; env_overrides: { ASK_SOURCES: string | null }; inherit: boolean }
  | { op: "capabilities" }
  | { op: "sessions_delayed" }
  | { op: "recoll_fields"; term: string };

type Running = {
  reply: (value: unknown) => void; fail: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

class Worker {
  private child?: ChildProcessWithoutNullStreams;
  private running?: Running;

  constructor(private readonly ask: string, private readonly script: string) {}

  private start(): ChildProcessWithoutNullStreams {
    const child = spawn(process.env.ASK_WEB_PYTHON ?? "python3", [this.script, "cli", this.ask], {
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (this.child !== child || !this.running) return;
      try {
        const response = JSON.parse(line);
        if (!Object.hasOwn(response, "result")) throw new WorkerFailure();
        this.settle()?.reply(response.result);
      } catch {
        this.settle()?.fail(new WorkerFailure());
      }
    });
    child.stderr.resume();
    child.stdin.on("error", () => this.broken(child));
    child.once("error", () => this.broken(child));
    child.once("exit", () => this.broken(child));
    return child;
  }

  private settle(): Running | undefined {
    const running = this.running;
    this.running = undefined;
    if (running) clearTimeout(running.timer);
    return running;
  }

  private broken(child: ChildProcessWithoutNullStreams): void {
    if (this.child !== child) return;
    this.settle()?.fail(new WorkerFailure());
    this.close();
  }

  private kill(): void {
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    child.stdin.destroy();
    // The Recoll subprocess belongs to this dedicated process group.
    try {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }

  close(): void {
    this.settle()?.fail(new WorkerFailure());
    this.kill();
  }

  run<T>(request: WorkerRequest, timeout: number): Promise<T> {
    return new Promise((reply, fail) => {
      const child = this.child ?? this.start();
      const timer = setTimeout(() => {
        this.settle()?.fail(new WorkerTimeout());
        this.kill();
      }, timeout);
      this.running = { reply: (value) => reply(value as T), fail, timer };
      child.stdin.write(JSON.stringify(request) + "\n");
    });
  }
}

export class Pool {
  private readonly workers: Worker[];
  private readonly free: Worker[];
  private readonly waiters: Array<{ use: (worker: Worker) => void; fail: (error: Error) => void }> = [];
  private closed = false;

  constructor(ask: string, script: string, size = 4) {
    this.workers = Array.from({ length: size }, () => new Worker(ask, script));
    this.free = [...this.workers];
  }

  async run<T>(request: WorkerRequest, timeout = 30_000): Promise<T> {
    if (this.closed) throw new WorkerFailure();
    const worker = this.free.pop() ?? await new Promise<Worker>((use, fail) => { this.waiters.push({ use, fail }); });
    try {
      return await worker.run<T>(request, timeout);
    } finally {
      if (!this.closed) {
        const next = this.waiters.shift();
        if (next) next.use(worker);
        else this.free.push(worker);
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter.fail(new WorkerFailure());
    for (const worker of this.workers) worker.close();
  }
}
