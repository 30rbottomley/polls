/* Spartan Polls: shared storage (Supabase or local), theme and helpers */
(function () {
  const C = window.POLLS_CONFIG || {};
  const SB = (C.supabaseUrl || "").replace(/\/$/, "");
  const KEY = C.supabaseAnonKey || "";
  const useSB = C.backend === "supabase" && !!SB && !!KEY;

  const PRESETS = {
    "Spartan Green": {
      primary: "#18453B", accent: "#2E8B57", background: "#0B2A24",
      card: "#FFFFFF", text: "#0F2B24", title: "#FFFFFF",
      bars: ["#2E8B57", "#5FBF8A", "#C9A227", "#A7D9B9", "#FFFFFF", "#7FB8A4"]
    },
    "Midnight Green": {
      primary: "#0E2E27", accent: "#1F7A55", background: "#041410",
      card: "#0F2A24", text: "#E8F5EF", title: "#FFFFFF",
      bars: ["#1F9D6B", "#5FBF8A", "#E0B93A", "#A7D9B9", "#FFFFFF", "#7FB8A4"]
    },
    "Gold & Green": {
      primary: "#18453B", accent: "#C9A227", background: "#0B2A24",
      card: "#FFFFFF", text: "#0F2B24", title: "#FFFFFF",
      bars: ["#C9A227", "#2E8B57", "#E8D28A", "#5FBF8A", "#FFFFFF", "#7FB8A4"]
    }
  };

  const FONTS = [
    { value: "'Montserrat', 'Segoe UI', system-ui, sans-serif", label: "Modern (Montserrat)" },
    { value: "Georgia, serif", label: "Classic (Georgia)" },
    { value: "'Trebuchet MS', sans-serif", label: "Friendly (Trebuchet)" },
    { value: "Impact, 'Arial Narrow', sans-serif", label: "Bold (Impact)" }
  ];

  const DEFAULT_THEME = {
    name: "Spartan Green",
    schoolName: C.schoolName || "Morning Announcements",
    font: FONTS[0].value,
    chart: "bar",
    showCounts: true,
    showPercent: true,
    colors: { ...PRESETS["Spartan Green"] }
  };

  const esc = s => String(s ?? "").replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

  function voterId() {
    let v = localStorage.getItem("polls-voter");
    if (!v) { v = uid() + uid(); localStorage.setItem("polls-voter", v); }
    return v;
  }

  function mergeState(s) {
    s = s || {};
    const t = s.theme || {};
    return {
      poll: s.poll || null,
      showResults: s.showResults !== false,
      theme: { ...DEFAULT_THEME, ...t, colors: { ...DEFAULT_THEME.colors, ...(t.colors || {}) } }
    };
  }

  function applyTheme(t) {
    const r = document.documentElement.style, c = t.colors;
    r.setProperty("--primary", c.primary);
    r.setProperty("--accent", c.accent);
    r.setProperty("--bg", c.background);
    r.setProperty("--card", c.card);
    r.setProperty("--text", c.text);
    r.setProperty("--title", c.title);
    r.setProperty("--font", t.font);
    document.querySelectorAll("[data-school]").forEach(el => el.textContent = t.schoolName);
  }

  // Supabase REST headers
  const sbHeaders = (extra = {}) => ({
    apikey: KEY,
    Authorization: "Bearer " + KEY,
    "Content-Type": "application/json",
    ...extra
  });

  // ----- Local backend (same browser, across tabs/windows) -----
  const bc = ("BroadcastChannel" in window) ? new BroadcastChannel("polls-sync") : null;
  const subs = [];
  function notifyLocal(k) { subs.slice().forEach(s => { if (s.key === k) s.fire(); }); }
  if (bc) bc.onmessage = e => notifyLocal(e.data);
  window.addEventListener("storage", e => {
    if (e.key && e.key.startsWith("polls:")) notifyLocal(e.key.slice(6));
  });
  const lsGet = k => { try { return JSON.parse(localStorage.getItem("polls:" + k)); } catch { return null; } };
  function lsSet(k, v) {
    localStorage.setItem("polls:" + k, JSON.stringify(v));
    if (bc) bc.postMessage(k);
    notifyLocal(k);
  }

  // ----- Supabase helpers -----
  // Live updates via Realtime websocket, with a light poll as a safety net.
  let rtSocket = null;
  const rtListeners = new Set();
  function startRealtime() {
    if (rtSocket || !useSB) return;
    const wsUrl = SB.replace(/^http/, "ws") + "/realtime/v1/websocket?apikey=" + KEY + "&vsn=1.0.0";
    rtSocket = new WebSocket(wsUrl);
    let ref = 0;
    rtSocket.onopen = () => {
      ["app_state", "votes"].forEach(t => rtSocket.send(JSON.stringify({
        topic: "realtime:public:" + t, event: "phx_join",
        payload: { config: { postgres_changes: [{ event: "*", schema: "public", table: t }] } },
        ref: String(++ref)
      })));
    };
    rtSocket.onmessage = e => {
      try {
        const m = JSON.parse(e.data);
        if (m.event === "postgres_changes" || m.event === "INSERT" || m.event === "UPDATE") {
          rtListeners.forEach(fn => fn());
        }
      } catch {}
    };
    rtSocket.onclose = () => { rtSocket = null; setTimeout(startRealtime, 3000); };
  }

  async function sbGetState() {
    const r = await fetch(`${SB}/rest/v1/app_state?id=eq.1&select=data`, {
      headers: sbHeaders(), cache: "no-store"
    });
    const rows = await r.json();
    return rows[0] ? rows[0].data : null;
  }

  async function sbGetVotes(pid) {
    const r = await fetch(`${SB}/rest/v1/votes?poll_id=eq.${encodeURIComponent(pid)}&select=voter_id,option_id`, {
      headers: sbHeaders(), cache: "no-store"
    });
    const rows = await r.json();
    const map = {};
    rows.forEach(x => map[x.voter_id] = x.option_id);
    return map;
  }

  // ----- Generic API -----
  // Watch "state" or "votes/<pollId>". Calls cb now and on every change.
  function watch(path, cb, ms = 1500) {
    if (useSB) {
      let last = null, stopped = false;
      const load = async () => {
        if (stopped) return;
        try {
          const val = path === "state"
            ? await sbGetState()
            : await sbGetVotes(path.split("/")[1]);
          const txt = JSON.stringify(val);
          if (txt !== last) { last = txt; cb(val); }
        } catch (e) { /* offline: retry on next tick */ }
      };
      const listener = () => load();
      rtListeners.add(listener);
      startRealtime();
      load();
      const timer = setInterval(load, Math.max(ms, 3000)); // safety net
      return () => { stopped = true; rtListeners.delete(listener); clearInterval(timer); };
    }
    const s = { key: path, fire: () => cb(lsGet(path)) };
    subs.push(s);
    s.fire();
    return () => { const i = subs.indexOf(s); if (i >= 0) subs.splice(i, 1); };
  }

  async function set(path, value) {
    if (useSB) {
      try {
        const r = await fetch(`${SB}/rest/v1/app_state?id=eq.1`, {
          method: "PATCH",
          headers: sbHeaders({ Prefer: "return=minimal" }),
          body: JSON.stringify({ data: value, updated_at: new Date().toISOString() })
        });
        return r.ok;
      } catch { return false; }
    }
    lsSet(path, value);
    return true;
  }

  // Returns "ok" | "dupe" | "error"
  async function castVote(pid, voter, optId) {
    if (useSB) {
      try {
        const r = await fetch(`${SB}/rest/v1/votes`, {
          method: "POST",
          headers: sbHeaders({ Prefer: "return=minimal" }),
          body: JSON.stringify({ poll_id: pid, voter_id: voter, option_id: optId })
        });
        if (r.ok) return "ok";
        // 409 = primary key conflict: this device already voted on this poll
        if (r.status === 409) return "dupe";
        return "error";
      } catch { return "error"; }
    }
    const map = lsGet("votes/" + pid) || {};
    if (map[voter]) return "dupe";
    map[voter] = optId;
    lsSet("votes/" + pid, map);
    return "ok";
  }

  function tally(map, options) {
    const c = {};
    options.forEach(o => c[o.id] = 0);
    Object.values(map || {}).forEach(v => {
      if (Object.prototype.hasOwnProperty.call(c, v)) c[v]++;
    });
    return c;
  }

  window.Polls = {
    C, PRESETS, FONTS, DEFAULT_THEME, mergeState, applyTheme,
    watch, set, castVote, tally, voterId, uid, esc
  };
})();
