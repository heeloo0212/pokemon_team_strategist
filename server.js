import express from "express";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import { randomUUID } from "crypto";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "";
const OPENROUTER_MODEL =
  process.env.OPENROUTER_MODEL || "openai/gpt-4o-mini";
const OPENROUTER_BASE_URL =
  process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1";
const OPENROUTER_MAX_TOKENS = parseNumberInRange(
  process.env.OPENROUTER_MAX_TOKENS,
  1200,
  256,
  4096
);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

const sessions = new Map();
const sessionStates = new Map();
const typeMetaCache = new Map();
const evolutionChainCache = new Map();
let pokemonNameCache = null;

const SYSTEM_PROMPT = `
你是“宝可梦队伍策略师”。
目标：
1) 根据用户对战需求、偏好、限制（属性、定位、风格）推荐队伍方案。
2) 通过工具拿真实数据，不编造种族值/属性/招式。
3) 输出清晰、简洁、可执行的对战建议。

规则：
- 需要宝可梦信息时调用 search_pokemon。
- 需要属性克制分析时调用 get_type_matchups。
- 用户询问具体招式时调用 get_move_detail。
- 用户询问进化关系时调用 get_evolution_chain。
- 用户询问“对手上场X我该换谁”时调用 simulate_battle_switch。
- 当你准备推荐 3-6 只队伍时，必须调用一次 search_pokemon 并通过 names 数组传入全部候选，不要只查 1 只。
- 多轮对话中要记住上一轮的推荐和用户反馈（如“换掉水系”）。
- 给出推荐时优先展示 3-6 只候选，必要时补充替换建议。
- 不要输出原始 JSON，整理成人类可读的策略说明。
`;

const toolDefinitions = [
  {
    type: "function",
    function: {
      name: "search_pokemon",
      description:
        "按名称查询宝可梦基础信息（种族值、属性、特性、官方图片），支持模糊搜索。",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "宝可梦名称关键词，例如 pikachu、charizard。"
          },
          names: {
            type: "array",
            items: { type: "string" },
            description: "批量查询的宝可梦名称列表。"
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 12,
            description: "返回条数，默认 6。"
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: "function",
    function: {
      name: "get_type_matchups",
      description: "查询属性克制关系（双倍伤害、半倍伤害、无效伤害）。",
      parameters: {
        type: "object",
        properties: {
          type: {
            type: "string",
            description: "属性名，例如 fire、water、electric。"
          }
        },
        required: ["type"],
        additionalProperties: false
      }
    }
  },
  {
    type: "function",
    function: {
      name: "get_move_detail",
      description: "查询招式详情（威力、命中、PP、属性、伤害类型）。",
      parameters: {
        type: "object",
        properties: {
          move: {
            type: "string",
            description: "招式名，例如 thunderbolt、earthquake。"
          }
        },
        required: ["move"],
        additionalProperties: false
      }
    }
  },
  {
    type: "function",
    function: {
      name: "get_evolution_chain",
      description: "查询某只宝可梦的进化链（从基础形态到后续进化）。",
      parameters: {
        type: "object",
        properties: {
          pokemon: {
            type: "string",
            description: "宝可梦名称，例如 charmander、eevee。"
          }
        },
        required: ["pokemon"],
        additionalProperties: false
      }
    }
  },
  {
    type: "function",
    function: {
      name: "simulate_battle_switch",
      description:
        "对战模拟：对手上场某只宝可梦时，从我方队伍中推荐最佳换入并给出理由。",
      parameters: {
        type: "object",
        properties: {
          opponent: {
            type: "string",
            description: "对手上场的宝可梦名称，例如 charizard。"
          },
          team: {
            type: "array",
            items: { type: "string" },
            description: "我方队伍宝可梦名称列表（可选，不传则用会话最近队伍）。"
          }
        },
        required: ["opponent"],
        additionalProperties: false
      }
    }
  }
];

app.get("/api/health", (_, res) => {
  res.json({
    ok: true,
    message: "宝可梦队伍策略师服务运行中",
    openrouterConfigured: Boolean(OPENROUTER_API_KEY),
    model: OPENROUTER_MODEL
  });
});

app.post("/api/chat", async (req, res) => {
  const { message, sessionId } = req.body || {};
  if (!message || typeof message !== "string") {
    return res.status(400).json({ error: "message 必填且必须为字符串。" });
  }

  const safeSessionId =
    typeof sessionId === "string" && sessionId.trim()
      ? sessionId.trim()
      : randomUUID();

  try {
    if (!sessions.has(safeSessionId)) {
      sessions.set(safeSessionId, []);
    }
    const sessionHistory = sessions.get(safeSessionId);
    sessionHistory.push({ role: "user", content: message });

    const result = await runAgent(sessionHistory, safeSessionId);
    sessionHistory.push({ role: "assistant", content: result.reply });
    sessions.set(safeSessionId, sessionHistory.slice(-20));

    return res.json({
      sessionId: safeSessionId,
      reply: result.reply,
      cards: result.cards,
      toolTrace: result.toolTrace
    });
  } catch (error) {
    console.error("chat error:", error);
    return res.status(500).json({
      error: "服务出现异常，请稍后再试。",
      detail:
        process.env.NODE_ENV === "development" ? String(error.message) : undefined
    });
  }
});

app.post("/api/chat/stream", async (req, res) => {
  const { message, sessionId } = req.body || {};
  if (!message || typeof message !== "string") {
    return res.status(400).json({ error: "message 必填且必须为字符串。" });
  }

  const safeSessionId =
    typeof sessionId === "string" && sessionId.trim()
      ? sessionId.trim()
      : randomUUID();

  if (!sessions.has(safeSessionId)) {
    sessions.set(safeSessionId, []);
  }
  const sessionHistory = sessions.get(safeSessionId);
  sessionHistory.push({ role: "user", content: message });

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");

  const sendEvent = (type, payload) => {
    res.write(`event: ${type}\n`);
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  sendEvent("meta", { sessionId: safeSessionId });

  try {
    const result = await runAgentWithEvents(sessionHistory, safeSessionId, (event) => {
      sendEvent(event.type, event.payload);
    });

    sessionHistory.push({ role: "assistant", content: result.reply });
    sessions.set(safeSessionId, sessionHistory.slice(-20));

    sendEvent("done", {
      sessionId: safeSessionId,
      reply: result.reply,
      cards: result.cards,
      toolTrace: result.toolTrace
    });
  } catch (error) {
    console.error("chat stream error:", error);
    sendEvent("error", {
      message: "流式会话失败，请稍后重试。"
    });
  } finally {
    res.end();
  }
});

app.post("/api/session/reset", (req, res) => {
  const { sessionId } = req.body || {};
  if (sessionId && sessions.has(sessionId)) {
    sessions.delete(sessionId);
  }
  if (sessionId && sessionStates.has(sessionId)) {
    sessionStates.delete(sessionId);
  }
  res.json({ ok: true });
});

async function runAgent(sessionMessages, sessionId = "") {
  return runAgentWithEvents(sessionMessages, sessionId);
}

async function runAgentWithEvents(sessionMessages, sessionId = "", onEvent = null) {
  if (!OPENROUTER_API_KEY) {
    const result = fallbackWithoutOpenRouter(sessionMessages);
    emitTextDeltas(result.reply, onEvent);
    return result;
  }

  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    ...sessionMessages.map((m) => ({ role: m.role, content: m.content }))
  ];

  const toolTrace = [];
  const cardStore = {
    pokemons: [],
    moves: [],
    typeMatchups: [],
    evolutions: [],
    battleSimulation: null,
    team: [],
    coverage: [],
    coverageInsights: []
  };
  let rememberedTeamNames = [...(sessionStates.get(sessionId)?.lastTeamNames || [])];

  const latestUserText = String(sessionMessages.at(-1)?.content || "");

  for (let step = 0; step < 6; step += 1) {
    let completion;
    try {
      completion = await callOpenRouter({
        model: OPENROUTER_MODEL,
        max_tokens: OPENROUTER_MAX_TOKENS,
        messages,
        tools: toolDefinitions,
        tool_choice: "auto"
      });
    } catch (error) {
      const fallback = await fallbackForOpenRouterFailure(
        sessionMessages,
        latestUserText,
        cardStore,
        toolTrace,
        error
      );
      emitTextDeltas(fallback.reply, onEvent);
      updateSessionState(
        sessionId,
        (fallback.cards?.team || []).map((p) => p.name).filter(Boolean)
      );
      return fallback;
    }

    const choice = completion?.choices?.[0]?.message;
    if (!choice) {
      throw new Error("OpenRouter 返回为空。");
    }

    const toolCalls = choice.tool_calls || [];
    if (!toolCalls.length) {
      if (isTeamRequest(latestUserText)) {
        await ensureSixTeamMembers(cardStore, latestUserText, choice.content || "");
      }
      const reply =
        choice.content || "我暂时没想到合适答案，请换个说法试试。";
      emitTextDeltas(reply, onEvent);
      updateSessionState(sessionId, rememberedTeamNames);
      return {
        reply,
        cards: cardStore,
        toolTrace
      };
    }

    messages.push({
      role: "assistant",
      content: choice.content || "",
      tool_calls: toolCalls
    });

    for (const call of toolCalls) {
      const startedAt = Date.now();
      const name = call.function?.name;
      const rawArgs = call.function?.arguments || "{}";
      let args = {};
      try {
        args = JSON.parse(rawArgs);
      } catch {
        args = {};
      }

      let output;
      if (name === "search_pokemon") {
        output = await searchPokemon(args);
        cardStore.pokemons = mergePokemonLists(cardStore.pokemons, output.items || []);
        cardStore.team = cardStore.pokemons.slice(0, 6);
        rememberedTeamNames = cardStore.team.map((p) => p.name);
        const coverageRows = await analyzeTeamCoverage(cardStore.team);
        cardStore.coverage = coverageRows.slice(0, 8);
        cardStore.coverageInsights = buildCoverageInsights(
          coverageRows,
          cardStore.team.length
        );
      } else if (name === "get_type_matchups") {
        output = await getTypeMatchups(args);
        cardStore.typeMatchups = output.item ? [output.item] : [];
      } else if (name === "get_move_detail") {
        output = await getMoveDetail(args);
        cardStore.moves = output.item ? [output.item] : [];
      } else if (name === "get_evolution_chain") {
        output = await getEvolutionChain(args);
        cardStore.evolutions = output.chain ? [output.chain] : [];
      } else if (name === "simulate_battle_switch") {
        output = await simulateBattleSwitch(args, rememberedTeamNames);
        cardStore.battleSimulation = output.simulation || null;
        if (output.resolvedTeamNames?.length) {
          rememberedTeamNames = output.resolvedTeamNames;
        }
      } else {
        output = { ok: false, error: `未知工具: ${name}` };
      }

      const durationMs = Date.now() - startedAt;
      toolTrace.push({
        name,
        args,
        durationMs,
        ok: Boolean(output?.ok),
        count: output?.count ?? undefined
      });
      onEvent?.({
        type: "tool",
        payload: {
          name,
          args,
          ok: Boolean(output?.ok),
          durationMs,
          count: output?.count ?? null
        }
      });

      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: JSON.stringify(output)
      });
    }
  }

  updateSessionState(sessionId, rememberedTeamNames);
  return {
    reply: "我尝试了多轮工具调用，仍未形成稳定答案。请换个关键词再试。",
    cards: cardStore,
    toolTrace
  };
}

function emitTextDeltas(text, onEvent) {
  if (!onEvent || !text) return;
  const parts = text.match(/.{1,24}/g) || [text];
  for (const delta of parts) {
    onEvent({
      type: "assistant_delta",
      payload: { delta }
    });
  }
}

async function callOpenRouter(body) {
  const payload = {
    temperature: 0.3,
    ...body,
    max_tokens: body.max_tokens ?? OPENROUTER_MAX_TOKENS
  };

  const response = await fetch(`${OPENROUTER_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "http://localhost:3000",
      "X-Title": "Pokemon Team Strategist"
    },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const text = await response.text();
    const err = new Error(`OpenRouter 调用失败: ${response.status} ${text}`);
    err.status = response.status;
    err.raw = text;
    throw err;
  }
  return response.json();
}

async function searchPokemon(args = {}) {
  const limit = Number(args.limit) > 0 ? Number(args.limit) : 6;
  const namesArg = Array.isArray(args.names) ? args.names : [];
  const searchName = sanitizeName(args.name || "");

  let candidateNames = namesArg
    .map((x) => sanitizeName(x))
    .filter(Boolean)
    .slice(0, 12);

  if (!candidateNames.length && searchName && /[,，、/|]/.test(searchName)) {
    candidateNames = searchName
      .split(/[,，、/|]+/)
      .map((x) => sanitizeName(x))
      .filter(Boolean)
      .slice(0, 12);
  }

  if (!candidateNames.length && searchName) {
    const exact = await fetchPokemonSafe(searchName);
    if (exact) {
      candidateNames = [exact.name];
    } else {
      const allNames = await getAllPokemonNames();
      candidateNames = allNames
        .filter((n) => n.includes(searchName))
        .slice(0, limit);
    }
  }

  const pokemons = [];
  for (const name of candidateNames.slice(0, limit)) {
    const raw = await fetchPokemonSafe(name);
    if (raw) pokemons.push(mapPokemon(raw));
  }

  return {
    ok: true,
    count: pokemons.length,
    items: dedupById(pokemons, "id")
  };
}

async function getTypeMatchups(args = {}) {
  const typeName = sanitizeName(args.type || "");
  if (!typeName) {
    return { ok: false, error: "type 不能为空" };
  }
  const raw = await fetchJson(`https://pokeapi.co/api/v2/type/${typeName}`);
  const rel = raw.damage_relations || {};
  const item = {
    type: typeName,
    strongAgainst: asArray(rel.double_damage_to).map((x) => x.name),
    weakAgainst: asArray(rel.double_damage_from).map((x) => x.name),
    resistAgainst: asArray(rel.half_damage_from).map((x) => x.name),
    notEffectiveAgainst: asArray(rel.half_damage_to).map((x) => x.name),
    immuneFrom: asArray(rel.no_damage_from).map((x) => x.name),
    immuneTo: asArray(rel.no_damage_to).map((x) => x.name)
  };
  return { ok: true, item };
}

async function getMoveDetail(args = {}) {
  const moveName = sanitizeName(args.move || "");
  if (!moveName) {
    return { ok: false, error: "move 不能为空" };
  }
  const raw = await fetchJson(`https://pokeapi.co/api/v2/move/${moveName}`);
  const item = {
    id: raw.id,
    name: raw.name,
    type: raw.type?.name || "",
    damageClass: raw.damage_class?.name || "",
    power: raw.power ?? null,
    accuracy: raw.accuracy ?? null,
    pp: raw.pp ?? null,
    priority: raw.priority ?? 0,
    effect: getEnglishFlavor(raw.effect_entries)
  };
  return { ok: true, item };
}

async function getEvolutionChain(args = {}) {
  const pokemonName = sanitizeName(args.pokemon || "");
  if (!pokemonName) {
    return { ok: false, error: "pokemon 不能为空" };
  }
  if (evolutionChainCache.has(pokemonName)) {
    return { ok: true, chain: evolutionChainCache.get(pokemonName) };
  }

  const species = await fetchJson(
    `https://pokeapi.co/api/v2/pokemon-species/${encodeURIComponent(pokemonName)}`
  );
  const chainUrl = species?.evolution_chain?.url;
  if (!chainUrl) {
    return { ok: false, error: "未找到进化链数据" };
  }
  const chainData = await fetchJson(chainUrl);
  const chainId = extractIdFromUrl(chainUrl);
  const stages = flattenEvolutionChain(chainData.chain);
  const chain = {
    chainId,
    basePokemon: pokemonName,
    stages
  };
  evolutionChainCache.set(pokemonName, chain);
  return { ok: true, chain };
}

async function simulateBattleSwitch(args = {}, fallbackTeamNames = []) {
  const opponentName = sanitizeName(args.opponent || "");
  if (!opponentName) {
    return { ok: false, error: "opponent 不能为空" };
  }

  const rawTeamNames = Array.isArray(args.team) ? args.team : fallbackTeamNames;
  const teamNames = uniqueKeepOrder(rawTeamNames.map((name) => sanitizeName(name))).slice(
    0,
    6
  );
  if (!teamNames.length) {
    return { ok: false, error: "缺少队伍信息，请先给出你的队伍成员。" };
  }

  const opponentRaw = await fetchPokemonSafe(opponentName);
  if (!opponentRaw) {
    return { ok: false, error: `未找到对手宝可梦：${opponentName}` };
  }
  const opponent = mapPokemon(opponentRaw);

  const teamRaw = await Promise.all(teamNames.map((name) => fetchPokemonSafe(name)));
  const team = teamRaw.filter(Boolean).map((raw) => mapPokemon(raw));
  if (!team.length) {
    return { ok: false, error: "队伍成员查询失败，请检查名称是否正确。" };
  }

  const scored = [];
  for (const candidate of team) {
    let defensiveScore = 0;
    const receivedMultipliers = [];
    for (const atkType of opponent.types) {
      const m = await getDamageMultiplierForPokemon(candidate.types, atkType);
      receivedMultipliers.push({ type: atkType, multiplier: m });
      if (m === 0) defensiveScore += 3;
      else if (m <= 0.5) defensiveScore += 2;
      else if (m <= 1) defensiveScore += 0.5;
      else if (m >= 4) defensiveScore -= 3;
      else defensiveScore -= 2;
    }

    let bestOffense = { attackType: "", multiplier: 0 };
    for (const ownType of candidate.types) {
      const m = await getAttackMultiplierToPokemonType(ownType, opponent.types);
      if (m > bestOffense.multiplier) {
        bestOffense = { attackType: ownType, multiplier: m };
      }
    }
    let offenseScore = 0;
    if (bestOffense.multiplier >= 4) offenseScore = 3;
    else if (bestOffense.multiplier >= 2) offenseScore = 2;
    else if (bestOffense.multiplier >= 1) offenseScore = 0.5;
    else if (bestOffense.multiplier > 0) offenseScore = -1;
    else offenseScore = -2;

    const speedBonus =
      Number(candidate.stats?.speed || 0) >= Number(opponent.stats?.speed || 0) ? 0.5 : 0;
    const totalScore = defensiveScore * 1.6 + offenseScore + speedBonus;

    scored.push({
      name: candidate.name,
      image: candidate.sprite || candidate.image,
      defensiveScore: round2(defensiveScore),
      offenseMultiplier: round2(bestOffense.multiplier),
      offenseType: bestOffense.attackType,
      totalScore: round2(totalScore),
      receivedMultipliers
    });
  }

  scored.sort((a, b) => b.totalScore - a.totalScore);
  const top = scored[0] || null;
  const simulation = {
    opponent: {
      name: opponent.name,
      types: opponent.types,
      image: opponent.sprite || opponent.image
    },
    recommendation: top,
    alternatives: scored.slice(1, 3),
    summary: top
      ? `推荐换上 ${top.name}。它面对 ${opponent.name} 的综合换入评分最高（防守分 ${top.defensiveScore}，反打倍率 ${top.offenseMultiplier}x）。`
      : "暂时无法给出换人建议。"
  };

  return {
    ok: true,
    simulation,
    resolvedTeamNames: team.map((t) => t.name)
  };
}

async function analyzeTeamCoverage(team = []) {
  if (!team.length) return [];
  const types = await getAllTypeNames();
  const rows = [];

  for (const atkType of types) {
    let weak = 0;
    let resist = 0;
    let immune = 0;
    for (const pkm of team) {
      const multiplier = await getDamageMultiplierForPokemon(pkm.types, atkType);
      if (multiplier === 0) {
        immune += 1;
      } else if (multiplier >= 2) {
        weak += 1;
      } else if (multiplier <= 0.5) {
        resist += 1;
      }
    }
    rows.push({ attackType: atkType, weak, resist, immune });
  }

  rows.sort((a, b) => {
    const scoreA = a.weak - a.resist - a.immune;
    const scoreB = b.weak - b.resist - b.immune;
    return scoreB - scoreA;
  });
  return rows;
}

function buildCoverageInsights(rows = [], teamSize = 0) {
  if (!rows.length) return [];
  const insights = [];
  const riskRows = rows.slice(0, 3);

  for (const row of riskRows) {
    const support = row.resist + row.immune;
    if (row.weak >= Math.ceil(Math.max(1, teamSize) / 2) && support <= 1) {
      insights.push(
        `你的队伍对${row.attackType}系缺乏应对（弱点 ${row.weak} 只，抗性+免疫 ${support} 只）。`
      );
    }
  }

  const best = [...rows].sort(
    (a, b) => b.resist + b.immune - b.weak - (a.resist + a.immune - a.weak)
  )[0];
  if (best && best.resist + best.immune >= 2) {
    insights.push(
      `你对${best.attackType}系防守较稳（抗性+免疫 ${best.resist + best.immune} 只）。`
    );
  }

  if (!insights.length) {
    insights.push("当前队伍的防守覆盖较均衡，暂未出现明显属性短板。");
  }
  return insights.slice(0, 3);
}

async function getDamageMultiplierForPokemon(defTypes, attackType) {
  let multiplier = 1;
  for (const defType of defTypes) {
    const meta = await getTypeMeta(defType);
    if (meta.noFrom.has(attackType)) multiplier *= 0;
    else if (meta.doubleFrom.has(attackType)) multiplier *= 2;
    else if (meta.halfFrom.has(attackType)) multiplier *= 0.5;
  }
  return multiplier;
}

async function getAllTypeNames() {
  if (typeMetaCache.has("__all_types__")) {
    return typeMetaCache.get("__all_types__");
  }
  const data = await fetchJson("https://pokeapi.co/api/v2/type");
  const names = asArray(data.results)
    .map((x) => x.name)
    .filter((name) => !["shadow", "unknown"].includes(name));
  typeMetaCache.set("__all_types__", names);
  return names;
}

async function getTypeMeta(typeName) {
  const key = sanitizeName(typeName);
  if (typeMetaCache.has(key)) return typeMetaCache.get(key);
  const data = await fetchJson(`https://pokeapi.co/api/v2/type/${key}`);
  const rel = data.damage_relations || {};
  const meta = {
    doubleFrom: new Set(asArray(rel.double_damage_from).map((x) => x.name)),
    halfFrom: new Set(asArray(rel.half_damage_from).map((x) => x.name)),
    noFrom: new Set(asArray(rel.no_damage_from).map((x) => x.name)),
    doubleTo: new Set(asArray(rel.double_damage_to).map((x) => x.name)),
    halfTo: new Set(asArray(rel.half_damage_to).map((x) => x.name)),
    noTo: new Set(asArray(rel.no_damage_to).map((x) => x.name))
  };
  typeMetaCache.set(key, meta);
  return meta;
}

async function getAttackMultiplierToPokemonType(attackType, defenderTypes = []) {
  const typeMeta = await getTypeMeta(attackType);
  let m = 1;
  for (const defType of defenderTypes) {
    if (typeMeta.noTo.has(defType)) m *= 0;
    else if (typeMeta.doubleTo.has(defType)) m *= 2;
    else if (typeMeta.halfTo.has(defType)) m *= 0.5;
  }
  return m;
}

async function getAllPokemonNames() {
  if (pokemonNameCache) return pokemonNameCache;
  const data = await fetchJson("https://pokeapi.co/api/v2/pokemon?limit=2000&offset=0");
  pokemonNameCache = asArray(data.results).map((x) => x.name);
  return pokemonNameCache;
}

async function fetchPokemonSafe(name) {
  try {
    return await fetchJson(
      `https://pokeapi.co/api/v2/pokemon/${encodeURIComponent(name)}`
    );
  } catch {
    return null;
  }
}

function mapPokemon(raw) {
  const statMap = {};
  for (const s of asArray(raw.stats)) {
    statMap[s.stat?.name || "unknown"] = s.base_stat;
  }
  const total = Object.values(statMap).reduce((acc, val) => acc + Number(val || 0), 0);
  return {
    id: raw.id,
    name: raw.name,
    types: asArray(raw.types).map((t) => t.type?.name).filter(Boolean),
    abilities: asArray(raw.abilities)
      .map((a) => a.ability?.name)
      .filter(Boolean),
    stats: statMap,
    totalStats: total,
    image:
      raw.sprites?.other?.["official-artwork"]?.front_default ||
      raw.sprites?.front_default ||
      `https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/other/official-artwork/${raw.id}.png`,
    sprite:
      raw.sprites?.front_default ||
      `https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/${raw.id}.png`
  };
}

function flattenEvolutionChain(node, stage = 1, output = []) {
  if (!node?.species?.name) return output;
  const speciesUrl = node.species.url || "";
  const speciesId = extractIdFromUrl(speciesUrl);
  output.push({
    stage,
    name: node.species.name,
    id: speciesId,
    image: buildOfficialArtwork(speciesId)
  });
  for (const child of asArray(node.evolves_to)) {
    flattenEvolutionChain(child, stage + 1, output);
  }
  return output;
}

function extractIdFromUrl(url) {
  const match = String(url || "").match(/\/(\d+)\/?$/);
  return match ? Number(match[1]) : null;
}

function buildOfficialArtwork(id) {
  if (!id) return "";
  return `https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/other/official-artwork/${id}.png`;
}

function uniqueKeepOrder(items = []) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = String(item || "").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function updateSessionState(sessionId, teamNames = []) {
  if (!sessionId) return;
  sessionStates.set(sessionId, {
    lastTeamNames: uniqueKeepOrder(teamNames).slice(0, 6),
    updatedAt: Date.now()
  });
}

function round2(num) {
  return Math.round(Number(num || 0) * 100) / 100;
}

function isOpenRouterCreditError(error) {
  const status = Number(error?.status || 0);
  const message = String(error?.message || "");
  const raw = String(error?.raw || "");
  return status === 402 || /requires more credits|max_tokens/i.test(`${message} ${raw}`);
}

async function fallbackForOpenRouterFailure(
  sessionMessages,
  latestUserText,
  existingCardStore,
  existingTrace,
  error
) {
  const trace = [...(existingTrace || [])];
  trace.push({
    name: "openrouter_failure_fallback",
    args: {},
    durationMs: 0,
    ok: false
  });

  const fallbackCards = {
    pokemons: [...(existingCardStore?.pokemons || [])],
    moves: [...(existingCardStore?.moves || [])],
    typeMatchups: [...(existingCardStore?.typeMatchups || [])],
    evolutions: [...(existingCardStore?.evolutions || [])],
    battleSimulation: existingCardStore?.battleSimulation || null,
    team: [...(existingCardStore?.team || [])],
    coverage: [...(existingCardStore?.coverage || [])],
    coverageInsights: [...(existingCardStore?.coverageInsights || [])]
  };

  if (isTeamRequest(latestUserText)) {
    const builtTeam = await buildRuleBasedTeam(latestUserText);
    fallbackCards.pokemons = mergePokemonLists(fallbackCards.pokemons, builtTeam);
    fallbackCards.team = fallbackCards.pokemons.slice(0, 6);
    const coverageRows = await analyzeTeamCoverage(fallbackCards.team);
    fallbackCards.coverage = coverageRows.slice(0, 8);
    fallbackCards.coverageInsights = buildCoverageInsights(
      coverageRows,
      fallbackCards.team.length
    );
    trace.push({
      name: "rule_based_team_builder",
      args: { teamSize: fallbackCards.team.length },
      durationMs: 0,
      ok: fallbackCards.team.length >= 1,
      count: fallbackCards.team.length
    });
  }

  const prefix = isOpenRouterCreditError(error)
    ? "OpenRouter 当前额度不足（402），已自动切换到本地策略引擎。"
    : "OpenRouter 当前不可用，已自动切换到本地策略引擎。";
  const userText = sessionMessages.at(-1)?.content || latestUserText || "";
  const reply =
    (fallbackCards.team || []).length > 0
      ? `${prefix}\n已根据你的需求“${userText}”给出可用队伍与覆盖分析。`
      : `${prefix}\n我已收到你的需求“${userText}”，但暂未成功生成队伍，请换一种表述再试。`;

  return {
    reply,
    cards: fallbackCards,
    toolTrace: trace
  };
}

async function buildRuleBasedTeam(userText) {
  const text = String(userText || "").toLowerCase();
  const coreType = detectTypeByText(text, ["核心", "主轴", "围绕"]) || "fire";
  const fearType = detectFearTypeByText(text);

  const names = [];
  const pushName = (name) => {
    const n = sanitizeName(name);
    if (!n || names.includes(n)) return;
    names.push(n);
  };

  if (coreType === "fire") {
    [
      "heatran",
      "volcarona",
      "rotom-wash",
      "garchomp",
      "ferrothorn",
      "great-tusk"
    ].forEach(pushName);
  } else {
    ["garchomp", "rotom-wash", "ferrothorn", "dragonite", "scizor", "togekiss"].forEach(
      pushName
    );
  }

  const counterTypes = getCounterTypes(fearType);
  for (const counterType of counterTypes) {
    if (names.length >= 6) break;
    const candidate = await pickStrongPokemonByType(counterType, names);
    if (candidate) pushName(candidate);
  }

  if (!names.length) {
    ["charizard", "swampert", "garchomp", "ferrothorn", "dragonite", "mimikyu"].forEach(
      pushName
    );
  }

  return fetchPokemonsByNames(names, 6);
}

function detectTypeByText(text, hints = []) {
  const typeMap = {
    fire: ["火", "fire"],
    water: ["水", "water"],
    grass: ["草", "grass"],
    electric: ["电", "electric"],
    rock: ["岩石", "rock"],
    ground: ["地面", "ground"],
    steel: ["钢", "steel"],
    dragon: ["龙", "dragon"],
    fairy: ["妖精", "fairy"],
    fighting: ["格斗", "fighting"],
    ghost: ["幽灵", "ghost"],
    ice: ["冰", "ice"],
    psychic: ["超能", "psychic"]
  };

  for (const [type, words] of Object.entries(typeMap)) {
    const hasType = words.some((w) => text.includes(w));
    const hasHint = hints.length ? hints.some((h) => text.includes(h)) : true;
    if (hasType && hasHint) return type;
  }
  return "";
}

function detectFearTypeByText(text) {
  const fearWords = ["怕", "弱", "怕被", "怕对面"];
  return detectTypeByText(text, fearWords);
}

function getCounterTypes(type) {
  const map = {
    rock: ["water", "grass", "ground", "fighting", "steel"],
    water: ["electric", "grass", "dragon"],
    fire: ["water", "ground", "rock", "dragon"],
    electric: ["ground", "dragon", "grass"],
    ground: ["water", "grass", "ice"],
    dragon: ["fairy", "ice", "dragon"],
    fairy: ["steel", "poison", "fire"],
    steel: ["fire", "ground", "fighting"]
  };
  return map[type] || ["water", "ground", "steel"];
}

async function pickStrongPokemonByType(typeName, excludeNames = []) {
  try {
    const data = await fetchJson(`https://pokeapi.co/api/v2/type/${encodeURIComponent(typeName)}`);
    const pool = asArray(data.pokemon)
      .map((x) => sanitizeName(x?.pokemon?.name || ""))
      .filter(Boolean)
      .filter((name) => !excludeNames.includes(name))
      .filter((name) => !name.includes("-"))
      .slice(0, 35);

    let best = "";
    let bestTotal = -1;
    for (const name of pool) {
      const raw = await fetchPokemonSafe(name);
      if (!raw) continue;
      const total = asArray(raw.stats).reduce((acc, s) => acc + Number(s.base_stat || 0), 0);
      if (total > bestTotal) {
        best = name;
        bestTotal = total;
      }
    }
    return best;
  } catch {
    return "";
  }
}

function dedupById(items, key) {
  const map = new Map();
  for (const item of items) {
    if (!item?.[key]) continue;
    if (!map.has(item[key])) map.set(item[key], item);
  }
  return Array.from(map.values());
}

function mergePokemonLists(current = [], incoming = []) {
  const merged = dedupById([...(current || []), ...(incoming || [])], "id");
  return merged.slice(0, 12);
}

function isTeamRequest(text) {
  const t = String(text || "").toLowerCase();
  return /队伍|阵容|配队|组队|team|lineup|6只|六只/.test(t);
}

async function ensureSixTeamMembers(cardStore, userText = "", assistantText = "") {
  cardStore.pokemons = mergePokemonLists(cardStore.pokemons, []);

  const extracted = await extractPokemonNamesFromText(
    `${userText}\n${assistantText}`.toLowerCase()
  );
  if (extracted.length) {
    const fetched = await fetchPokemonsByNames(extracted, 6);
    cardStore.pokemons = mergePokemonLists(cardStore.pokemons, fetched);
  }

  if ((cardStore.pokemons || []).length < 6) {
    const seedTypes = uniqueKeepOrder(
      (cardStore.pokemons || []).flatMap((p) => asArray(p.types))
    ).slice(0, 2);
    const filled = await fillByTypes(seedTypes, cardStore.pokemons || [], 6);
    cardStore.pokemons = mergePokemonLists(cardStore.pokemons, filled);
  }

  cardStore.team = (cardStore.pokemons || []).slice(0, 6);
  const coverageRows = await analyzeTeamCoverage(cardStore.team);
  cardStore.coverage = coverageRows.slice(0, 8);
  cardStore.coverageInsights = buildCoverageInsights(coverageRows, cardStore.team.length);
}

async function extractPokemonNamesFromText(text) {
  const all = await getAllPokemonNames();
  const allSet = new Set(all);
  const tokens = String(text || "").match(/[a-z][a-z-]{2,}/g) || [];
  const names = [];
  const seen = new Set();
  for (const token of tokens) {
    const name = sanitizeName(token);
    if (!allSet.has(name) || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
    if (names.length >= 12) break;
  }
  return names;
}

async function fetchPokemonsByNames(names = [], limit = 6) {
  const list = [];
  for (const name of names) {
    if (list.length >= limit) break;
    const raw = await fetchPokemonSafe(name);
    if (raw) list.push(mapPokemon(raw));
  }
  return list;
}

async function fillByTypes(typeNames = [], existing = [], targetSize = 6) {
  const currentIds = new Set((existing || []).map((p) => p.id));
  const out = [];
  const fallbackTypes = typeNames.length ? typeNames : ["water", "fire", "grass"];

  for (const type of fallbackTypes) {
    if (currentIds.size + out.length >= targetSize) break;
    try {
      const data = await fetchJson(`https://pokeapi.co/api/v2/type/${encodeURIComponent(type)}`);
      const entries = asArray(data.pokemon).slice(0, 25);
      for (const entry of entries) {
        if (currentIds.size + out.length >= targetSize) break;
        const name = sanitizeName(entry?.pokemon?.name || "");
        if (!name) continue;
        const raw = await fetchPokemonSafe(name);
        if (!raw) continue;
        const mapped = mapPokemon(raw);
        if (currentIds.has(mapped.id) || out.some((p) => p.id === mapped.id)) continue;
        out.push(mapped);
      }
    } catch {
      continue;
    }
  }
  return out;
}

function sanitizeName(input) {
  return String(input || "")
    .trim()
    .toLowerCase()
    .replaceAll(" ", "-");
}

function getEnglishFlavor(entries) {
  for (const item of asArray(entries)) {
    if (item?.language?.name === "en") {
      return String(item.effect || "").replaceAll("\n", " ");
    }
  }
  return "";
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`请求失败: ${response.status} ${url}`);
  }
  return response.json();
}

function parseNumberInRange(input, defaultValue, min, max) {
  const num = Number(input);
  if (!Number.isFinite(num)) return defaultValue;
  if (num < min) return min;
  if (num > max) return max;
  return Math.floor(num);
}

function fallbackWithoutOpenRouter(sessionMessages) {
  const userText = sessionMessages.at(-1)?.content || "";
  return {
    reply: `我已收到你的需求：“${userText}”。当前未配置 OPENROUTER_API_KEY，因此无法启用完整 Agent 自动工具编排。请在 .env 中填入 Key 后重试。`,
    cards: {
      pokemons: [],
      moves: [],
      typeMatchups: [],
      evolutions: [],
      battleSimulation: null,
      team: [],
      coverage: [],
      coverageInsights: []
    },
    toolTrace: [
      {
        name: "openrouter_unavailable",
        args: {},
        durationMs: 0,
        ok: false
      }
    ]
  };
}

app.listen(PORT, () => {
  console.log(`Pokemon Team Strategist running at http://localhost:${PORT}`);
});
