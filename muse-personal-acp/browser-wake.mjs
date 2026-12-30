#!/usr/bin/env node
// Run on the Chrome host with Node 22.4+ and a signed-in profile:
// node browser-wake.mjs <local Chrome debugging port>
// With --wake or --check, read the paired VM id from stdin. Never send a chat message.
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

// Runs inside Chrome. Only a fixed result code leaves the page.
export async function webWake(expected, submit) {
  const url = "https://muse.ai/robots.txt";
  if (location.href !== url || !expected) return 1;
  const headers = { "x-app-id": "hatch-web", accept: "application/json" };
  const options = {
    headers, credentials: "same-origin", redirect: "manual", cache: "no-store",
    signal: AbortSignal.timeout(10000),
  };
  const error = (status) => ({ 401: 10, 403: 12, 429: 13 })[status] ?? 1;
  const session = await fetch("/api/session?vm_state=live", options);
  if (!session.ok) return error(session.status);
  const data = await session.json();
  const state = data.vm_state?.toUpperCase();
  // The site sometimes cannot resolve even a running VM. Only this specific
  // response permits using the SDK's independently pinned id without a web id.
  if ("vm_id" in data || "vmId" in data) {
    if (("vm_id" in data && data.vm_id !== expected) || ("vmId" in data && data.vmId !== expected))
      return 11;
    if (["RUNNING", "READY", "LIVE", "STARTING", "RESUMING"].includes(state)) return 14;
    if (!["SUSPENDED", "STOPPED", "UNKNOWN"].includes(state)) return 12;
  } else if (data.status !== "unavailable" || data.vm_resolution_issue?.kind !== "retryable" || state) {
    return 1;
  }
  if (location.href !== url) return 1;
  if (!submit) return 15;
  const response = await fetch("/api/hatch/vm/wake", {
    ...options,
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ vm_id: expected, retry_count: 0 }),
  });
  return response.ok ? 0 : error(response.status);
}

async function openMuse(port, mode, vm) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid Chrome port");
  const base = "127.0.0.1:" + port;
  const response = await fetch("http://" + base + "/json/version", {
    redirect: "error", signal: AbortSignal.timeout(3000),
  });
  const url = new URL((await response.json()).webSocketDebuggerUrl);
  if (url.protocol !== "ws:" || url.host !== base) throw new Error("Expected local Chrome");
  const socket = new WebSocket(url);
  let id = 0;
  let tab;
  async function send(method, params = {}, sessionId) {
    const current = ++id;
    const result = Promise.withResolvers();
    const onMessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.id !== current) return;
      if (message.error) result.reject(new Error(method + " failed"));
      else result.resolve(message.result);
    };
    socket.addEventListener("message", onMessage);
    const timer = setTimeout(() => result.reject(new Error(method + " timed out")), 12000);
    try {
      socket.send(JSON.stringify({ id: current, method, params, sessionId }));
      return await result.promise;
    } finally {
      clearTimeout(timer);
      socket.removeEventListener("message", onMessage);
    }
  }

  try {
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = () => reject(new Error("Cannot connect to Chrome"));
    });
    tab = await send("Target.createTarget", { url: "about:blank", background: true });
    const { sessionId } = await send("Target.attachToTarget", { ...tab, flatten: true });
    // The app defers loading in a hidden tab. Keep the user's selected tab unchanged.
    await send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId);
    const url = mode ? "https://muse.ai/robots.txt" : "https://muse.ai/";
    const nav = await send("Page.navigate", { url }, sessionId);
    if (nav.errorText) return "navigation failed";
    if (mode) {
      for (let attempt = 0; attempt < 20; attempt++) {
        await sleep(250);
        const { result } = await send("Runtime.evaluate", {
          expression: `location.href === ${JSON.stringify(url)} && document.readyState === "complete"`,
          returnByValue: true,
        }, sessionId);
        if (result.value !== true) continue;
        const { result: answer } = await send("Runtime.evaluate", {
          expression: `(${webWake})(${JSON.stringify(vm)}, ${mode === "--wake"})`,
          awaitPromise: true, returnByValue: true,
        }, sessionId);
        return answer.value ?? 1;
      }
      return 1;
    }
    for (let attempt = 0; attempt < 12; attempt++) {
      await sleep(1000);
      const { result } = await send("Runtime.evaluate", {
        expression: `(() => {
          if (location.origin !== "https://muse.ai") return "pending";
          if (document.querySelector("input[autocomplete=username],input[type=email],input[type=password]")?.offsetWidth ||
              /log in or create an account|mobile number or email|התחברות או יצירת חשבון|מספר נייד או/i.test(document.body?.innerText))
            return "login required";
          if (/something went wrong|משהו השתבש/i.test(document.body?.innerText)) return "site error";
          return document.querySelector("textarea,[contenteditable=true]")?.offsetWidth ? "composer visible" : "pending";
        })()`,
        returnByValue: true,
      }, sessionId);
      if (result.value === "composer visible" && attempt < 7) continue;
      if (result.value && result.value !== "pending") return result.value;
    }
    return "no visible composer";
  } finally {
    try {
      if (tab && !(await send("Target.closeTarget", tab)).success) throw new Error("Tab still open");
    } finally {
      socket.close();
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const mode = process.argv[3];
    if (mode && !["--check", "--wake"].includes(mode)) throw new Error("Invalid mode");
    const vm = mode ? readFileSync(0, "utf8").trim() : "";
    if (mode && (!vm || vm.length > 512)) throw new Error("Invalid VM id");
    const state = await openMuse(Number(process.argv[2]), mode, vm);
    if (mode) {
      process.exitCode = Number.isInteger(state) ? state : 1;
    } else {
      console.log("Muse web:", state);
      if (state !== "composer visible") process.exitCode = 1;
    }
  } catch {
    console.error("Could not complete the temporary Muse tab check.");
    process.exitCode = 2;
  }
}
