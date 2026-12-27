/** Runs one read command. A command that fails, hangs or prints nothing useful is an error with its last words. */
export async function run(command: string[], input = "", timeout = 180_000): Promise<string> {
  const p = Bun.spawn(command, { stdin: new Blob([input]), stdout: "pipe", stderr: "pipe", timeout });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(p.signalCode ? `stopped after ${timeout / 1000} seconds` : err.trim().split("\n").at(-1) || `exit code ${code}`);
  return out;
}
