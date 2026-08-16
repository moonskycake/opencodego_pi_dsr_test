/**
 * personas.ts — DeepSeek 思维模式路由的 persona 与引导文本
 *
 * 来源（忠实移植，不跑偏）：
 *  - dsh-router-standard v0.3.0（yjh051108/dsh-routing-suite 的 preset 子模块）
 *    WEAK_FLASH(w7) / WEAK_PRO(w6c) / GUIDE_WEAK / GUIDE_DEEP / isComplexTask
 *    —— P11/P23/P24 实测：Flash 需要重锚（+5.67，锚把单任务完成率拉到 100%），
 *       Pro 加锚有害（suite-full 83% < naked 87.5%），只留 spec 句 + 分类指令。
 *  - v4-flash-godmode-opencode-go（SheberDavid）：WEAK_FLASH 的 opencode-go 适配版，
 *    在 w7 基础上补"决策闭环"（每个推理块以决策或信息需求结尾）。
 *  - dsh-mode-boost v0.1.0（yjh051108）：第 3 轮起 boost 重分类引导（多轮路由 69%→88%）、
 *    首条寒暄让位（不注入）、复杂任务有向深度引导。
 */

/** Flash 重锚 persona（w7 + 决策闭环，opencode-go 适配版）。
 *  锚：分类 + 回顾/续接 + 反跑题 + 深度思考 + 决策闭环。 */
export const WEAK_FLASH =
  "You are a helpful assistant.\n"
  + "Before acting, decide the task type (build or fix) and adopt the matching "
  + "style: build → hands-on production; fix → inspect-and-plan.\n"
  + "Before acting, briefly review what you have already done in this session and "
  + "continue from where you left off; do not repeat completed steps. Do not run "
  + "environment checks (echo, whoami, uname, node --version, date) or exhaustive "
  + "grep/glob scans.\n"
  + "Think deeply about the architecture, edge cases, and integration points "
  + "before writing. Do not spend reasoning on the environment or tooling. "
  + "Produce when your information is complete, and end each reasoning block with "
  + "a decision or an information need.";

/** Pro 轻量 persona（w6c）。P24：few-shot/回顾/收敛锚对 Pro 有害。 */
export const WEAK_PRO =
  "You are a helpful software engineer assistant.\n"
  + "Before acting, decide the task type (build or fix) and adopt the matching "
  + "style: build → hands-on production; fix → inspect-and-plan.";

/** 锚定模式首轮 persona（dsh-anchored-standard 的 Minimal 句，逐字一致）。
 *  首轮只保留此句，剥离一切自动注入（AGENTS.md/记忆/其他扩展），
 *  让首轮轨迹偏向协作深思（we）而非 standard-like（let me）。
 *  第 2 轮起恢复完整上下文与正常 persona 注入。 */
export const MINIMAL_PERSONA = "You are a helpful software engineer assistant.";

/** 近场引导 —— 简单任务：快速收敛版（1 步零浪费）。 */
export const GUIDE_WEAK =
  "\nRouter: classify this task (build or fix) now, then adopt the matching style — "
  + "build: direct production; fix: inspect-first. Think deeply first, then commit and act.";

/** 近场引导 —— 复杂任务：有向深度版（架构/边界/集成点，信息驱动停止）。 */
export const GUIDE_DEEP =
  "\nRouter: classify this task (build or fix) now, then adopt the matching style — "
  + "build: direct production; fix: inspect-first. Think deeply about the architecture, "
  + "edge cases, and integration points. Do not spend reasoning on the environment or "
  + "tooling. Produce when your information is complete. End each reasoning block with "
  + "a decision or an information need.";

/** 近场引导 —— 第 3 轮起：boost 重分类（勿沿用上轮风格）。 */
export const GUIDE_BOOST =
  "\nRouter: this is a new task — reclassify it (build or fix) now and adopt the matching "
  + "style; do not carry over the previous task's style.";

/** 复杂度启发式（dsh-router-standard v19 原版移植）：长任务或架构措辞 → 复杂。 */
const COMPLEX_RE =
  /(重构|架构|全面|详细|设计|系统|优化|分析|survey|overview|architecture|refactor|comprehensive|detailed|design|system|optimize|analyze)/i;

export function isComplexTask(text: string): boolean {
  return typeof text === "string" && (text.length > 120 || COMPLEX_RE.test(text));
}

/** 寒暄/无任务检测（dsh-mode-boost「整体让位」）：首条消息无任务则不注入。 */
const CHITCHAT_RE =
  /^(你好|您好|hello|hi|hey|在吗|谢谢|感谢|拜拜|再见|ok|好的|嗯|测试|test|who are you|help)/i;

export function isChitChat(text: string): boolean {
  const t = (text || "").trim();
  if (!t) return true;
  return t.length < 20 && CHITCHAT_RE.test(t);
}

/** 模型判定：Flash 家族（deepseek-v4-flash 等）。 */
export function isFlashModel(modelId: string): boolean {
  return typeof modelId === "string" && /flash/i.test(modelId);
}

/** 只路由 DeepSeek 模型，其他模型（gpt-5.x 等）零干扰。 */
export function isDeepSeekModel(modelId: string): boolean {
  return typeof modelId === "string" && /deepseek/i.test(modelId);
}
