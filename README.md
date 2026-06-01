# 宝可梦队伍策略师

基于 OpenRouter + PokeAPI 的可运行全栈项目。  
用户通过自然语言描述需求，Agent 自动调用工具查询真实数据，并返回结构化队伍建议。

## 功能概览

- OpenRouter Function Calling Agent（支持多轮会话）
- Web Chat 界面（SSE 流式回复）
- 结构化卡片展示（官方图、属性、种族值柱状图）
- 队伍概览（默认展示 6 只）
- 属性覆盖分析 + 自动诊断结论
- 进化链展示（`pokemon-species` + `evolution-chain`）
- 对战模拟换人建议（“对手上场 X，我该换谁”）
- 工具调用链路可视化（toolTrace）

## 后端工具函数

必做 3 项（均已实现）：

- `search_pokemon`：按名称/批量名称查询宝可梦基础信息
- `get_type_matchups`：查询属性克制关系
- `get_move_detail`：查询招式详情（威力、命中、PP、伤害类型）

扩展能力（已实现）：

- `get_evolution_chain`：查询进化链
- `simulate_battle_switch`：对战换人建议

## 稳定性策略

- 当 OpenRouter 额度不足或接口异常（如 402）时，自动降级为本地策略引擎 + PokeAPI 直连
- 组队场景下会尽量补齐到 6 只并重算覆盖分析，避免只返回 1 只

## 项目结构

- 后端入口：`server.js`
- 前端页面：`public/index.html`
- 前端逻辑：`public/app.js`
- 前端样式：`public/style.css`

## 快速开始

1) 安装依赖

```bash
npm install
```

2) 配置环境变量

```bash
cp .env.example .env
```

`.env` 示例：

- `OPENROUTER_API_KEY`：OpenRouter Key（建议配置）
- `OPENROUTER_MODEL`：默认 `openai/gpt-4o-mini`
- `OPENROUTER_MAX_TOKENS`：默认 `4096`（可按额度调整）
- `PORT`：默认 `3021`

3) 启动项目

```bash
npm run dev
```

访问 `http://localhost:<PORT>`，例如 `http://localhost:3021`。

> 修改 `.env` 后请重启服务（`node --watch` 不会自动重载环境变量）。

## API

- `GET /api/health`：健康检查
- `POST /api/chat`：非流式聊天
- `POST /api/chat/stream`：流式聊天（SSE）
- `POST /api/session/reset`：重置会话

## 示例输入

- 帮我组一个平衡队，核心是火系，怕岩石系
- 把队伍里的水系换掉，推荐一个电系
- 查一下 thunderbolt 的威力和命中
- 火系打哪些属性更强？
- 帮我看妙蛙种子的进化链
- 对手上喷火龙了，我应该换上谁？
