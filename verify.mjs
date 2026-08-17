import { execSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

function findPiRoot() {
  const candidates = [];
  if (process.env.PI_PACKAGE_PATH) candidates.push(process.env.PI_PACKAGE_PATH);
  candidates.push(resolve(import.meta.dirname, "node_modules", "@earendil-works", "pi-coding-agent"));
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir) candidates.push(resolve(dir, "node_modules", "@earendil-works", "pi-coding-agent"));
  }
  try {
    const globalRoot = execSync("npm root -g", { encoding: "utf8" }).trim();
    candidates.push(join(globalRoot, "@earendil-works", "pi-coding-agent"));
  } catch {
    // Continue with explicit/local/PATH candidates.
  }
  const found = candidates.find((dir) => existsSync(join(dir, "dist", "index.js")));
  if (!found) {
    throw new Error("Cannot locate pi. Set PI_PACKAGE_PATH to @earendil-works/pi-coding-agent.");
  }
  return found;
}

const piRoot = findPiRoot();
const jitiUrl = pathToFileURL(join(piRoot, "node_modules", "jiti", "lib", "jiti-static.mjs")).href;
const { createJiti } = await import(jitiUrl);
const jiti = createJiti(import.meta.url, {
  moduleCache: false,
  alias: {
    "@earendil-works/pi-coding-agent": pathToFileURL(join(piRoot, "dist", "index.js")).href,
  },
});

const work = mkdtempSync(join(tmpdir(), "deepseek-router-verify-"));
copyFileSync(resolve(import.meta.dirname, "index.ts"), join(work, "index.ts"));
copyFileSync(resolve(import.meta.dirname, "personas.ts"), join(work, "personas.ts"));
writeFileSync(join(work, "config.json"), JSON.stringify({ enabled: true, anchorMode: true }));

let failures = 0;
let passes = 0;
function check(name, condition, detail = "") {
  if (condition) {
    passes++;
    console.log(`  OK ${name}`);
  } else {
    failures++;
    console.log(`  FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}

try {
  const loaded = await jiti.import(join(work, "index.ts"), { default: true });
  const factory = loaded?.default ?? loaded;
  check("extension factory loads", typeof factory === "function");

  const handlers = new Map();
  const commands = new Map();
  const pi = {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
    registerCommand(name, options) {
      commands.set(name, options);
    },
  };
  factory(pi);

  const emit = async (eventName, event, ctx) => {
    let result;
    for (const handler of handlers.get(eventName) ?? []) {
      const next = await handler(event, ctx);
      if (next !== undefined) result = next;
    }
    return result;
  };

  let sessionId = "s1";
  let branch = [];
  const notifications = [];
  const ctx = () => ({
    model: { provider: "deepseek", id: "deepseek-v4-flash" },
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => branch,
    },
    ui: {
      notify: (message, type) => notifications.push({ message, type }),
    },
  });
  const message = (role, text) => ({
    type: "message",
    message: { role, content: [{ type: "text", text }] },
  });
  const status = async () => {
    notifications.length = 0;
    await commands.get("dsr").handler("status", ctx());
    return notifications.at(-1)?.message ?? "";
  };

  check("registers session_tree", handlers.has("session_tree"));
  check("registers six lifecycle hooks", handlers.size === 6, [...handlers.keys()].join(","));
  check("registers /dsr", commands.has("dsr"));

  console.log("== historical chit-chat and marker ==");
  branch = [message("user", "你好"), message("assistant", "你好")];
  await emit("session_start", { type: "session_start", reason: "resume" }, ctx());
  check("historical greeting does not consume task turn", (await status()).includes("本轮次 0"));

  const routed = await emit(
    "before_agent_start",
    { prompt: "继续修复登录 bug", systemPrompt: "BASE" },
    ctx(),
  );
  check("persona contains marker", routed?.systemPrompt?.includes("# Reasoning-mode persona (deepseek-router)"));
  const duplicate = await emit(
    "before_agent_start",
    { prompt: "继续修复登录 bug", systemPrompt: routed.systemPrompt },
    ctx(),
  );
  check("duplicate instance yields to marker", duplicate === undefined);
  check("marker-yield does not advance turn", (await status()).includes("本轮次 1"));

  console.log("== session_tree branch rebuild ==");
  branch = [
    message("user", "你好"),
    message("assistant", "你好"),
    message("user", "修复 bug"),
    message("assistant", "done"),
    message("user", "写一个工具"),
    message("assistant", "done"),
  ];
  await emit("session_tree", { type: "session_tree", newLeafId: "leaf-2" }, ctx());
  check("tree rebuild counts non-chat tasks", (await status()).includes("本轮次 2"));

  console.log("== session_tree clears pending anchor ==");
  sessionId = "s2";
  branch = [];
  await emit("session_start", { type: "session_start", reason: "new" }, ctx());
  const anchor = await emit(
    "before_agent_start",
    { prompt: "写一个网站", systemPrompt: "BASE" },
    ctx(),
  );
  check("fresh task enters Minimal anchor", anchor?.systemPrompt === "You are a helpful software engineer assistant.");
  branch = [message("user", "其他分支任务"), message("assistant", "done")];
  await emit("session_tree", { type: "session_tree", newLeafId: "leaf-other" }, ctx());
  const untouched = {
    system: "FULL",
    messages: [{ role: "system", content: "FULL" }],
    tools: [
      { type: "function", function: { name: "read" } },
      { type: "function", function: { name: "write" } },
      { type: "function", function: { name: "bash" } },
    ],
  };
  await emit("before_provider_request", { type: "before_provider_request", payload: untouched }, ctx());
  check("old branch pending anchor is cleared", untouched.system === "FULL" && untouched.tools.length === 3);

  console.log("== anchor payload filtering ==");
  sessionId = "s3";
  branch = [];
  await emit("session_start", { type: "session_start", reason: "new" }, ctx());
  await emit("before_agent_start", { prompt: "写一个网站", systemPrompt: "BASE" }, ctx());
  const payload = {
    system: "FULL",
    messages: [
      { role: "system", content: "FULL" },
      { role: "user", content: "写一个网站" },
    ],
    tools: [
      { type: "function", function: { name: "read" } },
      { type: "function", function: { name: "write" } },
      { type: "function", function: { name: "bash" } },
    ],
  };
  await emit("before_provider_request", { type: "before_provider_request", payload }, ctx());
  check("anchor strips system", payload.system === "You are a helpful software engineer assistant.");
  check("anchor keeps read and bash only", payload.tools.map((t) => t.function.name).join(",") === "read,bash");

  const manifest = JSON.parse(readFileSync(resolve(import.meta.dirname, "package.json"), "utf8"));
  check("package declares pi extension", manifest.pi?.extensions?.includes("./index.ts"));
  check("package has pi-package keyword", manifest.keywords?.includes("pi-package"));
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
