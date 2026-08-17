/**
 * deepseek-router — pi 版思维模式路由扩展
 *
 * 移植自 dsh-routing-suite（dsh-router-standard + dsh-mode-boost），
 * 用 pi 原生机制实现 dsh 的三大机制：
 *
 *  1. persona 注入（每轮）—— before_agent_start 返回 systemPrompt 追加
 *     Flash → WEAK_FLASH（重锚），Pro → WEAK_PRO（轻量），其他模型不注入
 *  2. 近场引导（每条用户消息后一条固定文本）—— before_agent_start 返回 message
 *     前 2 轮按任务复杂度选 GUIDE_WEAK/GUIDE_DEEP，第 3 轮起 GUIDE_BOOST 重分类
 *  3. 寒暄让位 —— 首条消息是寒暄/无任务时不注入（mode-boost 实测）
 *
 * 使用：
 *  /dsr on     启用（写 config.json，之后所有会话自动生效）
 *  /dsr off    停用
 *  /dsr anchor on  启用首轮锚定（Minimal persona + 首轮工具面收窄 read/bash）
 *  /dsr status 查看状态 + 当前模型 + 会话轮次
 *
 * resume-safe 约定：轮次与锚定状态均从 durable 分支推导/播种——
 *   - turnCount 在 session_start 时用分支里的真实 user 消息数播种，
 *     resume/fork 会话继承历史轮次，不会从 0 重来
 *   - 锚定只在「分支无 assistant 消息」的新会话首个真实任务轮触发，
 *     resume/fork 的中途会话不会被剥成 Minimal
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  WEAK_FLASH,
  WEAK_PRO,
  MINIMAL_PERSONA,
  GUIDE_WEAK,
  GUIDE_DEEP,
  GUIDE_BOOST,
  isComplexTask,
  isChitChat,
  isFlashModel,
  isDeepSeekModel,
} from "./personas";

const CONFIG_PATH = fileURLToPath(new URL("./config.json", import.meta.url));
/** 同一 hook 链检测重复加载；不进入 Minimal-exact 锚定轮。 */
const PERSONA_MARKER = "# Reasoning-mode persona (deepseek-router)";

/** provider payload 中本扩展关心的字段。 */
interface ProviderPayload {
  system?: unknown;
  messages?: unknown[];
  tools?: unknown;
}

/** 从 provider payload 的 tools 里按名字提取工具条目（复用 pi 生成的 schema，
 *  不手写形状）：OpenAI 风格 { type:"function", function:{name,...} }，
 *  Anthropic 风格 { name, input_schema }。找不到返回 undefined。 */
function extractTool(tools: unknown, toolName: string): Record<string, unknown> | undefined {
  if (!Array.isArray(tools)) return undefined;
  for (const tool of tools) {
    if (typeof tool !== "object" || tool === null) continue;
    const entry = tool as Record<string, unknown>;
    const fn = entry.function;
    if (typeof fn === "object" && fn !== null && (fn as Record<string, unknown>).name === toolName) {
      return entry;
    }
    if (entry.name === toolName && entry.input_schema && typeof entry.input_schema === "object") {
      return entry;
    }
  }
  return undefined;
}

export default function (pi: ExtensionAPI) {
  let enabled = false;
  let anchorMode = false;
  // 会话 id -> 真实用户消息轮次（session_start 从 durable 分支播种，resume/fork 继承历史）
  const turnCount = new Map<string, number>();
  // 会话 id -> 锚定轮待剥离标志（before_agent_start 置位，before_provider_request 消费，
  // turn_end/agent_end 兜底清除，防止锚定轮异常时残留到下一轮）
  const pendingAnchor = new Map<string, boolean>();

  function loadConfig(): void {
    try {
      const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
      enabled = raw.enabled === true;
      anchorMode = raw.anchorMode === true;
    } catch {
      enabled = false;
      anchorMode = false;
    }
  }

  function saveConfig(): void {
    try {
      writeFileSync(CONFIG_PATH, JSON.stringify({ enabled, anchorMode }, null, 2), "utf-8");
    } catch {
      /* 只读目录时忽略，状态本次会话有效 */
    }
  }

  /** 从 user message content 提取文本；图片等非文本块不参与寒暄判定。 */
  function messageText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        const text = (part as { text?: unknown } | null)?.text;
        return typeof text === "string" ? text : "";
      })
      .join(" ");
  }

  /** 分支里的真实任务轮数：custom_message 不计，历史寒暄也不消耗锚定窗口。 */
  function countTaskTurns(ctx: ExtensionContext): number {
    return ctx.sessionManager.getBranch().filter((entry) => {
      if (entry.type !== "message" || entry.message.role !== "user") return false;
      return !isChitChat(messageText(entry.message.content));
    }).length;
  }

  function rebuildTurnState(ctx: ExtensionContext): void {
    const sessionId = ctx.sessionManager.getSessionId();
    pendingAnchor.delete(sessionId);
    turnCount.set(sessionId, countTaskTurns(ctx));
  }

  /** 分支里是否已有 assistant 消息（think1 已落地 / resume / fork 的历史）。 */
  function hasAssistantMessage(ctx: ExtensionContext): boolean {
    return ctx.sessionManager
      .getBranch()
      .some((e) => e.type === "message" && e.message.role === "assistant");
  }

  // ── 开关命令 ─────────────────────────────────────────────
  pi.registerCommand("dsr", {
    description: "DeepSeek 思维模式路由：/dsr on|off|anchor on|off|status（Flash 重锚 / Pro 轻量 + 近场引导 + 可选首轮锚定）",
    handler: async (args, ctx) => {
      const parts = (args || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
      const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown";
      const cmd = parts[0] ?? "";
      const arg = parts[1] ?? "";
      if (cmd === "on") {
        enabled = true;
        saveConfig();
        ctx.ui.notify(`DeepSeek router 已启用（当前模型 ${model}）`, "info");
      } else if (cmd === "off") {
        enabled = false;
        saveConfig();
        ctx.ui.notify("DeepSeek router 已停用", "info");
      } else if (cmd === "anchor") {
        if (arg === "on") {
          anchorMode = true;
          saveConfig();
          ctx.ui.notify("首轮锚定模式已启用（第 1 轮 Minimal persona + read/bash 工具面，第 2 轮起恢复）", "info");
        } else if (arg === "off") {
          anchorMode = false;
          saveConfig();
          ctx.ui.notify("首轮锚定模式已停用", "info");
        } else {
          ctx.ui.notify(`首轮锚定模式: ${anchorMode ? "ON" : "OFF"}`, "info");
        }
      } else if (cmd === "status") {
        const sessionId = ctx.sessionManager.getSessionId();
        // anchor 三态：OFF / ON（待命，需 enabled）/ ON（生效）
        const anchorState = !anchorMode ? "OFF" : enabled ? "ON(生效)" : "ON(待命，需 enabled)";
        ctx.ui.notify(
          `DeepSeek router: ${enabled ? "ON" : "OFF"} | anchor: ${anchorState} | 模型 ${model} | 本轮次 ${turnCount.get(sessionId) ?? 0}`,
          "info",
        );
      } else {
        ctx.ui.notify("用法: /dsr on | off | anchor on | anchor off | status", "warning");
      }
    },
  });

  // ── 状态恢复（重启/新会话自动生效） ─────────────────────────
  // turnCount 从 durable 分支播种：resume/fork 会话继承历史任务轮次，
  // 历史寒暄不计；锚定窗口（turn===0）留给真正的首个任务轮。
  pi.on("session_start", async (_event, ctx) => {
    loadConfig();
    turnCount.clear();
    pendingAnchor.clear();
    rebuildTurnState(ctx);
  });

  // /tree 切换不会触发 session_start；按当前分支重建轮次，避免沿用旧分支状态。
  pi.on("session_tree", async (_event, ctx) => {
    rebuildTurnState(ctx);
  });

  // ── 核心：persona + 近场引导注入 ───────────────────────────
  pi.on("before_agent_start", async (event, ctx) => {
    if (!enabled) return;
    const modelId = ctx.model?.id ?? "";
    if (!isDeepSeekModel(modelId)) return; // 只路由 DeepSeek，其他模型零干扰
    // 重复安装/重复引用时，第一个实例已写 marker，后续实例整轮让位，
    // 避免 persona 与 dsr-guide 双重注入。Minimal-exact 锚定轮不带 marker，
    // 但重复执行其替换/过滤操作是幂等的。
    if (event.systemPrompt.includes(PERSONA_MARKER)) return;

    const sessionId = ctx.sessionManager.getSessionId();
    const turn = turnCount.get(sessionId) ?? 0;

    // 首轮寒暄/无任务 → 整体让位（mode-boost：deep persona 套聊天 → 长思维链），
    // 且不消耗轮次计数：锚定窗口（turn===0）留给下一个真实任务轮，
    // 避免「首条寒暄、第 2 条才是真任务」时 anchor 永久失效。
    if (turn === 0 && isChitChat(event.prompt)) return;

    turnCount.set(sessionId, turn + 1);

    // 锚定模式：仅「新会话首个真实任务轮」生效——分支无 assistant 消息，
    // resume/fork 的中途会话（有历史）不会被剥成 Minimal。
    // before_agent_start 返回 systemPrompt 替换当轮（pi 原生机制），
    // 同时置 pendingAnchor 让 before_provider_request 兑底剥离 + 工具面收窄。
    // 第 2 轮起恢复正常注入（persona + 引导）。
    if (anchorMode && turn === 0 && !hasAssistantMessage(ctx)) {
      pendingAnchor.set(sessionId, true);
      return { systemPrompt: MINIMAL_PERSONA };
    }

    const persona = isFlashModel(modelId) ? WEAK_FLASH : WEAK_PRO;
    // 近场引导：前 2 轮按复杂度，第 3 轮起 boost 重分类
    const guide =
      turn < 2
        ? isComplexTask(event.prompt)
          ? GUIDE_DEEP
          : GUIDE_WEAK
        : GUIDE_BOOST;

    return {
      systemPrompt: `${event.systemPrompt}\n\n${PERSONA_MARKER}\n${persona}`,
      message: { customType: "dsr-guide", content: guide, display: false },
    };
  });

  // ── 锚定模式：首轮把 system 剥为 Minimal 句 + 工具面收窄为 read/bash ──
  // 依赖关系：anchor 是 enabled 的子功能（主开关 → 子开关）；
  // 模型闸门由 pendingAnchor 设置路径保证（非 deepseek 不会置位）。
  // 工具收窄复用 pi 生成的工具条目（形状/描述/参数 100% 一致）——这是
  // dsh-anchored-standard 实测的决定性杠杆（Minimal 工具面 5/5 锚定，
  // 标准 schema 11/11 落回 standard-like），仅剥 persona 不够。
  pi.on("before_provider_request", (event, ctx) => {
    if (!enabled || !anchorMode) return;
    const sessionId = ctx.sessionManager.getSessionId();
    if (!pendingAnchor.get(sessionId)) return;
    pendingAnchor.delete(sessionId); // 只处理一次（首轮）
    const payload = event.payload as ProviderPayload | null;
    if (!payload || typeof payload !== "object") return;

    // 1) system 剥离：独立 system 字段 + messages 里的 system/developer 消息
    if (typeof payload.system === "string") payload.system = MINIMAL_PERSONA;
    if (Array.isArray(payload.messages)) {
      for (const entry of payload.messages) {
        const e = entry as { role?: string; content?: unknown } | null;
        if (e && (e.role === "system" || e.role === "developer") && typeof e.content === "string") {
          e.content = MINIMAL_PERSONA;
        }
      }
    }

    // 2) 工具面收窄：只留 read（+ bash，若 pi 提供了）。找不到 read 则放弃
    //    过滤（绝不自造 pi 执行不了的工具，降级为仅 persona 锚定）。
    const readTool = extractTool(payload.tools, "read");
    if (readTool) {
      const bashTool = extractTool(payload.tools, "bash");
      payload.tools = bashTool ? [readTool, bashTool] : [readTool];
    }
  });

  // ── 兜底清除：锚定轮若在发出请求前异常终止，防止标志残留到下一轮 ──
  pi.on("turn_end", async () => {
    pendingAnchor.clear();
  });
  pi.on("agent_end", async () => {
    pendingAnchor.clear();
  });
}
