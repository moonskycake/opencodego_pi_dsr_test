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
 *  /dsr status 查看状态 + 当前模型 + 轮次
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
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

export default function (pi: ExtensionAPI) {
  let enabled = false;
  let anchorMode = false;
  // 会话 id -> 真实用户消息轮次（session_start 时清空）
  const turnCount = new Map<string, number>();
  // 会话 id -> 锚定模式首轮待剥离标志（before_agent_start 置位，before_provider_request 消费）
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
          ctx.ui.notify("首轮锚定模式已启用（第 1 轮 Minimal persona 剥离注入，第 2 轮起恢复）", "info");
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
        ctx.ui.notify("用法: /dsr on | off | anchor on | anchor off | status", "warn");
      }
    },
  });

  // ── 状态恢复（重启/新会话自动生效） ─────────────────────────
  pi.on("session_start", async () => {
    loadConfig();
    turnCount.clear();
  });

  // ── 核心：persona + 近场引导注入 ───────────────────────────
  pi.on("before_agent_start", async (event, ctx) => {
    if (!enabled) return;
    const modelId = ctx.model?.id ?? "";
    if (!isDeepSeekModel(modelId)) return; // 只路由 DeepSeek，其他模型零干扰

    const sessionId = ctx.sessionManager.getSessionId();
    const turn = turnCount.get(sessionId) ?? 0;

    // 首轮寒暄/无任务 → 整体让位（mode-boost：deep persona 套聊天 → 长思维链），
    // 且不消耗轮次计数：锚定窗口（turn===0）留给下一个真实任务轮，
    // 避免「首条寒暄、第 2 条才是真任务」时 anchor 永久失效。
    if (turn === 0 && isChitChat(event.prompt)) return;

    turnCount.set(sessionId, turn + 1);

    // 锚定模式：首轮 system prompt 替换为 Minimal 句（pi 原生机制：
    // before_agent_start 返回的 systemPrompt 替换当轮，保证生效），
    // 同时置 pendingAnchor 让 before_provider_request 兑底剥离——
    // 防 pi-memory 等扩展在 before_agent_start 链之后追加的内容。
    // 第 2 轮起恢复正常注入（persona + 引导）。
    if (anchorMode && turn === 0) {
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
      systemPrompt: event.systemPrompt + "\n\n" + persona,
      message: { customType: "dsr-guide", content: guide, display: false },
    };
  });

  // ── 锚定模式：首轮把 system prompt 替换为 Minimal 句，剥离一切注入 ──
  // 依赖关系：anchor 是 enabled 的子功能（主开关 → 子开关）；
  // 模型闸门由 pendingAnchor 设置路径保证（非 deepseek 不会置位）。
  pi.on("before_provider_request", (event, ctx) => {
    const DEBUG_LOG = fileURLToPath(new URL("./debug.log", import.meta.url));
    if (!enabled || !anchorMode) return;
    const sessionId = ctx.sessionManager.getSessionId();
    const pending = pendingAnchor.get(sessionId);
    try {
      const payload = event.payload as { messages?: unknown[]; system?: unknown } | null;
      const msgs = Array.isArray(payload?.messages) ? payload.messages : null;
      const systemEntries = (msgs ?? [])
        .map((m) => {
          const e = m as { role?: string; content?: unknown };
          return {
            role: e?.role,
            contentIsString: typeof e?.content === "string",
            contentIsArray: Array.isArray(e?.content),
            head: typeof e?.content === "string"
              ? e.content.slice(0, 60)
              : JSON.stringify(e?.content ?? null).slice(0, 60),
          };
        })
        .filter((s) => s.role === "system" || s.role === "developer");
      appendFileSync(
        DEBUG_LOG,
        JSON.stringify({
          t: new Date().toISOString(),
          sessionId,
          pending,
          topKeys: payload ? Object.keys(payload) : null,
          msgCount: msgs?.length ?? null,
          systemEntries,
          payloadSystemType: payload ? typeof (payload as { system?: unknown }).system : null,
        }) + "\n",
      );
    } catch {
      /* 日志失败不影响主流程 */
    }
    if (!pending) return;
    pendingAnchor.delete(sessionId); // 只处理一次（首轮）
    const payload = event.payload as { messages?: unknown[]; system?: string } | null;
    if (!payload || typeof payload !== "object") return;
    const messages = Array.isArray(payload.messages) ? payload.messages : null;
    if (messages) {
      for (const entry of messages) {
        const e = entry as { role?: string; content?: unknown } | null;
        if (e && (e.role === "system" || e.role === "developer") && typeof e.content === "string") {
          e.content = MINIMAL_PERSONA;
        }
      }
    }
    if (typeof payload.system === "string") payload.system = MINIMAL_PERSONA;
    // 替换后验证日志：确认剥离确实到达 provider payload
    try {
      const after = Array.isArray(payload.messages)
        ? payload.messages
            .filter((m) => {
              const e = m as { role?: string };
              return e?.role === "system" || e?.role === "developer";
            })
            .map((m) => {
              const c = (m as { content?: unknown })?.content;
              return typeof c === "string" ? c.slice(0, 60) : "(non-string)";
            })
        : [];
      appendFileSync(
        DEBUG_LOG,
        JSON.stringify({ t: new Date().toISOString(), phase: "after-replace", systemAfter: after }) + "\n",
      );
    } catch {
      /* 日志失败不影响主流程 */
    }
  });
}
