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
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  WEAK_FLASH,
  WEAK_PRO,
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
  // 会话 id -> 真实用户消息轮次（session_start 时清空）
  const turnCount = new Map<string, number>();

  function loadConfig(): void {
    try {
      const raw = readFileSync(CONFIG_PATH, "utf-8");
      enabled = JSON.parse(raw).enabled === true;
    } catch {
      enabled = false;
    }
  }

  function saveConfig(): void {
    try {
      writeFileSync(CONFIG_PATH, JSON.stringify({ enabled }, null, 2), "utf-8");
    } catch {
      /* 只读目录时忽略，状态本次会话有效 */
    }
  }

  // ── 开关命令 ─────────────────────────────────────────────
  pi.registerCommand("dsr", {
    description: "DeepSeek 思维模式路由：/dsr on|off|status（Flash 重锚 / Pro 轻量 + 近场引导）",
    handler: async (args, ctx) => {
      const arg = (args || "").trim().toLowerCase();
      const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown";
      if (arg === "on") {
        enabled = true;
        saveConfig();
        ctx.ui.notify(`DeepSeek router 已启用（当前模型 ${model}）`, "info");
      } else if (arg === "off") {
        enabled = false;
        saveConfig();
        ctx.ui.notify("DeepSeek router 已停用", "info");
      } else if (arg === "status") {
        const sessionId = ctx.sessionManager.getSessionId();
        ctx.ui.notify(
          `DeepSeek router: ${enabled ? "ON" : "OFF"} | 模型 ${model} | 本轮次 ${turnCount.get(sessionId) ?? 0}`,
          "info",
        );
      } else {
        ctx.ui.notify("用法: /dsr on | off | status", "warn");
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
    turnCount.set(sessionId, turn + 1);

    // 首轮寒暄/无任务 → 整体让位（mode-boost：deep persona 套聊天 → 长思维链）
    if (turn === 0 && isChitChat(event.prompt)) return;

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
}
