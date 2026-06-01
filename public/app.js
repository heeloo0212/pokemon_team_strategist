const chatEl = document.querySelector("#chat");
const formEl = document.querySelector("#chat-form");
const inputEl = document.querySelector("#input");
const sendBtn = document.querySelector("#send-btn");
const resetBtn = document.querySelector("#reset-btn");
const traceEl = document.querySelector("#trace");
const pokemonCardsEl = document.querySelector("#pokemon-cards");
const typeCardsEl = document.querySelector("#type-cards");
const moveCardsEl = document.querySelector("#move-cards");
const teamEl = document.querySelector("#team");
const coverageEl = document.querySelector("#coverage");
const coverageInsightsEl = document.querySelector("#coverage-insights");
const evolutionChainsEl = document.querySelector("#evolution-chains");
const battleSimulationEl = document.querySelector("#battle-simulation");

const storageKey = "pokemon-team-strategist-session-id";
let sessionId = localStorage.getItem(storageKey) || "";
let liveTrace = [];

appendMessage(
  "assistant",
  "你好，我是宝可梦队伍策略师。\n你可以直接说：\n- 想要什么队伍风格（速攻/平衡/受）\n- 想克制什么属性\n- 想替换哪只宝可梦\n我会基于真实数据给你推荐。"
);

inputEl.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    formEl.requestSubmit();
  }
});

formEl.addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = inputEl.value.trim();
  if (!text) return;

  appendMessage("user", text);
  inputEl.value = "";
  setLoading(true);
  liveTrace = [];
  renderTrace(liveTrace);
  const assistantNode = appendMessage("assistant", "", true);
  const streamRenderer = createStreamRenderer(assistantNode);

  try {
    const response = await fetch("/api/chat/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: text,
        sessionId
      })
    });

    if (!response.ok) {
      const data = await response.json();
      throw new Error(data.error || "请求失败");
    }

    await consumeSSE(response, {
      onMeta(payload) {
        if (payload.sessionId) {
          sessionId = payload.sessionId;
          localStorage.setItem(storageKey, sessionId);
        }
      },
      onDelta(payload) {
        streamRenderer.enqueue(payload.delta || "");
      },
      onTool(payload) {
        liveTrace.push(payload);
        renderTrace(liveTrace);
      },
      onDone(payload) {
        streamRenderer.finish(payload.reply || "未返回回复。");
        renderCards(payload.cards || defaultCards());
        renderTrace(payload.toolTrace || liveTrace);
      },
      onError(payload) {
        throw new Error(payload.message || "流式会话失败");
      }
    });
  } catch (error) {
    assistantNode.remove();
    appendMessage("error", `请求失败：${error.message}`);
  } finally {
    setLoading(false);
  }
});

resetBtn.addEventListener("click", async () => {
  if (!sessionId) return;
  await fetch("/api/session/reset", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId })
  });
  sessionId = "";
  localStorage.removeItem(storageKey);
  renderCards(defaultCards());
  renderTrace([]);
  appendMessage("assistant", "会话已重置，你可以开始新的组队需求。");
});

function setLoading(loading) {
  sendBtn.disabled = loading;
  inputEl.disabled = loading;
  sendBtn.textContent = loading ? "思考中..." : "发送";
}

function appendMessage(role, text, isMarkdown = false) {
  const node = document.createElement("div");
  node.className = `bubble ${role}`;
  if (isMarkdown) {
    node.innerHTML = renderMarkdown(text);
  } else {
    node.textContent = text;
  }
  chatEl.appendChild(node);
  chatEl.scrollTop = chatEl.scrollHeight;
  return node;
}

function createStreamRenderer(node) {
  let rawText = "";
  let queue = "";
  let timer = null;
  let finalText = null;

  function flushChunk() {
    if (!queue.length && finalText === null) {
      stopTimer();
      return;
    }
    if (queue.length) {
      const step = Math.max(1, Math.ceil(queue.length / 18));
      rawText += queue.slice(0, step);
      queue = queue.slice(step);
      node.innerHTML = renderMarkdown(rawText);
      chatEl.scrollTop = chatEl.scrollHeight;
      return;
    }
    if (finalText !== null) {
      rawText = finalText;
      finalText = null;
      node.innerHTML = renderMarkdown(rawText);
      chatEl.scrollTop = chatEl.scrollHeight;
      stopTimer();
    }
  }

  function startTimer() {
    if (!timer) {
      timer = setInterval(flushChunk, 28);
    }
  }

  function stopTimer() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    enqueue(delta) {
      if (!delta) return;
      queue += delta;
      startTimer();
    },
    finish(fullText) {
      if (fullText && fullText.length > rawText.length + queue.length) {
        finalText = fullText;
      } else {
        finalText = rawText + queue;
      }
      if (!queue.length && !timer) {
        rawText = finalText;
        finalText = null;
        node.innerHTML = renderMarkdown(rawText);
        chatEl.scrollTop = chatEl.scrollHeight;
        return;
      }
      startTimer();
    }
  };
}

async function consumeSSE(response, handlers) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() || "";
    for (const block of blocks) {
      const parsed = parseSSEBlock(block);
      if (!parsed) continue;
      const { event, data } = parsed;
      if (event === "meta") handlers.onMeta?.(data);
      else if (event === "assistant_delta") handlers.onDelta?.(data);
      else if (event === "tool") handlers.onTool?.(data);
      else if (event === "done") handlers.onDone?.(data);
      else if (event === "error") handlers.onError?.(data);
    }
  }
}

function parseSSEBlock(block) {
  const lines = block.split("\n");
  let event = "message";
  let dataRaw = "";
  for (const line of lines) {
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataRaw += line.slice(5).trim();
    }
  }
  if (!dataRaw) return null;
  return {
    event,
    data: JSON.parse(dataRaw)
  };
}

function renderMarkdown(text) {
  const safe = escapeHtml(String(text || ""));
  let html = safe;
  html = html.replace(/```([\s\S]*?)```/g, (_, code) => {
    return `<pre><code>${code.trim()}</code></pre>`;
  });
  html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
  );

  const lines = html.split("\n");
  let inList = false;
  const out = [];
  for (const line of lines) {
    if (/^\s*-\s+/.test(line)) {
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      out.push(`<li>${line.replace(/^\s*-\s+/, "")}</li>`);
      continue;
    }
    if (inList) {
      out.push("</ul>");
      inList = false;
    }
    if (line.trim() === "") out.push("<br />");
    else out.push(`<p>${line}</p>`);
  }
  if (inList) out.push("</ul>");
  return out.join("");
}

function renderCards(cards) {
  const safeCards = { ...defaultCards(), ...(cards || {}) };
  renderTeam(safeCards.team || []);
  renderPokemonCards(safeCards.pokemons || []);
  renderCoverage(safeCards.coverage || []);
  renderCoverageInsights(safeCards.coverageInsights || []);
  renderEvolutionChains(safeCards.evolutions || []);
  renderBattleSimulation(safeCards.battleSimulation || null);
  renderTypeCards(safeCards.typeMatchups || []);
  renderMoveCards(safeCards.moves || []);
}

function renderTeam(team) {
  if (!team.length) {
    teamEl.innerHTML = `<p class="empty">暂无队伍数据。</p>`;
    return;
  }
  teamEl.innerHTML = `
    <div class="card">
      <div class="team-grid">
        ${team
          .map(
            (p) => `
          <div class="team-item">
            <img src="${escapeHtml(p.sprite || p.image || "")}" alt="${escapeHtml(
              p.name || ""
            )}" />
            <div class="team-name">${escapeHtml(p.name || "")}</div>
          </div>
        `
          )
          .join("")}
      </div>
    </div>
  `;
}

function renderPokemonCards(items) {
  if (!items.length) {
    pokemonCardsEl.innerHTML = `<p class="empty">暂无宝可梦卡片。</p>`;
    return;
  }
  pokemonCardsEl.innerHTML = items.map(renderPokemonCard).join("");
}

function renderPokemonCard(p) {
  const typeTags = (p.types || [])
    .map((t) => `<span class="tag">${escapeHtml(t)}</span>`)
    .join("");
  const stats = p.stats || {};
  const bar = (label, key) => {
    const value = Number(stats[key] || 0);
    const width = Math.min(100, Math.round((value / 180) * 100));
    return `
      <div class="stat-row">
        <span>${label}</span>
        <div class="stat-bar"><i style="width:${width}%"></i></div>
        <b>${value}</b>
      </div>
    `;
  };
  return `
    <article class="card">
      <div class="card-top">
        <img src="${escapeHtml(p.image || "")}" alt="${escapeHtml(p.name || "")}" />
        <div>
          <h3>${escapeHtml(p.name || "")}</h3>
          <div class="meta">#${escapeHtml(p.id || "")}</div>
          <div class="tags">${typeTags || '<span class="tag">unknown</span>'}</div>
          <div class="meta">总种族值：${escapeHtml(p.totalStats || 0)}</div>
        </div>
      </div>
      <div class="stats">
        ${bar("HP", "hp")}
        ${bar("Atk", "attack")}
        ${bar("Def", "defense")}
        ${bar("SpA", "special-attack")}
        ${bar("SpD", "special-defense")}
        ${bar("Spe", "speed")}
      </div>
    </article>
  `;
}

function renderCoverage(coverage) {
  if (!coverage.length) {
    coverageEl.innerHTML = `<p class="empty">暂无覆盖分析。</p>`;
    return;
  }
  coverageEl.innerHTML = `
    <div class="card">
      ${coverage
        .map(
          (row) => `
        <div class="coverage-row">
          <span>${escapeHtml(row.attackType)}</span>
          <span>弱点 ${escapeHtml(row.weak)}</span>
          <span>抗性 ${escapeHtml(row.resist)}</span>
          <span>免疫 ${escapeHtml(row.immune)}</span>
        </div>
      `
        )
        .join("")}
    </div>
  `;
}

function renderCoverageInsights(insights) {
  if (!insights.length) {
    coverageInsightsEl.innerHTML = `<p class="empty">暂无覆盖结论。</p>`;
    return;
  }
  coverageInsightsEl.innerHTML = `
    <article class="card">
      <h3>诊断结论</h3>
      <ul class="insight-list">
        ${insights.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}
      </ul>
    </article>
  `;
}

function renderEvolutionChains(chains) {
  if (!chains.length) {
    evolutionChainsEl.innerHTML = `<p class="empty">暂无进化链数据。</p>`;
    return;
  }
  evolutionChainsEl.innerHTML = chains
    .map((chain) => {
      const nodes = (chain.stages || [])
        .map((node) => {
          return `
            <div class="evo-item">
              <img src="${escapeHtml(node.image || "")}" alt="${escapeHtml(node.name || "")}" />
              <div class="meta">Stage ${escapeHtml(node.stage || "-")}</div>
              <div class="team-name">${escapeHtml(node.name || "")}</div>
            </div>
          `;
        })
        .join('<span class="evo-arrow">→</span>');
      return `
        <article class="card">
          <h3>进化链 #${escapeHtml(chain.chainId || "-")}</h3>
          <div class="evo-chain">${nodes}</div>
        </article>
      `;
    })
    .join("");
}

function renderBattleSimulation(simulation) {
  if (!simulation) {
    battleSimulationEl.innerHTML = `<p class="empty">暂无对战模拟结果。</p>`;
    return;
  }
  const rec = simulation.recommendation || {};
  const alternatives = (simulation.alternatives || [])
    .map(
      (item) => `
      <li>${escapeHtml(item.name || "")}（评分 ${escapeHtml(item.totalScore ?? "-")}）</li>
    `
    )
    .join("");

  battleSimulationEl.innerHTML = `
    <article class="card">
      <h3>对手：${escapeHtml(simulation.opponent?.name || "-")}</h3>
      <p><b>推荐换上：</b>${escapeHtml(rec.name || "-")}</p>
      <p><b>防守分：</b>${escapeHtml(rec.defensiveScore ?? "-")}，<b>最佳反打倍率：</b>${escapeHtml(
    rec.offenseMultiplier ?? "-"
  )}x</p>
      <p class="meta">${escapeHtml(simulation.summary || "")}</p>
      ${
        alternatives
          ? `<div class="meta">备选：<ul class="insight-list">${alternatives}</ul></div>`
          : ""
      }
    </article>
  `;
}

function renderTypeCards(items) {
  if (!items.length) {
    typeCardsEl.innerHTML = `<p class="empty">暂无属性克制数据。</p>`;
    return;
  }
  typeCardsEl.innerHTML = items
    .map(
      (it) => `
    <article class="card">
      <h3>${escapeHtml(it.type || "")} 属性</h3>
      <p><b>克制：</b>${escapeHtml((it.strongAgainst || []).join(", ") || "-")}</p>
      <p><b>被克制：</b>${escapeHtml((it.weakAgainst || []).join(", ") || "-")}</p>
      <p><b>抗性：</b>${escapeHtml((it.resistAgainst || []).join(", ") || "-")}</p>
      <p><b>打不动：</b>${escapeHtml((it.notEffectiveAgainst || []).join(", ") || "-")}</p>
      <p><b>免疫于：</b>${escapeHtml((it.immuneFrom || []).join(", ") || "-")}</p>
    </article>
  `
    )
    .join("");
}

function renderMoveCards(items) {
  if (!items.length) {
    moveCardsEl.innerHTML = `<p class="empty">暂无招式数据。</p>`;
    return;
  }
  moveCardsEl.innerHTML = items
    .map(
      (m) => `
    <article class="card">
      <h3>${escapeHtml(m.name || "")}</h3>
      <p><b>属性：</b>${escapeHtml(m.type || "-")}</p>
      <p><b>分类：</b>${escapeHtml(m.damageClass || "-")}</p>
      <p><b>威力/命中/PP：</b>${escapeHtml(m.power ?? "-")} / ${escapeHtml(
        m.accuracy ?? "-"
      )} / ${escapeHtml(m.pp ?? "-")}</p>
      <p class="meta">${escapeHtml(m.effect || "")}</p>
    </article>
  `
    )
    .join("");
}

function renderTrace(trace) {
  if (!trace.length) {
    traceEl.innerHTML = `<p class="empty">暂无调用记录。</p>`;
    return;
  }
  traceEl.innerHTML = trace
    .map((t, index) => {
      const line = [
        `#${index + 1} ${t.name || "unknown"}`,
        `ok=${Boolean(t.ok)}`,
        `count=${typeof t.count === "number" ? t.count : "-"}`,
        `time=${t.durationMs ?? 0}ms`,
        `args=${JSON.stringify(t.args || {})}`
      ].join(" | ");
      return `<div class="trace-item">${escapeHtml(line)}</div>`;
    })
    .join("");
}

function defaultCards() {
  return {
    pokemons: [],
    moves: [],
    typeMatchups: [],
    evolutions: [],
    battleSimulation: null,
    team: [],
    coverage: [],
    coverageInsights: []
  };
}

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
