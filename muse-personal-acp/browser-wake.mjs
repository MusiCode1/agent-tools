#!/usr/bin/env node
// Run on the Chrome host with Node 22.4+ and a signed-in profile:
// node browser-wake.mjs <local Chrome debugging port>
// Probes the web UI only. Verify actual availability separately over the gadget link.
import { setTimeout as sleep } from "node:timers/promises";

async function openMuse(port) {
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
    const nav = await send("Page.navigate", { url: "https://muse.ai/" }, sessionId);
    if (nav.errorText) return "navigation failed";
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

try {
  const state = await openMuse(Number(process.argv[2]));
  console.log("Muse web:", state);
  if (state !== "composer visible") process.exitCode = 1;
} catch {
  console.error("Could not complete the temporary Muse tab check.");
  process.exitCode = 2;
}
