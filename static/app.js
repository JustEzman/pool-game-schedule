(() => {
  "use strict";

  const state = {
    data: null,
    mode: sessionStorage.getItem("bt_mode") || "player",
    refTab: sessionStorage.getItem("bt_reftab") || "console",
    refereeToken: sessionStorage.getItem("bt_ref_token") || "",
    playerToken: sessionStorage.getItem("bt_player_token") || "",
    selectedPlayerId: sessionStorage.getItem("bt_player_id")
      ? Number(sessionStorage.getItem("bt_player_id"))
      : null,
    refFilterRound: "all",
    refFilterStatus: "all",
    refFilterSearch: "",
    bracketRegion: "all",
    bracketSearch: "",
    forceEarlyChecked: false,
  };

  const STATUS_LABELS = {
    waiting_players: "等待對手上線",
    pending_table: "待裁判派桌",
    waiting_confirm: "待雙方確認開賽",
    in_progress: "比賽進行中",
    pending_opponent_confirm: "待對手確認比分",
    submitted: "已回傳待裁判核准",
    completed: "已完賽",
  };

  const STATUS_PILL = {
    waiting_players: "pill-muted",
    pending_table: "pill-cyan",
    waiting_confirm: "pill-warn",
    in_progress: "pill-felt",
    pending_opponent_confirm: "pill-warn",
    submitted: "pill-gold",
    completed: "pill-muted",
  };

  function esc(str) {
    if (str === null || str === undefined) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function showToast(msg, isError = false) {
    const box = document.getElementById("toast-container");
    const el = document.createElement("div");
    el.className = "toast" + (isError ? " error" : "");
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3600);
  }

  async function apiGet(url) {
    const headers = {};
    if (state.refereeToken) {
      headers["X-Referee-Token"] = state.refereeToken;
    }
    if (state.playerToken) {
      headers["X-Player-Token"] = state.playerToken;
    }
    const res = await fetch(url, { cache: "no-store", headers });
    if (!res.ok) throw new Error("無法讀取伺服器資料");
    return res.json();
  }

  async function apiPost(url, payload = {}) {
    const headers = { "Content-Type": "application/json" };
    if (state.refereeToken) {
      headers["X-Referee-Token"] = state.refereeToken;
    }
    if (state.playerToken) {
      headers["X-Player-Token"] = state.playerToken;
    }
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    if (res.status === 401) {
      const msg = json.error || "";
      if (url !== "/api/referee/login" && (msg.includes("裁判") || url.startsWith("/api/referee/"))) {
        state.refereeToken = "";
        sessionStorage.removeItem("bt_ref_token");
        renderAll();
      } else if (url !== "/api/player/login" && msg.includes("登入")) {
        state.playerToken = "";
        state.selectedPlayerId = null;
        sessionStorage.removeItem("bt_player_token");
        sessionStorage.removeItem("bt_player_id");
        renderAll();
      }
    }
    if (!res.ok || json.ok === false) {
      throw new Error(json.error || "操作失敗");
    }
    if (json.state) {
      state.data = { ...state.data, ...json.state };
      renderAll();
    }
    return json;
  }

  function getMaps() {
    const d = state.data;
    const playerMap = new Map(d.players.map((p) => [p.id, p]));
    const tableMap = new Map(d.tables.map((t) => [t.id, t]));
    const roundMap = new Map(d.rounds.map((r) => [r.round_num, r]));
    const matchMap = new Map(d.matches.map((m) => [m.id, m]));
    return { playerMap, tableMap, roundMap, matchMap };
  }

  function formatPlayerName(player, fallback = "待定") {
    if (!player) return fallback;
    return `#${player.seed} ${player.name}`;
  }

  // ==================== REALTIME SYNC ====================
  let evtSource = null;
  function connectSSE() {
    if (evtSource) evtSource.close();
    evtSource = new EventSource("/api/events");
    const dot = document.getElementById("conn-dot");
    const txt = document.getElementById("conn-text");

    evtSource.onopen = () => {
      dot.classList.remove("offline");
      txt.textContent = "即時同步連線中";
    };

    evtSource.onmessage = async (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "state_updated") {
          await loadState();
        }
      } catch (_) {}
    };

    evtSource.onerror = () => {
      dot.classList.add("offline");
      txt.textContent = "重新連線中...";
    };
  }

  async function verifyStoredTokens() {
    if (state.refereeToken) {
      try {
        const res = await apiGet("/api/referee/check");
        if (!res.authenticated) {
          state.refereeToken = "";
          sessionStorage.removeItem("bt_ref_token");
        }
      } catch (_) {
        state.refereeToken = "";
        sessionStorage.removeItem("bt_ref_token");
      }
    }
    if (state.playerToken) {
      try {
        const res = await apiGet("/api/player/me");
        if (!res.authenticated || !res.player) {
          state.playerToken = "";
          state.selectedPlayerId = null;
          sessionStorage.removeItem("bt_player_token");
          sessionStorage.removeItem("bt_player_id");
        } else {
          state.selectedPlayerId = res.player.id;
          sessionStorage.setItem("bt_player_id", String(res.player.id));
        }
      } catch (_) {
        state.playerToken = "";
        state.selectedPlayerId = null;
        sessionStorage.removeItem("bt_player_token");
        sessionStorage.removeItem("bt_player_id");
      }
    }
  }

  async function loadState() {
    try {
      const data = await apiGet("/api/state");
      state.data = data;
      if (state.selectedPlayerId && !data.players.some((p) => p.id === state.selectedPlayerId)) {
        state.selectedPlayerId = null;
        state.playerToken = "";
        sessionStorage.removeItem("bt_player_id");
        sessionStorage.removeItem("bt_player_token");
      }
      renderAll();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  // ==================== NAVIGATION ====================
  function setMode(mode) {
    state.mode = mode;
    sessionStorage.setItem("bt_mode", mode);
    document.querySelectorAll(".mode-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.mode === mode);
    });
    document.getElementById("view-player").classList.toggle("hidden", mode !== "player");
    document.getElementById("view-referee").classList.toggle("hidden", mode !== "referee");
    document.getElementById("view-bracket").classList.toggle("hidden", mode !== "bracket");
    renderAll();
  }

  function setRefTab(tab) {
    state.refTab = tab;
    sessionStorage.setItem("bt_reftab", tab);
    document.querySelectorAll(".subtab").forEach((b) => {
      b.classList.toggle("active", b.dataset.reftab === tab);
    });
    ["console", "roster", "settings"].forEach((t) => {
      document.getElementById(`reftab-${t}`).classList.toggle("hidden", t !== tab);
    });
  }

  // ==================== RENDER HEADER ====================
  function renderHeader() {
    const d = state.data;
    if (!d) return;
    const t = d.tournament;
    document.getElementById("hdr-tournament-name").textContent = t.name;
    document.getElementById("hdr-game-type").textContent = t.game_type;
    document.getElementById("hdr-bracket-size").textContent = `${t.bracket_size}強賽制`;

    // Dynamic bracket tab label matching tournament participant scale
    document.getElementById("nav-bracket-label").textContent = `${t.bracket_size}人賽程表`;
    document.getElementById("bracket-title").textContent = `${t.bracket_size}人即時對戰賽程圖`;

    const activeCount = d.matches.filter(
      (m) => m.status === "in_progress" || m.status === "pending_opponent_confirm"
    ).length;
    const submittedCount = d.matches.filter((m) => m.status === "submitted").length;
    const availTables = d.tables.filter((tb) => tb.status === "available").length;

    document.getElementById(
      "hdr-summary"
    ).textContent = `參賽 ${d.players.length} 人 · 進行中 ${activeCount} 場 · 空桌 ${availTables}/${d.tables.length}`;

    const badge = document.getElementById("nav-pending-badge");
    const isRefereeUser = Boolean(state.refereeToken);
    badge.textContent = String(submittedCount);
    badge.classList.toggle("hidden", !isRefereeUser || submittedCount === 0);
  }

  // ==================== RENDER PLAYER MODE ====================
  function renderPlayerMode() {
    const d = state.data;
    const { playerMap, tableMap, roundMap } = getMaps();

    const loginScreen = document.getElementById("player-login-screen");
    const activeEl = document.getElementById("player-active-panel");
    const isLoggedIn = Boolean(
      state.playerToken && state.selectedPlayerId && playerMap.has(state.selectedPlayerId)
    );

    loginScreen.classList.toggle("hidden", isLoggedIn);
    activeEl.classList.toggle("hidden", !isLoggedIn);

    if (isLoggedIn) {
      const me = playerMap.get(state.selectedPlayerId);
      document.getElementById("player-identity-label").textContent = `#${me.seed} ${me.name}`;
      renderSelectedPlayerDetail(playerMap, tableMap, roundMap);
    }

    const strip = document.getElementById("player-tables-strip");
    const availCnt = d.tables.filter((t) => t.status === "available").length;
    document.getElementById(
      "player-table-summary"
    ).textContent = `空桌 ${availCnt} / ${d.tables.length}`;

    strip.innerHTML = d.tables
      .map((t) => {
        const m = t.current_match_id
          ? d.matches.find((x) => x.id === t.current_match_id)
          : null;
        let cls = "table-mini-card";
        let body = `<div class="muted-text">空閒可使用</div>`;
        if (t.status === "maintenance") {
          body = `<div class="muted-text">維護中</div>`;
        } else if (m) {
          const p1 = playerMap.get(m.player1_id);
          const p2 = playerMap.get(m.player2_id);
          if (m.status === "in_progress") cls += " playing";
          else cls += " waiting";
          body = `
            <div style="font-weight:700; margin-top:4px;">${esc(p1 ? p1.name : "?")} vs ${esc(p2 ? p2.name : "?")}</div>
            <div class="muted-text">${m.status === "in_progress" || m.status === "pending_opponent_confirm" ? `比分 ${m.score1} : ${m.score2}` : STATUS_LABELS[m.status]}</div>
          `;
        }
        return `
          <div class="${cls}">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <strong>${esc(t.label)}</strong>
              <span class="pill ${m ? STATUS_PILL[m.status] : "pill-muted"}">${m ? m.code : t.status === "maintenance" ? "維護" : "空桌"}</span>
            </div>
            ${body}
          </div>
        `;
      })
      .join("");
  }

  function renderSelectedPlayerDetail(playerMap, tableMap, roundMap) {
    const d = state.data;
    const pid = state.selectedPlayerId;
    const me = playerMap.get(pid);

    const myMatches = d.matches.filter(
      (m) => m.player1_id === pid || m.player2_id === pid
    );
    const currentMatch =
      myMatches.find((m) => m.status !== "completed") ||
      myMatches[myMatches.length - 1];

    const heroEl = document.getElementById("player-match-hero");
    const scoreEl = document.getElementById("player-scoreboard-card");

    if (!currentMatch) {
      heroEl.innerHTML = `
        <div class="hero-player-title">#${me.seed} ${esc(me.name)}</div>
        <p class="muted-text">目前尚未產生賽程，請等待裁判抽籤排表。</p>
      `;
      scoreEl.classList.add("hidden");
    } else {
      const rInfo = roundMap.get(currentMatch.round_num);
      const isP1 = currentMatch.player1_id === pid;
      const p1 = playerMap.get(currentMatch.player1_id);
      const p2 = playerMap.get(currentMatch.player2_id);
      const opp = isP1 ? p2 : p1;
      const tbl = currentMatch.table_id ? tableMap.get(currentMatch.table_id) : null;

      let calloutHtml = "";
      let actionHtml = "";

      if (currentMatch.status === "waiting_players") {
        calloutHtml = `
          <div class="table-callout" style="border-color: var(--cyan); background: rgba(56,189,248,0.1);">
            <div class="table-callout-label">目前賽程狀態</div>
            <div class="table-callout-num" style="font-size:1.7rem;color:#7dd3fc;">等待另一側對手出線</div>
            <div class="muted-text">當對手晉級確定後，裁判將為您安排球桌</div>
          </div>
        `;
      } else if (currentMatch.status === "pending_table") {
        calloutHtml = `
          <div class="table-callout" style="border-color: var(--cyan); background: rgba(56,189,248,0.1);">
            <div class="table-callout-label">對手已確定，等待裁判指派球桌</div>
            <div class="table-callout-num" style="font-size:1.7rem;color:#7dd3fc;">請於選手休息區稍候</div>
            <div class="muted-text">您本場的對手是：<strong>${esc(formatPlayerName(opp))}</strong></div>
          </div>
        `;
      } else if (currentMatch.status === "waiting_confirm") {
        const myConfirmed = isP1 ? currentMatch.p1_confirmed : currentMatch.p2_confirmed;
        const oppConfirmed = isP1 ? currentMatch.p2_confirmed : currentMatch.p1_confirmed;
        calloutHtml = `
          <div class="table-callout">
            <div class="table-callout-label">裁判已安排您的比賽球桌</div>
            <div class="table-callout-num">請前往【${esc(tbl ? tbl.label : "指定球桌")}】</div>
            <div>本場對戰：<strong>${esc(formatPlayerName(opp))}</strong>（搶 ${currentMatch.race_to} 局）</div>
          </div>
        `;
        actionHtml = `
          <div class="confirm-action-bar">
            <div class="btn-row">
              <button class="btn btn-primary btn-lg" id="btn-player-confirm" ${myConfirmed ? "disabled" : ""}>
                ${myConfirmed ? "✅ 您已確認到場（等待對手確認）" : "✅ 我已到桌，確認開始比賽"}
              </button>
            </div>
            <div class="muted-text">
              雙方皆確認開賽後，將自動解鎖即時記分板（對手狀態：${oppConfirmed ? "✅ 已確認" : "⏳ 尚未確認"}）
            </div>
          </div>
        `;
      } else if (currentMatch.status === "in_progress") {
        calloutHtml = `
          <div class="table-callout" style="border-color: var(--emerald); background: rgba(16,185,129,0.14);">
            <div class="table-callout-label">雙方已確認開賽 · 比賽進行中</div>
            <div class="table-callout-num" style="color: var(--emerald-bright);">${esc(tbl ? tbl.label : "")} · ${currentMatch.score1} : ${currentMatch.score2}</div>
            <div>搶 ${currentMatch.race_to} 局制，請於下方記分板計分</div>
          </div>
        `;
      } else if (currentMatch.status === "pending_opponent_confirm") {
        const proposer = playerMap.get(currentMatch.result_proposer_id);
        const isProposer = currentMatch.result_proposer_id === pid;
        const previewWin = currentMatch.score1 > currentMatch.score2 ? p1 : p2;
        if (isProposer) {
          calloutHtml = `
            <div class="table-callout" style="border-color: var(--gold);">
              <div class="table-callout-label">⏳ 已送出比分，等待對手確認無誤</div>
              <div class="table-callout-num" style="font-size:2rem;">${currentMatch.score1} : ${currentMatch.score2}（勝方：${esc(previewWin ? previewWin.name : "")}）</div>
              <div class="muted-text">需對手【${esc(opp ? opp.name : "")}】點擊「確認無誤」後，結果才會回傳給裁判；若點選「比分有誤」將退回比分頁面重新核對。</div>
            </div>
          `;
          actionHtml = `
            <div class="confirm-action-bar">
              <button class="btn btn-ghost" id="btn-cancel-propose">↩️ 取消送出，回到記分板修改</button>
            </div>
          `;
        } else {
          calloutHtml = `
            <div class="table-callout" style="border-color: var(--gold); background: rgba(245,158,11,0.16);">
              <div class="table-callout-label">🔔 對手【${esc(proposer ? proposer.name : "")}】已送出比賽結果，請核對比分</div>
              <div class="table-callout-num" style="font-size:2.1rem;">${esc(p1 ? p1.name : "")} ${currentMatch.score1} : ${currentMatch.score2} ${esc(p2 ? p2.name : "")}</div>
              <div>預計勝方：<strong>${esc(previewWin ? previewWin.name : "")}</strong> · 確認無誤後將正式回傳給裁判</div>
            </div>
          `;
          actionHtml = `
            <div class="confirm-action-bar">
              <div class="btn-row">
                <button class="btn btn-primary btn-lg" id="btn-opp-accept">✅ 確認無誤（回傳給裁判）</button>
                <button class="btn btn-danger btn-lg" id="btn-opp-dispute">❌ 比分有誤（退回重新核對）</button>
              </div>
              <div class="muted-text">若點選「比分有誤」，結果不會送出給裁判，雙方將回到記分板再次核對比分。</div>
            </div>
          `;
        }
      } else if (currentMatch.status === "submitted") {
        const winP = playerMap.get(currentMatch.winner_id);
        calloutHtml = `
          <div class="table-callout" style="border-color: var(--gold);">
            <div class="table-callout-label">📨 雙方已確認 · 結果已回傳給裁判</div>
            <div class="table-callout-num" style="font-size:1.9rem;">${currentMatch.score1} : ${currentMatch.score2}（勝方：${esc(winP ? winP.name : "")}）</div>
            <div class="muted-text">等待裁判核准確認，核准後勝者將自動晉級下一輪</div>
          </div>
        `;
      } else if (currentMatch.status === "completed") {
        const won = currentMatch.winner_id === pid;
        const isFinal = !currentMatch.next_match_id;
        calloutHtml = `
          <div class="table-callout" style="border-color: ${won ? "var(--gold)" : "var(--border)"}; background: ${won ? "var(--gold-soft)" : "rgba(255,255,255,0.04)"};">
            <div class="table-callout-label">${esc(rInfo ? rInfo.label : "")} 已結束</div>
            <div class="table-callout-num" style="font-size:1.8rem;color:${won ? "#fbbf24" : "#cbd5e1"};">
              ${won && isFinal ? "🏆 恭喜奪得本屆冠軍！" : won ? "✅ 您已獲勝晉級" : "本屆賽事已結束，感謝參與"}
            </div>
            <div class="muted-text">最終比分：${currentMatch.score1} : ${currentMatch.score2}</div>
          </div>
        `;
      }

      heroEl.innerHTML = `
        <div class="hero-top">
          <div>
            <div class="hero-player-title">👋 您好，#${me.seed} ${esc(me.name)}</div>
            <div class="muted-text">目前輪次：<strong>${esc(rInfo ? rInfo.label : "")} (${esc(currentMatch.code)})</strong> · 搶 ${currentMatch.race_to} 局</div>
          </div>
          <span class="pill ${STATUS_PILL[currentMatch.status]}">${STATUS_LABELS[currentMatch.status]}</span>
        </div>

        ${calloutHtml}

        <div class="versus-grid">
          <div class="fighter-box ${isP1 ? "is-me" : ""}">
            <div class="muted-text">${isP1 ? "我方 (主位)" : "對手"}</div>
            <div class="fighter-name">${esc(formatPlayerName(p1, "待另一組勝出"))}</div>
            ${
              currentMatch.status === "waiting_confirm"
                ? `<span class="pill ${currentMatch.p1_confirmed ? "pill-felt" : "pill-warn"}">${currentMatch.p1_confirmed ? "✅ 已確認開賽" : "⏳ 待確認"}</span>`
                : ""
            }
          </div>
          <div class="vs-badge">VS</div>
          <div class="fighter-box ${!isP1 && currentMatch.player2_id ? "is-me" : ""}">
            <div class="muted-text">${!isP1 ? "我方 (客位)" : "對手"}</div>
            <div class="fighter-name">${esc(formatPlayerName(p2, "待另一組勝出"))}</div>
            ${
              currentMatch.status === "waiting_confirm"
                ? `<span class="pill ${currentMatch.p2_confirmed ? "pill-felt" : "pill-warn"}">${currentMatch.p2_confirmed ? "✅ 已確認開賽" : "⏳ 待確認"}</span>`
                : ""
            }
          </div>
        </div>

        ${actionHtml}
      `;

      const confirmBtn = document.getElementById("btn-player-confirm");
      if (confirmBtn) {
        confirmBtn.addEventListener("click", async () => {
          try {
            const res = await apiPost("/api/matches/confirm", {
              match_id: currentMatch.id,
              player_id: pid,
            });
            showToast(res.both_confirmed ? "雙方已確認！比賽正式開始，可開始計分" : "已確認到場，等待對手確認中");
          } catch (err) {
            showToast(err.message, true);
          }
        });
      }

      const cancelProposeBtn = document.getElementById("btn-cancel-propose");
      if (cancelProposeBtn) {
        cancelProposeBtn.addEventListener("click", async () => {
          try {
            const res = await apiPost("/api/matches/respond-result", {
              match_id: currentMatch.id,
              player_id: pid,
              decision: "cancel",
            });
            showToast(res.message);
          } catch (err) {
            showToast(err.message, true);
          }
        });
      }

      const acceptBtn = document.getElementById("btn-opp-accept");
      if (acceptBtn) {
        acceptBtn.addEventListener("click", async () => {
          try {
            const res = await apiPost("/api/matches/respond-result", {
              match_id: currentMatch.id,
              player_id: pid,
              decision: "accept",
            });
            showToast(res.message);
          } catch (err) {
            showToast(err.message, true);
          }
        });
      }

      const disputeBtn = document.getElementById("btn-opp-dispute");
      if (disputeBtn) {
        disputeBtn.addEventListener("click", async () => {
          try {
            const res = await apiPost("/api/matches/respond-result", {
              match_id: currentMatch.id,
              player_id: pid,
              decision: "dispute",
            });
            showToast(res.message, true);
          } catch (err) {
            showToast(err.message, true);
          }
        });
      }

      // Live Scoreboard
      if (currentMatch.status === "in_progress") {
        scoreEl.classList.remove("hidden");
        const s1 = currentMatch.score1;
        const s2 = currentMatch.score2;
        const race = currentMatch.race_to;
        const hasWinnerScore = Math.max(s1, s2) >= race && s1 !== s2;
        const previewWinner = s1 > s2 ? p1 : s2 > s1 ? p2 : null;
        const disputeBanner = currentMatch.dispute_notice
          ? `<div class="dispute-banner">⚠️ ${esc(currentMatch.dispute_notice)}</div>`
          : "";

        scoreEl.innerHTML = `
          ${disputeBanner}
          <div class="score-header">
            <div>
              <h3 style="margin:0;">🎱 即時記分板 (${esc(tbl ? tbl.label : "")})</h3>
              <span class="muted-text">搶 ${race} 局勝出 · 送出後須經對手「確認無誤」才會回傳裁判</span>
            </div>
            <span class="pill pill-gold">Race to ${race}</span>
          </div>

          <div class="score-arena">
            <div class="score-side ${s1 > s2 ? "leading" : ""} ${s1 >= race ? "winner-ready" : ""}">
              <div class="score-player-name">${esc(formatPlayerName(p1))} ${isP1 ? "(我)" : ""}</div>
              <div class="score-digit">${s1}</div>
              <div class="score-controls">
                <button class="score-tap-btn minus" data-slot="1" data-delta="-1" ${s1 <= 0 ? "disabled" : ""}>−1</button>
                <button class="score-tap-btn plus" data-slot="1" data-delta="1" ${s1 >= race ? "disabled" : ""}>+1</button>
              </div>
            </div>

            <div class="score-side ${s2 > s1 ? "leading" : ""} ${s2 >= race ? "winner-ready" : ""}">
              <div class="score-player-name">${esc(formatPlayerName(p2))} ${!isP1 ? "(我)" : ""}</div>
              <div class="score-digit">${s2}</div>
              <div class="score-controls">
                <button class="score-tap-btn minus" data-slot="2" data-delta="-1" ${s2 <= 0 ? "disabled" : ""}>−1</button>
                <button class="score-tap-btn plus" data-slot="2" data-delta="1" ${s2 >= race ? "disabled" : ""}>+1</button>
              </div>
            </div>
          </div>

          <div class="submit-bar">
            <button class="btn ${hasWinnerScore ? "btn-gold" : "btn-secondary"} btn-lg" id="btn-submit-result"
              ${(!hasWinnerScore && !state.forceEarlyChecked) || s1 === s2 ? "disabled" : ""}>
              📨 結束比賽，送出結果給對手確認
              ${previewWinner ? `（勝方：${esc(previewWinner.name)} ${s1}:${s2}）` : ""}
            </button>
            <label style="display:flex;align-items:center;gap:6px;font-size:0.84rem;color:var(--text-muted);cursor:pointer;">
              <input type="checkbox" id="chk-force-early" ${state.forceEarlyChecked ? "checked" : ""} />
              對手棄賽 / 提前結束比賽（未滿 ${race} 局強制送出）
            </label>
          </div>
        `;

        scoreEl.querySelectorAll(".score-tap-btn").forEach((btn) => {
          btn.addEventListener("click", async () => {
            try {
              await apiPost("/api/matches/score", {
                match_id: currentMatch.id,
                slot: Number(btn.dataset.slot),
                delta: Number(btn.dataset.delta),
                actor: "player",
              });
            } catch (err) {
              showToast(err.message, true);
            }
          });
        });

        const chk = document.getElementById("chk-force-early");
        chk.addEventListener("change", () => {
          state.forceEarlyChecked = chk.checked;
          renderSelectedPlayerDetail(playerMap, tableMap, roundMap);
        });

        document.getElementById("btn-submit-result").addEventListener("click", async () => {
          try {
            const res = await apiPost("/api/matches/submit", {
              match_id: currentMatch.id,
              player_id: pid,
              force_early: state.forceEarlyChecked,
            });
            state.forceEarlyChecked = false;
            showToast(res.message || "已送出比分給對手確認！");
          } catch (err) {
            showToast(err.message, true);
          }
        });
      } else {
        scoreEl.classList.add("hidden");
      }
    }

    // Player history list
    const histEl = document.getElementById("player-history-list");
    if (myMatches.length === 0) {
      histEl.innerHTML = `<div class="muted-text">尚無場次紀錄</div>`;
    } else {
      histEl.innerHTML = myMatches
        .map((m) => {
          const rInfo = roundMap.get(m.round_num);
          const p1 = playerMap.get(m.player1_id);
          const p2 = playerMap.get(m.player2_id);
          const tbl = m.table_id ? tableMap.get(m.table_id) : null;
          const isWin = m.winner_id === pid;
          return `
            <div class="history-item">
              <div>
                <strong>${esc(rInfo ? rInfo.label : "")} (${esc(m.code)})</strong>
                <span class="muted-text">${tbl ? `· ${esc(tbl.label)}` : ""}</span>
              </div>
              <div>
                ${esc(p1 ? p1.name : "待定")} <strong>${m.score1} : ${m.score2}</strong> ${esc(p2 ? p2.name : "待定")}
              </div>
              <span class="pill ${m.status === "completed" ? (isWin ? "pill-felt" : "pill-muted") : STATUS_PILL[m.status]}">
                ${m.status === "completed" ? (isWin ? "勝出晉級" : "落敗") : STATUS_LABELS[m.status]}
              </span>
            </div>
          `;
        })
        .join("");
    }
  }

  // ==================== RENDER REFEREE MODE ====================
  function renderRefereeMode() {
    const lockEl = document.getElementById("referee-lock-screen");
    const unlockedEl = document.getElementById("referee-unlocked-content");
    const isAuthed = Boolean(state.refereeToken);
    lockEl.classList.toggle("hidden", isAuthed);
    unlockedEl.classList.toggle("hidden", !isAuthed);
    if (!isAuthed) return;

    const d = state.data;
    const { playerMap, tableMap, roundMap } = getMaps();

    document.getElementById("ref-player-count").textContent = String(d.players.length);

    const submittedMatches = d.matches.filter((m) => m.status === "submitted");
    const playingMatches = d.matches.filter(
      (m) => m.status === "in_progress" || m.status === "pending_opponent_confirm"
    );
    const confirmMatches = d.matches.filter((m) => m.status === "waiting_confirm");
    const pendingTableMatches = d.matches.filter((m) => m.status === "pending_table");
    const availTables = d.tables.filter((t) => t.status === "available");

    document.getElementById("ref-kpi-grid").innerHTML = `
      <div class="kpi-card ${submittedMatches.length ? "highlight" : ""}">
        <div class="kpi-label">待審核回傳結果</div>
        <div class="kpi-value">${submittedMatches.length}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">比賽進行中</div>
        <div class="kpi-value">${playingMatches.length}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">待雙方確認開賽</div>
        <div class="kpi-value">${confirmMatches.length}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">待派桌場次</div>
        <div class="kpi-value">${pendingTableMatches.length}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">可用空桌</div>
        <div class="kpi-value">${availTables.length} / ${d.tables.length}</div>
      </div>
    `;

    // Submitted Queue
    const subPanel = document.getElementById("ref-submitted-panel");
    const subList = document.getElementById("ref-submitted-list");
    document.getElementById("ref-submitted-count").textContent = `${submittedMatches.length} 場待審核`;

    if (submittedMatches.length === 0) {
      subPanel.classList.remove("alert-panel");
      subList.innerHTML = `<div class="muted-text">目前沒有等待核准的比賽結果。</div>`;
    } else {
      subPanel.classList.add("alert-panel");
      subList.innerHTML = submittedMatches
        .map((m) => {
          const p1 = playerMap.get(m.player1_id);
          const p2 = playerMap.get(m.player2_id);
          const tbl = m.table_id ? tableMap.get(m.table_id) : null;
          const rInfo = roundMap.get(m.round_num);
          return `
            <div class="submitted-item" data-mid="${m.id}">
              <div>
                <div>
                  <span class="pill pill-gold">${esc(rInfo ? rInfo.label : "")} · ${esc(m.code)}</span>
                  <span class="pill pill-cyan">${esc(tbl ? tbl.label : "無桌號")}</span>
                  <span class="muted-text">回傳：${esc(m.submitted_by || "參賽者")}</span>
                </div>
                <div style="font-size:1.05rem;font-weight:800;margin-top:6px;">
                  ${esc(formatPlayerName(p1))} <span class="muted-text">vs</span> ${esc(formatPlayerName(p2))}
                </div>
              </div>
              <div class="submitted-score-edit">
                <input type="number" class="sub-s1" min="0" max="99" value="${m.score1}" />
                <strong>:</strong>
                <input type="number" class="sub-s2" min="0" max="99" value="${m.score2}" />
              </div>
              <div class="btn-row">
                <button class="btn btn-primary btn-approve">✅ 核准並讓勝者晉級</button>
                <button class="btn btn-danger btn-reject">↩️ 退回重記</button>
              </div>
            </div>
          `;
        })
        .join("");

      subList.querySelectorAll(".submitted-item").forEach((row) => {
        const mid = Number(row.dataset.mid);
        row.querySelector(".btn-approve").addEventListener("click", async () => {
          const s1 = Number(row.querySelector(".sub-s1").value);
          const s2 = Number(row.querySelector(".sub-s2").value);
          try {
            const res = await apiPost("/api/matches/verify", {
              match_id: mid,
              action: "approve",
              score1: s1,
              score2: s2,
            });
            showToast(res.message || "已核准結果");
          } catch (err) {
            showToast(err.message, true);
          }
        });
        row.querySelector(".btn-reject").addEventListener("click", async () => {
          try {
            const res = await apiPost("/api/matches/verify", {
              match_id: mid,
              action: "reject",
            });
            showToast(res.message || "已退回該場次");
          } catch (err) {
            showToast(err.message, true);
          }
        });
      });
    }

    // Table Grid
    const tblGrid = document.getElementById("ref-tables-grid");
    tblGrid.innerHTML = d.tables
      .map((t) => {
        const m = t.current_match_id
          ? d.matches.find((x) => x.id === t.current_match_id)
          : null;
        let stClass = `status-${t.status}`;
        let pillHtml = `<span class="pill pill-felt">空閒</span>`;
        let detailHtml = `<div class="muted-text">等待派桌中</div>`;

        if (t.status === "maintenance") {
          stClass = "status-maintenance";
          pillHtml = `<span class="pill pill-danger">維護中</span>`;
          detailHtml = `<div class="muted-text">已暫停使用</div>`;
        } else if (m) {
          stClass = `status-${m.status}`;
          pillHtml = `<span class="pill ${STATUS_PILL[m.status]}">${STATUS_LABELS[m.status]}</span>`;
          const p1 = playerMap.get(m.player1_id);
          const p2 = playerMap.get(m.player2_id);
          const confTxt =
            m.status === "waiting_confirm"
              ? `確認進度：${m.p1_confirmed ? "✅" : "⏳"} / ${m.p2_confirmed ? "✅" : "⏳"}`
              : `目前比分：${m.score1} : ${m.score2} (搶${m.race_to})`;
          detailHtml = `
            <div style="font-weight:700;">${esc(m.code)} · ${esc(p1 ? p1.name : "?")} vs ${esc(p2 ? p2.name : "?")}</div>
            <div class="muted-text">${confTxt}</div>
          `;
        }
        return `
          <div class="ref-table-card ${stClass}">
            <div class="ref-table-head">
              <span>${esc(t.label)}</span>
              ${pillHtml}
            </div>
            ${detailHtml}
          </div>
        `;
      })
      .join("");

    // Round filter dropdown sync
    const roundSel = document.getElementById("ref-filter-round");
    const prevRoundVal = state.refFilterRound;
    roundSel.innerHTML =
      `<option value="all">全部輪次</option>` +
      d.rounds.map((r) => `<option value="${r.round_num}">${esc(r.label)}</option>`).join("");
    roundSel.value = d.rounds.some((r) => String(r.round_num) === prevRoundVal) ? prevRoundVal : "all";
    state.refFilterRound = roundSel.value;

    const q = state.refFilterSearch.trim().toLowerCase();
    const filteredMatches = d.matches.filter((m) => {
      if (state.refFilterRound !== "all" && String(m.round_num) !== state.refFilterRound) {
        return false;
      }
      if (state.refFilterStatus !== "all" && m.status !== state.refFilterStatus) {
        return false;
      }
      if (q) {
        const p1 = playerMap.get(m.player1_id);
        const p2 = playerMap.get(m.player2_id);
        const hay = `${m.code} ${p1 ? p1.name : ""} ${p2 ? p2.name : ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const matchesEl = document.getElementById("ref-matches-table");
    if (filteredMatches.length === 0) {
      matchesEl.innerHTML = `<div class="muted-text">沒有符合篩選條件的場次。</div>`;
    } else {
      matchesEl.innerHTML = filteredMatches
        .map((m) => {
          const rInfo = roundMap.get(m.round_num);
          const p1 = playerMap.get(m.player1_id);
          const p2 = playerMap.get(m.player2_id);
          const canAssign =
            m.player1_id &&
            m.player2_id &&
            !["pending_opponent_confirm", "submitted", "completed"].includes(m.status);

          const tableOptions = [
            `<option value="">-- 未指派球桌 --</option>`,
            ...d.tables
              .filter((tb) => tb.id === m.table_id || tb.status === "available")
              .map(
                (tb) =>
                  `<option value="${tb.id}" ${tb.id === m.table_id ? "selected" : ""}>${esc(tb.label)}</option>`
              ),
          ].join("");

          let actionBtns = "";
          if (m.status === "waiting_confirm") {
            actionBtns += `<button class="btn btn-xs btn-secondary btn-ref-start" data-mid="${m.id}">代確認開賽</button>`;
          }
          if (
            ["waiting_confirm", "in_progress", "pending_table", "pending_opponent_confirm"].includes(m.status) &&
            m.player1_id &&
            m.player2_id
          ) {
            actionBtns += `<button class="btn btn-xs btn-ghost btn-ref-edit" data-mid="${m.id}">記分/詳情</button>`;
          }
          if (m.status === "submitted") {
            actionBtns += `<button class="btn btn-xs btn-gold btn-ref-edit" data-mid="${m.id}">審核比分</button>`;
          }

          return `
            <div class="match-row">
              <div>
                <div style="font-weight:800;">${esc(m.code)}</div>
                <div class="muted-text">${esc(rInfo ? rInfo.label : "")} · 搶${m.race_to}</div>
              </div>
              <div class="match-row-players">
                <span style="${m.winner_id === m.player1_id && m.winner_id ? "color:var(--emerald-bright);" : ""}">${esc(formatPlayerName(p1, "待定"))}</span>
                <span class="match-score-pill">${m.score1} : ${m.score2}</span>
                <span style="${m.winner_id === m.player2_id && m.winner_id ? "color:var(--emerald-bright);" : ""}">${esc(formatPlayerName(p2, "待定"))}</span>
                <span class="pill ${STATUS_PILL[m.status]}">${STATUS_LABELS[m.status]}</span>
              </div>
              <div>
                ${
                  canAssign
                    ? `<select class="assign-table-sel" data-mid="${m.id}">${tableOptions}</select>`
                    : `<span class="muted-text">${m.table_id && tableMap.get(m.table_id) ? esc(tableMap.get(m.table_id).label) : "—"}</span>`
                }
              </div>
              <div class="match-row-actions">
                ${actionBtns}
              </div>
            </div>
          `;
        })
        .join("");

      matchesEl.querySelectorAll(".assign-table-sel").forEach((sel) => {
        sel.addEventListener("change", async () => {
          try {
            const res = await apiPost("/api/matches/assign-table", {
              match_id: Number(sel.dataset.mid),
              table_id: sel.value === "" ? null : Number(sel.value),
            });
            showToast(res.message || "球桌指派已更新");
          } catch (err) {
            showToast(err.message, true);
            renderRefereeMode();
          }
        });
      });

      matchesEl.querySelectorAll(".btn-ref-start").forEach((btn) => {
        btn.addEventListener("click", async () => {
          try {
            await apiPost("/api/matches/referee-start", {
              match_id: Number(btn.dataset.mid),
            });
            showToast("裁判已代雙方確認開賽！");
          } catch (err) {
            showToast(err.message, true);
          }
        });
      });

      matchesEl.querySelectorAll(".btn-ref-edit").forEach((btn) => {
        btn.addEventListener("click", () => {
          openMatchModal(Number(btn.dataset.mid), true);
        });
      });
    }

    // Roster Grid (Referee manages each player's name & student_id, and can delete anytime)
    const rosterEl = document.getElementById("ref-roster-grid");
    rosterEl.innerHTML = d.players
      .map(
        (p) => `
        <div class="roster-item">
          <div style="min-width:0;">
            <div>
              <span class="seed-tag">#${p.seed}</span>
              <strong style="margin-left:6px;">${esc(p.name)}</strong>
            </div>
            <div class="muted-text" style="font-size:0.78rem;margin-top:2px;">
              學號：${p.student_id ? `<code>${esc(p.student_id)}</code>` : `<span style="color:#fca5a5;">尚未設定</span>`}
            </div>
          </div>
          <div class="btn-row" style="flex-shrink:0;">
            <button class="btn btn-secondary btn-xs btn-edit-player" data-pid="${p.id}" title="修改姓名與學號">編輯</button>
            <button class="btn btn-danger btn-xs btn-del-player" data-pid="${p.id}" data-name="${esc(p.name)}" title="隨時從賽程移除此選手">刪除</button>
          </div>
        </div>
      `
      )
      .join("");

    rosterEl.querySelectorAll(".btn-edit-player").forEach((btn) => {
      btn.addEventListener("click", () => {
        const p = playerMap.get(Number(btn.dataset.pid));
        if (!p) return;
        document.getElementById("modal-title").textContent = `編輯選手資料 (#${p.seed})`;
        const body = document.getElementById("modal-body");
        body.innerHTML = `
          <form id="edit-player-form" class="form-stack">
            <label>
              <span>參賽姓名</span>
              <input type="text" id="ep-name" value="${esc(p.name)}" required />
            </label>
            <label>
              <span>學號（參賽者登入密碼）</span>
              <input type="text" id="ep-sid" value="${esc(p.student_id || "")}" placeholder="請輸入學號" required />
            </label>
            <div class="btn-row mt-sm">
              <button type="submit" class="btn btn-primary">儲存變更</button>
            </div>
          </form>
        `;
        document.getElementById("match-modal").classList.remove("hidden");
        document.getElementById("edit-player-form").addEventListener("submit", async (e) => {
          e.preventDefault();
          try {
            const res = await apiPost("/api/players/update", {
              player_id: p.id,
              name: document.getElementById("ep-name").value.trim(),
              student_id: document.getElementById("ep-sid").value.trim(),
            });
            showToast(res.message || "已更新選手資料");
            document.getElementById("match-modal").classList.add("hidden");
          } catch (err) {
            showToast(err.message, true);
          }
        });
      });
    });

    rosterEl.querySelectorAll(".btn-del-player").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const pname = btn.dataset.name || "該選手";
        if (!confirm(`確定要從後台刪除參賽者「${pname}」嗎？\n（若該選手已在賽程中，系統會自動釋放球桌並讓對手晉級）`)) {
          return;
        }
        try {
          const res = await apiPost("/api/players/delete", { player_id: Number(btn.dataset.pid) });
          showToast(res.message || "已移除選手");
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });

    // Settings Form & Tables
    const t = d.tournament;
    const setName = document.getElementById("set-name");
    if (document.activeElement !== setName) setName.value = t.name;
    document.getElementById("set-game-type").value = t.game_type;
    const setBracket = document.getElementById("set-bracket-size");
    if (document.activeElement !== setBracket) setBracket.value = String(t.bracket_size);
    const setTbl = document.getElementById("set-table-count");
    if (document.activeElement !== setTbl) setTbl.value = String(t.table_count);
    const setRace = document.getElementById("set-race-to");
    if (document.activeElement !== setRace) setRace.value = String(t.default_race_to);

    const lanBox = document.getElementById("lan-info-box");
    const isLocalHost = ["localhost", "127.0.0.1"].includes(location.hostname);
    const ips = isLocalHost && d.lan_ips && d.lan_ips.length ? d.lan_ips : [];
    const port = d.port || location.port || 8000;
    const shareUrl = ips.length ? `http://${ips[0]}:${port}` : location.origin;
    lanBox.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <strong>📱 參賽者手機連線網址：</strong>
        <button type="button" class="btn btn-secondary btn-xs" id="btn-copy-share-url">📋 複製連線網址</button>
      </div>
      <div style="margin-top:6px;">
        <div><code>${esc(shareUrl)}</code></div>
        ${ips.slice(1).map((ip) => `<div><code>http://${esc(ip)}:${port}</code></div>`).join("")}
      </div>
      <div class="muted-text" style="margin-top:4px;">將此網址傳給參賽者，手機瀏覽器開啟後輸入姓名與學號即可登入報到與計分。</div>
    `;
    const copyBtn = document.getElementById("btn-copy-share-url");
    if (copyBtn) {
      copyBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(shareUrl);
          showToast(`已複製網址：${shareUrl}`);
        } catch (_) {
          showToast("請長按或手動複製上方網址", true);
        }
      });
    }

    const maintEl = document.getElementById("settings-tables-list");
    maintEl.innerHTML = d.tables
      .map(
        (tb) => `
        <button class="mini-table-btn ${tb.status === "maintenance" ? "maint" : ""}" data-tid="${tb.id}">
          ${esc(tb.label)}<br/>
          <small>${tb.status === "maintenance" ? "維護中" : tb.status === "occupied" ? "使用中" : "空閒"}</small>
        </button>
      `
      )
      .join("");

    maintEl.querySelectorAll(".mini-table-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          await apiPost("/api/tables/toggle-maintenance", {
            table_id: Number(btn.dataset.tid),
          });
          showToast("球桌狀態已切換");
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });
  }

  // ==================== RENDER BRACKET ====================
  function renderBracket() {
    const d = state.data;
    const { playerMap, tableMap } = getMaps();
    const container = document.getElementById("bracket-container");

    const totalRounds = d.rounds.length;
    const q = state.bracketSearch.trim().toLowerCase();

    let roundsToShow = d.rounds;
    if (state.bracketRegion === "finals" && totalRounds > 3) {
      roundsToShow = d.rounds.filter((r) => r.round_num >= totalRounds - 2);
    }

    const colsHtml = roundsToShow
      .map((r) => {
        let roundMatches = d.matches.filter((m) => m.round_num === r.round_num);
        const totalInRound = roundMatches.length;
        if (state.bracketRegion === "top" && totalInRound > 1) {
          roundMatches = roundMatches.slice(0, totalInRound / 2);
        } else if (state.bracketRegion === "bottom" && totalInRound > 1) {
          roundMatches = roundMatches.slice(totalInRound / 2);
        }

        const cardsHtml = roundMatches
          .map((m) => {
            const p1 = playerMap.get(m.player1_id);
            const p2 = playerMap.get(m.player2_id);
            const tbl = m.table_id ? tableMap.get(m.table_id) : null;
            const hit =
              q &&
              ((p1 && p1.name.toLowerCase().includes(q)) ||
                (p2 && p2.name.toLowerCase().includes(q)) ||
                m.code.toLowerCase().includes(q));

            return `
              <div class="b-match st-${m.status} ${hit ? "search-hit" : ""}" data-mid="${m.id}">
                <div class="b-match-hdr">
                  <span>${esc(m.code)}</span>
                  <span>${tbl ? `T${tbl.table_number}` : m.status === "completed" ? "完賽" : "待派桌"}</span>
                </div>
                <div class="b-slot ${m.winner_id && m.winner_id === m.player1_id ? "winner" : ""}">
                  <span class="b-name">${esc(p1 ? `#${p1.seed} ${p1.name}` : "—")}</span>
                  <span class="b-score">${m.score1}</span>
                </div>
                <div class="b-slot ${m.winner_id && m.winner_id === m.player2_id ? "winner" : ""}">
                  <span class="b-name">${esc(p2 ? `#${p2.seed} ${p2.name}` : "—")}</span>
                  <span class="b-score">${m.score2}</span>
                </div>
              </div>
            `;
          })
          .join("");

        return `
          <div class="bracket-col">
            <div class="bracket-col-title">${esc(r.label)} (${roundMatches.length}場)</div>
            <div class="bracket-col-matches">${cardsHtml}</div>
          </div>
        `;
      })
      .join("");

    container.innerHTML = `<div class="bracket-columns">${colsHtml}</div>`;
    container.querySelectorAll(".b-match").forEach((el) => {
      el.addEventListener("click", () => {
        const allowRef = state.mode === "referee" && Boolean(state.refereeToken);
        openMatchModal(Number(el.dataset.mid), allowRef);
      });
    });
  }

  // ==================== MATCH MODAL ====================
  function openMatchModal(matchId, isReferee) {
    const { playerMap, tableMap, roundMap, matchMap } = getMaps();
    const m = matchMap.get(matchId);
    if (!m) return;

    const p1 = playerMap.get(m.player1_id);
    const p2 = playerMap.get(m.player2_id);
    const tbl = m.table_id ? tableMap.get(m.table_id) : null;
    const rInfo = roundMap.get(m.round_num);

    document.getElementById("modal-title").textContent = `${rInfo ? rInfo.label : ""} · ${m.code}`;
    const body = document.getElementById("modal-body");

    body.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
        <span class="pill ${STATUS_PILL[m.status]}">${STATUS_LABELS[m.status]}</span>
        <span class="muted-text">${tbl ? esc(tbl.label) : "尚未派桌"} · 搶 ${m.race_to} 局</span>
      </div>
      <div class="card" style="padding:14px;background:rgba(9,16,20,0.7);">
        <div style="display:flex;justify-content:space-between;margin-bottom:8px;">
          <strong>${esc(formatPlayerName(p1, "待定"))}</strong>
          <span>${m.score1} 局 ${m.p1_confirmed ? "✅" : "⏳"}</span>
        </div>
        <div style="display:flex;justify-content:space-between;">
          <strong>${esc(formatPlayerName(p2, "待定"))}</strong>
          <span>${m.score2} 局 ${m.p2_confirmed ? "✅" : "⏳"}</span>
        </div>
      </div>
      ${
        isReferee && m.player1_id && m.player2_id && m.status !== "completed"
          ? `
        <div class="mt-md">
          <h4 style="margin:0 0 8px;">裁判比分調整 / 直接結算</h4>
          <div class="form-row-2">
            <label><span>${esc(p1.name)} 分數</span><input type="number" id="mdl-s1" min="0" max="99" value="${m.score1}" /></label>
            <label><span>${esc(p2.name)} 分數</span><input type="number" id="mdl-s2" min="0" max="99" value="${m.score2}" /></label>
          </div>
          <div class="btn-row mt-sm">
            <button class="btn btn-secondary btn-sm" id="mdl-save-score">僅更新比分</button>
            <button class="btn btn-primary btn-sm" id="mdl-approve">✅ 結算並讓勝者晉級</button>
          </div>
          <div class="inline-form mt-md">
            <input type="number" id="mdl-race" min="1" max="25" value="${m.race_to}" />
            <button class="btn btn-ghost btn-sm" id="mdl-save-race">修改此場搶局數</button>
          </div>
        </div>
      `
          : ""
      }
    `;

    document.getElementById("match-modal").classList.remove("hidden");

    const saveScoreBtn = document.getElementById("mdl-save-score");
    if (saveScoreBtn) {
      saveScoreBtn.addEventListener("click", async () => {
        try {
          await apiPost("/api/matches/score", {
            match_id: m.id,
            score1: Number(document.getElementById("mdl-s1").value),
            score2: Number(document.getElementById("mdl-s2").value),
            actor: "referee",
          });
          showToast("比分已更新");
          document.getElementById("match-modal").classList.add("hidden");
        } catch (err) {
          showToast(err.message, true);
        }
      });
    }

    const approveBtn = document.getElementById("mdl-approve");
    if (approveBtn) {
      approveBtn.addEventListener("click", async () => {
        try {
          const res = await apiPost("/api/matches/verify", {
            match_id: m.id,
            action: "approve",
            score1: Number(document.getElementById("mdl-s1").value),
            score2: Number(document.getElementById("mdl-s2").value),
          });
          showToast(res.message || "已核准晉級");
          document.getElementById("match-modal").classList.add("hidden");
        } catch (err) {
          showToast(err.message, true);
        }
      });
    }

    const raceBtn = document.getElementById("mdl-save-race");
    if (raceBtn) {
      raceBtn.addEventListener("click", async () => {
        try {
          await apiPost("/api/matches/update-race", {
            match_id: m.id,
            race_to: Number(document.getElementById("mdl-race").value),
          });
          showToast("已修改此場搶局數");
          document.getElementById("match-modal").classList.add("hidden");
        } catch (err) {
          showToast(err.message, true);
        }
      });
    }
  }

  function renderAll() {
    if (!state.data) return;
    renderHeader();
    if (state.mode === "player") renderPlayerMode();
    if (state.mode === "referee") renderRefereeMode();
    if (state.mode === "bracket") renderBracket();
  }

  // ==================== WIRE STATIC EVENTS ====================
  function bindEvents() {
    document.querySelectorAll(".mode-btn").forEach((b) => {
      b.addEventListener("click", () => setMode(b.dataset.mode));
    });

    document.querySelectorAll(".subtab").forEach((b) => {
      b.addEventListener("click", () => setRefTab(b.dataset.reftab));
    });

    // Referee PIN Login & Logout & Change PIN
    document.getElementById("referee-pin-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const inp = document.getElementById("referee-pin-input");
      try {
        const res = await apiPost("/api/referee/login", { pin: inp.value.trim() });
        state.refereeToken = res.token;
        sessionStorage.setItem("bt_ref_token", res.token);
        inp.value = "";
        showToast("已解鎖裁判管理模式");
        await loadState();
      } catch (err) {
        showToast(err.message, true);
        inp.select();
      }
    });

    document.getElementById("btn-referee-lock").addEventListener("click", async () => {
      try {
        await apiPost("/api/referee/logout", {});
      } catch (_) {}
      state.refereeToken = "";
      sessionStorage.removeItem("bt_ref_token");
      showToast("已鎖定退出裁判模式");
      await loadState();
    });

    document.getElementById("change-pin-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const oldPin = document.getElementById("pin-old").value.trim();
      const newPin = document.getElementById("pin-new").value.trim();
      try {
        const res = await apiPost("/api/referee/change-pin", {
          old_pin: oldPin,
          new_pin: newPin,
        });
        document.getElementById("pin-old").value = "";
        document.getElementById("pin-new").value = "";
        showToast(res.message || "裁判密碼已更新");
      } catch (err) {
        showToast(err.message, true);
      }
    });

    // Player Login & Logout
    document.getElementById("player-login-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const nameInp = document.getElementById("login-player-name");
      const pinInp = document.getElementById("login-player-pin");
      try {
        const res = await apiPost("/api/player/login", {
          name: nameInp.value.trim(),
          pin: pinInp.value.trim(),
        });
        state.playerToken = res.token;
        state.selectedPlayerId = res.player.id;
        state.forceEarlyChecked = false;
        sessionStorage.setItem("bt_player_token", res.token);
        sessionStorage.setItem("bt_player_id", String(res.player.id));
        nameInp.value = "";
        pinInp.value = "";
        showToast(res.message || "登入成功");
        renderAll();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.getElementById("btn-player-logout").addEventListener("click", async () => {
      try {
        await apiPost("/api/player/logout", {});
      } catch (_) {}
      state.playerToken = "";
      state.selectedPlayerId = null;
      state.forceEarlyChecked = false;
      sessionStorage.removeItem("bt_player_token");
      sessionStorage.removeItem("bt_player_id");
      showToast("已登出參賽者頁面");
      renderAll();
    });

    document.getElementById("btn-auto-assign").addEventListener("click", async () => {
      try {
        const res = await apiPost("/api/tables/auto-assign");
        showToast(res.assigned ? `已自動為 ${res.assigned} 場比賽指派空桌！` : "目前沒有可配對的空桌或待派桌場次");
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.getElementById("ref-filter-round").addEventListener("change", (e) => {
      state.refFilterRound = e.target.value;
      renderRefereeMode();
    });
    document.getElementById("ref-filter-status").addEventListener("change", (e) => {
      state.refFilterStatus = e.target.value;
      renderRefereeMode();
    });
    document.getElementById("ref-filter-search").addEventListener("input", (e) => {
      state.refFilterSearch = e.target.value;
      renderRefereeMode();
    });

    document.getElementById("custom-count-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const inp = document.getElementById("custom-player-count");
      try {
        const res = await apiPost("/api/players/custom-count", {
          count: Number(inp.value),
          shuffle: false,
        });
        inp.value = String(res.actual_count);
        showToast(res.message || `已產生 ${res.actual_count} 人賽程表`);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.querySelectorAll(".btn-demo-fill").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const cnt = Number(btn.dataset.count);
        try {
          const res = await apiPost("/api/players/fill-demo", {
            count: cnt,
            generate_bracket: true,
            shuffle: true,
          });
          showToast(`已建立 ${res.count} 名選手並產生 ${res.bracket_size} 人賽程表！`);
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });

    document.getElementById("btn-generate-shuffle").addEventListener("click", async () => {
      try {
        await apiPost("/api/bracket/generate", { shuffle: true, auto_fit: true });
        showToast("已隨機抽籤並依參賽人數重排賽程！");
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.getElementById("btn-generate-seeded").addEventListener("click", async () => {
      try {
        await apiPost("/api/bracket/generate", { shuffle: false, auto_fit: true });
        showToast("已依種子序與參賽人數產生賽程！");
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.getElementById("btn-add-player").addEventListener("click", async () => {
      const nameInp = document.getElementById("add-player-name");
      const pinInp = document.getElementById("add-player-pin");
      try {
        const res = await apiPost("/api/players/add", {
          name: nameInp.value,
          student_id: pinInp.value,
        });
        nameInp.value = "";
        pinInp.value = "";
        showToast(res.message || "已新增選手");
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.getElementById("btn-import-replace").addEventListener("click", async () => {
      const txt = document.getElementById("bulk-players-text").value;
      try {
        const res = await apiPost("/api/players/import", {
          names: txt,
          replace: true,
          generate_bracket: true,
        });
        showToast(`已匯入 ${res.count} 名選手，並自動切換為 ${res.bracket_size} 人賽程表`);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.getElementById("btn-import-append").addEventListener("click", async () => {
      const txt = document.getElementById("bulk-players-text").value;
      try {
        const res = await apiPost("/api/players/import", {
          names: txt,
          replace: false,
          generate_bracket: false,
        });
        showToast(`已附加匯入 ${res.count} 名選手（賽制規模：${res.bracket_size} 人）`);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.getElementById("settings-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const res = await apiPost("/api/tournament/update", {
          name: document.getElementById("set-name").value,
          game_type: document.getElementById("set-game-type").value,
          bracket_size: Number(document.getElementById("set-bracket-size").value),
          table_count: Number(document.getElementById("set-table-count").value),
          default_race_to: Number(document.getElementById("set-race-to").value),
        });
        showToast(res.message || "設定已儲存");
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.querySelectorAll("#bracket-region-btns .btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.bracketRegion = btn.dataset.region;
        document.querySelectorAll("#bracket-region-btns .btn").forEach((b) => {
          b.classList.toggle("active", b === btn);
        });
        renderBracket();
      });
    });

    document.getElementById("bracket-search").addEventListener("input", (e) => {
      state.bracketSearch = e.target.value;
      renderBracket();
    });

    document.getElementById("modal-close").addEventListener("click", () => {
      document.getElementById("match-modal").classList.add("hidden");
    });
    document.getElementById("match-modal").addEventListener("click", (e) => {
      if (e.target.id === "match-modal") {
        document.getElementById("match-modal").classList.add("hidden");
      }
    });
  }

  // ==================== INIT ====================
  (async () => {
    bindEvents();
    await verifyStoredTokens();
    setMode(state.mode);
    setRefTab(state.refTab);
    await loadState();
    connectSSE();
    setInterval(loadState, 8000);
  })();
})();
