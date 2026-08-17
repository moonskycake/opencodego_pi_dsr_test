# deepseek-router for Pi (opencode-go)

> Pi 版 DeepSeek 思维模式路由：让 opencode-go 的 DeepSeek V4 Flash 从「鬼模式」（思考浅、草草动手）切换到「神模式」（深度规划、高质量交付）。

## 这是什么

一个 [Pi coding agent](https://github.com/earendil-works/pi-mono) 扩展。把 [dsh-routing-suite](https://github.com/yjh051108/dsh-routing-suite) 研究里为 DeepSeek 模型标定的最优引导（P11/P23/P24 实测），用 pi 原生扩展机制实现：

- **Flash** → 重锚 persona（分类 + 回顾 + 反跑题 + 深度思考 + 决策闭环），单任务完成率 0% → 100%（P23）
- **Pro** → 轻量 persona（spec 句 + 分类指令），P24 实测 Pro 加锚反而有害
- **近场引导** → 每条用户消息后注入一条固定引导（简单任务快速收敛 / 复杂任务有向深度 / 第 3 轮起重分类）
- **寒暄让位** → 首条消息是聊天时不注入（mode-boost 实测：persona 套在聊天上 → 长思维链），且不消耗轮次计数，锚定窗口留给下一个真实任务轮
- **首轮锚定（可选）** → `/dsr anchor on` 后首个真实任务轮把 system prompt 替换为 Minimal 句（46 字符）并**把工具面收窄为 read + bash**（复用 pi 生成的 schema），剥离 AGENTS.md/记忆/其他扩展注入，第 2 轮起恢复

## 安装

本仓库是标准 pi package（`package.json` 的 `pi.extensions` manifest），推荐直接从 Git 安装：

```bash
# 用户级安装
pi install git:github.com/moonskycake/opencodego_pi_dsr_test

# 或项目级安装（写入 .pi/settings.json，可随仓库共享）
pi install -l git:github.com/moonskycake/opencodego_pi_dsr_test
```

手动方式（备选）：

```bash
# 在仓库根目录执行
mkdir -p "$PI_CODING_AGENT_DIR/extensions/deepseek-router"
cp index.ts personas.ts README.md LICENSE "$PI_CODING_AGENT_DIR/extensions/deepseek-router/"
```

安装后执行 `/reload` 或重启 pi。**包安装与手动复制只能选一种**；如果已有 `$PI_CODING_AGENT_DIR/extensions/deepseek-router/` 手动副本，改用 `pi install` 前先移除该副本，避免重复注册 `/dsr`。扩展零运行时 npm 依赖，只用 Node 内置模块 + pi 类型导入。

## 使用

```
/dsr on            启用（写 config.json，之后所有会话自动生效）
/dsr off           停用
/dsr anchor on     启用首轮锚定（首个真实任务轮 Minimal 剥离 + read/bash 工具面）
/dsr anchor off    停用首轮锚定
/dsr status        查看状态 + 当前模型 + 会话轮次
```

默认关闭，按需启用。`/model` 切换模型自动跟随路由（flash ↔ pro 即时切换，其他模型零干扰）。

## 机制

`before_agent_start` 事件每轮触发：

```
用户提交 prompt
  → ctx.model.id 读取当前模型
  → isDeepSeekModel 闸门（非 deepseek 直接跳过，其他带 flash/pro 字样的模型不受影响）
  → isFlashModel 分档
      deepseek-v4-flash → WEAK_FLASH（重锚）
      deepseek-v4-pro   → WEAK_PRO（轻量）
  → systemPrompt 追加 persona + 注入 dsr-guide 引导消息
```

- **persona 注入**：每轮替换 system prompt 并链式追加（不覆盖现有 AGENTS.md/工具描述）；带固定 marker，重复安装/重复引用时后续实例整轮让位，避免 persona 与 guide 双重注入
- **近场引导**：`dsr-guide` custom message 紧跟用户消息（缓存中性），前 2 轮按任务复杂度选 GUIDE_WEAK/GUIDE_DEEP（`isComplexTask`：长度 > 120 或架构措辞），第 3 轮起 GUIDE_BOOST 重分类
- **寒暄检测**：`isChitChat` 命中则整轮不注入，且不消耗 turn 计数（首个寒暄后，下一条真实任务仍按首轮处理）
- **branch-safe**：轮次在 `session_start` 时从当前分支的非寒暄 user 消息播种；resume/fork 继承历史任务轮次，`session_tree` 后按新分支重建；锚定只在分支无 assistant 消息的新会话首轮触发

### 首轮锚定（anchor）

`/dsr anchor on` 后，首个非寒暄轮走 Minimal-exact 路径，**双层机制**保证剥离真正到达 provider：

1. `before_agent_start` 返回 `{ systemPrompt: MINIMAL_PERSONA }` —— pi 原生替换当轮 system prompt（46 字符 Minimal 句）
2. `before_provider_request` 兜底剥离 + 工具面收窄 —— 防 pi-memory 等扩展在 before_agent_start 链之后追加内容，把最终 payload 的 system/developer 消息重新剥为 Minimal 句，并把 `tools` 收窄为 `read` + `bash`（复用 pi 生成的条目，兼容 OpenAI/Anthropic 两种形状；找不到 read 时放弃过滤，降级为仅 persona 锚定）

工具面收窄来自 dsh-anchored-standard 实测的决定性杠杆（Minimal 工具面 5/5 锚定，标准 schema 11/11 落回 standard-like），仅剥 persona 不够。第 2 轮起恢复正常 persona + 近场引导注入。anchor 是 enabled 的子功能：主开关关掉时 anchor 不生效。

## 文件

| 文件 | 说明 |
|---|---|
| `index.ts` | 扩展入口：命令注册 + 路由/锚定/分支状态钩子 + config 持久化 |
| `personas.ts` | persona 与引导文本 + 判定函数（isFlashModel/isComplexTask/isChitChat 等） |
| `package.json` | 标准 pi package manifest（`pi.extensions`） |
| `verify.mjs` | 无需真实模型调用的逻辑验证脚本 |
| `config.json` | 开关状态（enabled + anchorMode，运行时生成，已 gitignore） |

## 来源与致谢

机制与文本移植自：

- [dsh-routing-suite](https://github.com/yjh051108/dsh-routing-suite)（router-standard v0.3.0 + mode-boost v0.1.0，P1-P24 实测）
- [v4-flash-godmode-opencode-go](https://github.com/SheberDavid/v4-flash-godmode-opencode-go)（WEAK_FLASH 的 opencode-go 适配版）
- [dsh-router-standard](https://github.com/yjh051108/dsh-router-standard)（论文与实验数据）

均为 MIT 许可。

## License

MIT
