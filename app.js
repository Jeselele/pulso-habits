import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, APP_TIMEZONE } from "./config.js";
import {
  getAll,
  putOne,
  replaceStore,
  clearAllLocalData,
  getMeta,
  setMeta,
  queueMutation,
  getOutbox,
  removeOutboxItem
} from "./db.js";

// Initialize Supabase client (UMD global from cdn.jsdelivr.net)
const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true
  }
});

// App state
const state = {
  user: null,
  authMode: "signin",
  activeTab: "today",
  selectedDate: getLocalDateISO(),
  discreetMode: false,
  goalFilter: "all",
  syncing: false,
  habits: [],
  logs: [],
  checkins: [],
  goals: [],
  gymSessions: [],
  financeSnapshots: [],
  weeklyPlans: [],
  outboxCount: 0,
  lastSyncAt: null,
  badModal: {
    habitId: null,
    count: 1,
    contextTag: null,
    triggerTag: null
  }
};

const TRIGGER_LABELS = {
  estres: "Estrés",
  aburrimiento: "Aburrimiento",
  noche_celular: "Noche / Celular",
  social: "Social",
  ansiedad: "Ansiedad",
  otro: "Otro"
};

const HORIZON_LABELS = {
  weekly: "Semana",
  monthly: "Mes",
  long_term: "Largo plazo"
};

const $ = (id) => document.getElementById(id);

function getLocalDateISO(dateObj = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: APP_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(dateObj);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

function shiftDateISO(iso, deltaDays) {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays, 12, 0, 0));
  return dt.toISOString().slice(0, 10);
}

function formatReadableDate(iso) {
  const today = getLocalDateISO();
  const yesterday = shiftDateISO(today, -1);
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const full = new Intl.DateTimeFormat("es-EC", {
    weekday: "long",
    day: "numeric",
    month: "short",
    timeZone: "UTC"
  }).format(dt);
  if (iso === today) return { title: "Hoy", sub: full };
  if (iso === yesterday) return { title: "Ayer", sub: full };
  return { title: full, sub: iso };
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add("hidden"), 2400);
}

function displayHabitName(habit) {
  if (state.discreetMode && habit.is_sensitive) {
    return habit.discreet_label || "Privado";
  }
  return habit.name;
}

function getLogFor(habitId, dateIso) {
  return state.logs.find((l) => l.habit_id === habitId && l.log_date === dateIso) || null;
}

function getCheckinFor(dateIso) {
  return state.checkins.find((c) => c.log_date === dateIso) || null;
}

function getGymForDate(dateIso) {
  return state.gymSessions.find((g) => g.session_date === dateIso) || null;
}

function updateSyncIndicator(statusOverride = null) {
  const pill = $("sync-pill");
  const text = $("sync-text");
  const detail = $("sync-detail");

  pill.className = "sync-pill";
  if (statusOverride === "error") {
    pill.classList.add("error");
    text.textContent = "Error al sincronizar";
  } else if (!navigator.onLine) {
    pill.classList.add("offline");
    text.textContent = state.outboxCount > 0
      ? `Sin conexión · ${state.outboxCount} pend.`
      : "Sin conexión (local)";
  } else if (state.syncing) {
    pill.classList.add("pending");
    text.textContent = "Sincronizando…";
  } else if (state.outboxCount > 0) {
    pill.classList.add("pending");
    text.textContent = `Pendiente (${state.outboxCount})`;
  } else {
    pill.classList.add("online");
    text.textContent = "Sincronizado";
  }

  if (detail) {
    const last = state.lastSyncAt
      ? new Date(state.lastSyncAt).toLocaleString("es-EC", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "short" })
      : "Nunca";
    detail.textContent = `Pendientes: ${state.outboxCount} · Último sync: ${last}`;
  }
}

// =========================================
// Local Cache + Outbox Sync Engine
// =========================================
async function loadFromIndexedDB() {
  const [habits, logs, checkins, goals, gymSessions, financeSnapshots, weeklyPlans, outbox, lastSyncAt, discreetDefault] =
    await Promise.all([
      getAll("habits"),
      getAll("habit_logs"),
      getAll("daily_checkins"),
      getAll("goals"),
      getAll("gym_sessions"),
      getAll("finance_snapshots"),
      getAll("weekly_plans"),
      getOutbox(),
      getMeta("lastSyncAt", null),
      getMeta("discreetDefault", false)
    ]);

  state.habits = habits.sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
  state.logs = logs;
  state.checkins = checkins;
  state.goals = goals.sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
  state.gymSessions = gymSessions.sort((a, b) => b.session_date.localeCompare(a.session_date));
  state.financeSnapshots = financeSnapshots.sort((a, b) => b.period_end.localeCompare(a.period_end));
  state.weeklyPlans = weeklyPlans.sort((a, b) => b.week_start.localeCompare(a.week_start));
  state.outboxCount = outbox.length;
  state.lastSyncAt = lastSyncAt;
  state.discreetMode = Boolean(discreetDefault);

  $("pref-discreet-default").checked = state.discreetMode;
  $("btn-discreet").setAttribute("aria-pressed", String(state.discreetMode));
  $("discreet-icon").textContent = state.discreetMode ? "🙈" : "👁️";
}

async function flushOutbox() {
  if (!navigator.onLine || !state.user) return true;
  const ops = await getOutbox();
  state.outboxCount = ops.length;
  updateSyncIndicator();

  for (const op of ops) {
    let res;
    if (op.action === "upsert") {
      const opts = op.onConflict ? { onConflict: op.onConflict } : undefined;
      res = await sb.from(op.table).upsert(op.payload, opts);
    } else if (op.action === "delete") {
      res = await sb.from(op.table).delete().eq("id", op.payload.id);
    }

    if (res?.error) {
      console.error("Outbox sync error:", op, res.error);
      return false;
    }
    await removeOutboxItem(op.opId);
    state.outboxCount = Math.max(0, state.outboxCount - 1);
  }
  return true;
}

async function syncAll({ silent = false } = {}) {
  if (!state.user || state.syncing) return;
  if (!navigator.onLine) {
    updateSyncIndicator();
    if (!silent) showToast("Sin conexión: guardado localmente");
    return;
  }

  state.syncing = true;
  updateSyncIndicator();

  try {
    const flushed = await flushOutbox();
    if (!flushed) {
      state.syncing = false;
      updateSyncIndicator("error");
      if (!silent) showToast("Algunos cambios siguen pendientes");
      return;
    }

    const since90 = shiftDateISO(getLocalDateISO(), -90);
    const [habitsRes, logsRes, checkinsRes, goalsRes, gymRes, finRes, plansRes] = await Promise.all([
      sb.from("habits").select("*").order("sort_order", { ascending: true }),
      sb.from("habit_logs").select("*").gte("log_date", since90).order("log_date", { ascending: false }),
      sb.from("daily_checkins").select("*").gte("log_date", since90).order("log_date", { ascending: false }),
      sb.from("goals").select("*").order("created_at", { ascending: false }),
      sb.from("gym_sessions").select("*").order("session_date", { ascending: false }).limit(60),
      sb.from("finance_snapshots").select("*").order("period_end", { ascending: false }).limit(12),
      sb.from("weekly_plans").select("*").order("week_start", { ascending: false }).limit(12)
    ]);

    const firstErr = [habitsRes, logsRes, checkinsRes, goalsRes, gymRes, finRes, plansRes].find((r) => r.error)?.error;
    if (firstErr) throw firstErr;

    await Promise.all([
      replaceStore("habits", habitsRes.data || []),
      replaceStore("habit_logs", logsRes.data || []),
      replaceStore("daily_checkins", checkinsRes.data || []),
      replaceStore("goals", goalsRes.data || []),
      replaceStore("gym_sessions", gymRes.data || []),
      replaceStore("finance_snapshots", finRes.data || []),
      replaceStore("weekly_plans", plansRes.data || [])
    ]);

    const nowIso = new Date().toISOString();
    await setMeta("lastSyncAt", nowIso);
    state.lastSyncAt = nowIso;
    await loadFromIndexedDB();
    renderAll();
    state.syncing = false;
    updateSyncIndicator();
    if (!silent) showToast("Sincronizado");
  } catch (err) {
    console.error("Sync failed:", err);
    state.syncing = false;
    updateSyncIndicator("error");
    if (!silent) showToast("No se pudo sincronizar ahora");
  }
}

async function applyLocalAndQueue({ store, item, op }) {
  await putOne(store, item);
  await queueMutation(op);
  const ops = await getOutbox();
  state.outboxCount = ops.length;
  updateSyncIndicator();
  if (navigator.onLine) {
    syncAll({ silent: true });
  }
}

// =========================================
// Mutations (Optimistic + Offline-Safe)
// =========================================
async function toggleGoodHabit(habit) {
  const existing = getLogFor(habit.id, state.selectedDate);
  const nextCompleted = !(existing && existing.completed);
  const nowIso = new Date().toISOString();

  const record = {
    id: existing?.id || crypto.randomUUID(),
    user_id: state.user.id,
    habit_id: habit.id,
    log_date: state.selectedDate,
    completed: nextCompleted,
    count: nextCompleted ? 1 : 0,
    context_tag: existing?.context_tag || null,
    trigger_tag: null,
    note: existing?.note || null,
    source: existing?.source === "calendar" && nextCompleted ? "calendar" : "pwa",
    client_updated_at: nowIso
  };

  // Update in-memory immediately for 0ms feel
  state.logs = state.logs.filter((l) => !(l.habit_id === habit.id && l.log_date === state.selectedDate));
  state.logs.push(record);
  renderToday();
  renderProgress();

  await applyLocalAndQueue({
    store: "habit_logs",
    item: record,
    op: {
      table: "habit_logs",
      action: "upsert",
      onConflict: "user_id,habit_id,log_date",
      dedupeKey: `${habit.id}:${state.selectedDate}`,
      payload: record
    }
  });
}

function openBadHabitModal(habit) {
  const existing = getLogFor(habit.id, state.selectedDate);
  state.badModal = {
    habitId: habit.id,
    count: existing && existing.completed ? Math.max(1, existing.count || 1) : 1,
    contextTag: existing?.context_tag || (habit.tracking_mode === "social_rule" ? "social" : null),
    triggerTag: existing?.trigger_tag || null
  };

  $("bad-modal-title").textContent = displayHabitName(habit);
  $("bad-modal-count").textContent = String(state.badModal.count);
  $("bad-modal-note").value = existing?.note || "";

  const isSocial = habit.tracking_mode === "social_rule";
  $("social-rule-section").classList.toggle("hidden", !isSocial);
  $("count-section").classList.toggle("hidden", isSocial);

  document.querySelectorAll("#social-rule-section .chip-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.context === state.badModal.contextTag);
  });
  document.querySelectorAll("#trigger-chips .chip-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.trigger === state.badModal.triggerTag);
  });

  $("modal-bad-log").classList.remove("hidden");
}

async function saveBadHabitLog({ clear = false } = {}) {
  const habit = state.habits.find((h) => h.id === state.badModal.habitId);
  if (!habit) return;
  const existing = getLogFor(habit.id, state.selectedDate);
  const nowIso = new Date().toISOString();

  const record = {
    id: existing?.id || crypto.randomUUID(),
    user_id: state.user.id,
    habit_id: habit.id,
    log_date: state.selectedDate,
    completed: !clear,
    count: clear ? 0 : (habit.tracking_mode === "social_rule" ? 1 : state.badModal.count),
    context_tag: clear ? null : (habit.tracking_mode === "social_rule" ? state.badModal.contextTag : null),
    trigger_tag: clear ? null : state.badModal.triggerTag,
    note: clear ? null : ($("bad-modal-note").value.trim() || null),
    source: "pwa",
    client_updated_at: nowIso
  };

  state.logs = state.logs.filter((l) => !(l.habit_id === habit.id && l.log_date === state.selectedDate));
  state.logs.push(record);
  $("modal-bad-log").classList.add("hidden");
  renderToday();
  renderProgress();

  await applyLocalAndQueue({
    store: "habit_logs",
    item: record,
    op: {
      table: "habit_logs",
      action: "upsert",
      onConflict: "user_id,habit_id,log_date",
      dedupeKey: `${habit.id}:${state.selectedDate}`,
      payload: record
    }
  });
  showToast(clear ? "Marcado limpio" : "Registro guardado");
}

async function saveDailyCheckin(overrides = {}) {
  const existing = getCheckinFor(state.selectedDate);
  const weightVal = $("checkin-weight").value.trim();
  const parsedWeight = weightVal ? Number(weightVal) : null;
  const energy = overrides.energy !== undefined ? overrides.energy : (existing?.energy ?? null);
  const quickNote = $("checkin-note").value.trim() || null;

  const record = {
    id: existing?.id || crypto.randomUUID(),
    user_id: state.user.id,
    log_date: state.selectedDate,
    energy,
    weight_kg: Number.isFinite(parsedWeight) && parsedWeight > 30 && parsedWeight < 250 ? parsedWeight : null,
    quick_note: quickNote,
    client_updated_at: new Date().toISOString()
  };

  state.checkins = state.checkins.filter((c) => c.log_date !== state.selectedDate);
  state.checkins.push(record);
  $("checkin-saved-hint").textContent = "Guardado";
  renderProgress();

  await applyLocalAndQueue({
    store: "daily_checkins",
    item: record,
    op: {
      table: "daily_checkins",
      action: "upsert",
      onConflict: "user_id,log_date",
      dedupeKey: `checkin:${state.selectedDate}`,
      payload: record
    }
  });
}

async function saveHabitFromModal(e) {
  e.preventDefault();
  const idInput = $("habit-id").value;
  const existing = idInput ? state.habits.find((h) => h.id === idInput) : null;
  const maxOrder = state.habits.reduce((m, h) => Math.max(m, h.sort_order || 0), 0);

  const record = {
    id: existing?.id || crypto.randomUUID(),
    user_id: state.user.id,
    name: $("habit-name").value.trim(),
    kind: $("habit-kind").value,
    tracking_mode: $("habit-mode").value,
    category: $("habit-category").value,
    target_per_week: Number($("habit-target").value) || 0,
    is_sensitive: $("habit-sensitive").checked,
    discreet_label: $("habit-discreet-label").value.trim() || null,
    sort_order: existing?.sort_order ?? (maxOrder + 10),
    is_active: existing?.is_active ?? true
  };

  state.habits = state.habits.filter((h) => h.id !== record.id);
  state.habits.push(record);
  state.habits.sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));

  $("modal-habit").classList.add("hidden");
  renderAll();

  await applyLocalAndQueue({
    store: "habits",
    item: record,
    op: {
      table: "habits",
      action: "upsert",
      dedupeKey: `habit:${record.id}`,
      payload: record
    }
  });
  showToast(existing ? "Hábito actualizado" : "Hábito creado");
}

async function toggleHabitActive(habit) {
  const updated = { ...habit, is_active: !habit.is_active };
  state.habits = state.habits.map((h) => (h.id === habit.id ? updated : h));
  renderAll();

  await applyLocalAndQueue({
    store: "habits",
    item: updated,
    op: {
      table: "habits",
      action: "upsert",
      dedupeKey: `habit:${updated.id}`,
      payload: updated
    }
  });
}

async function saveGoalFromModal(e) {
  e.preventDefault();
  const nowIso = new Date().toISOString();
  const record = {
    id: crypto.randomUUID(),
    user_id: state.user.id,
    title: $("goal-title").value.trim(),
    details: $("goal-details").value.trim() || null,
    horizon: $("goal-horizon").value,
    area: $("goal-area").value,
    status: "active",
    created_at: nowIso
  };

  state.goals.unshift(record);
  $("modal-goal").classList.add("hidden");
  $("goal-form").reset();
  renderPlanAndGoals();

  await applyLocalAndQueue({
    store: "goals",
    item: record,
    op: {
      table: "goals",
      action: "upsert",
      dedupeKey: `goal:${record.id}`,
      payload: record
    }
  });
  showToast("Enfoque guardado");
}

async function toggleGoalDone(goal) {
  const updated = {
    ...goal,
    status: goal.status === "completed" ? "active" : "completed"
  };
  state.goals = state.goals.map((g) => (g.id === goal.id ? updated : g));
  renderPlanAndGoals();

  await applyLocalAndQueue({
    store: "goals",
    item: updated,
    op: {
      table: "goals",
      action: "upsert",
      dedupeKey: `goal:${updated.id}`,
      payload: updated
    }
  });
}

async function togglePlanActionItem(plan, itemId) {
  const nextItems = (plan.action_items || []).map((it) =>
    it.id === itemId ? { ...it, done: !it.done } : it
  );
  const updated = { ...plan, action_items: nextItems };
  state.weeklyPlans = state.weeklyPlans.map((p) => (p.id === plan.id ? updated : p));
  renderPlanAndGoals();

  await applyLocalAndQueue({
    store: "weekly_plans",
    item: updated,
    op: {
      table: "weekly_plans",
      action: "upsert",
      onConflict: "user_id,week_label",
      dedupeKey: `plan:${plan.week_label}`,
      payload: updated
    }
  });
}

// =========================================
// Rendering
// =========================================
function renderAll() {
  renderToday();
  renderProgress();
  renderPlanAndGoals();
  renderManageHabits();
  updateSyncIndicator();
}

function renderToday() {
  const { title, sub } = formatReadableDate(state.selectedDate);
  $("today-label").textContent = title;
  $("today-sub").textContent = sub;
  $("btn-next-day").disabled = state.selectedDate >= getLocalDateISO();

  const activeHabits = state.habits.filter((h) => h.is_active);
  const goodHabits = activeHabits.filter((h) => h.kind === "good");
  const badHabits = activeHabits.filter((h) => h.kind === "bad");

  let goodDone = 0;
  let badRuleBreaks = 0;
  const gymOnDate = getGymForDate(state.selectedDate);

  // Good habits list
  const goodContainer = $("good-habits-list");
  goodContainer.innerHTML = "";
  for (const h of goodHabits) {
    const log = getLogFor(h.id, state.selectedDate);
    const done = Boolean(log && log.completed);
    if (done) goodDone++;

    const isGymHabit = h.name.toLowerCase().includes("gym");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `habit-card${done ? " done-good" : ""}`;
    btn.innerHTML = `
      <div class="habit-main">
        <div class="habit-name">${escapeHtml(displayHabitName(h))}</div>
        <div class="habit-meta">
          <span>Meta ${h.target_per_week}/sem</span>
          ${isGymHabit && gymOnDate ? `<span class="pill accent">📅 ${escapeHtml(gymOnDate.focus_area || "Calendar")} · ${gymOnDate.duration_minutes}m</span>` : ""}
        </div>
      </div>
      <div class="check-circle">${done ? "✓" : ""}</div>
    `;
    btn.addEventListener("click", () => toggleGoodHabit(h));
    goodContainer.appendChild(btn);
  }

  // Bad habits list
  const badContainer = $("bad-habits-list");
  badContainer.innerHTML = "";
  for (const h of badHabits) {
    const log = getLogFor(h.id, state.selectedDate);
    const logged = Boolean(log && log.completed && (log.count || 0) > 0);
    const isSocialOk = logged && h.tracking_mode === "social_rule" && log.context_tag === "social";
    if (logged && !isSocialOk) badRuleBreaks++;

    let cardCls = "habit-card";
    let badgeText = "Limpio";
    if (isSocialOk) {
      cardCls += " logged-social";
      badgeText = "Social ✓";
    } else if (logged) {
      cardCls += " logged-bad";
      badgeText = h.tracking_mode === "social_rule" ? "Fuera de regla" : `${log.count}×`;
    }

    const triggerLabel = log?.trigger_tag ? TRIGGER_LABELS[log.trigger_tag] || log.trigger_tag : null;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = cardCls;
    btn.innerHTML = `
      <div class="habit-main">
        <div class="habit-name">${escapeHtml(displayHabitName(h))}</div>
        <div class="habit-meta">
          ${triggerLabel ? `<span class="pill warn">${escapeHtml(triggerLabel)}</span>` : "<span>Toca para registrar</span>"}
          ${log?.note ? `<span>${escapeHtml(log.note)}</span>` : ""}
        </div>
      </div>
      <div class="bad-badge">${badgeText}</div>
    `;
    btn.addEventListener("click", () => openBadHabitModal(h));
    badContainer.appendChild(btn);
  }

  // Top summary strip
  $("today-good-ratio").textContent = `${goodDone} / ${goodHabits.length}`;
  $("today-bad-status").textContent = badRuleBreaks === 0 ? "Limpio ✓" : `${badRuleBreaks} alerta${badRuleBreaks > 1 ? "s" : ""}`;
  const pct = goodHabits.length ? Math.round((goodDone / goodHabits.length) * 100) : 0;
  $("today-pct").textContent = `${pct}%`;

  // Daily check-in values
  const checkin = getCheckinFor(state.selectedDate);
  $("checkin-weight").value = checkin?.weight_kg ?? "";
  $("checkin-note").value = checkin?.quick_note ?? "";
  $("checkin-saved-hint").textContent = checkin ? "Cargado" : "";
  document.querySelectorAll("#energy-picker .chip-btn").forEach((b) => {
    b.classList.toggle("active", Number(b.dataset.energy) === checkin?.energy);
  });
}

function renderProgress() {
  const today = getLocalDateISO();
  const last7 = Array.from({ length: 7 }, (_, i) => shiftDateISO(today, -i));
  const last14 = Array.from({ length: 14 }, (_, i) => shiftDateISO(today, -(13 - i)));
  const last30Start = shiftDateISO(today, -29);

  const activeGood = state.habits.filter((h) => h.is_active && h.kind === "good");
  const activeBad = state.habits.filter((h) => h.is_active && h.kind === "bad");

  // KPI 1: 7d good habit rate
  let possible7 = activeGood.length * 7;
  let done7 = 0;
  for (const d of last7) {
    for (const h of activeGood) {
      const l = getLogFor(h.id, d);
      if (l && l.completed) done7++;
    }
  }
  $("kpi-good-7d").textContent = possible7 ? `${Math.round((done7 / possible7) * 100)}%` : "—";

  // KPI 2: Clean days in last 7d (no rule breaks)
  let cleanDays = 0;
  for (const d of last7) {
    const broke = activeBad.some((h) => {
      const l = getLogFor(h.id, d);
      if (!l || !l.completed || (l.count || 0) === 0) return false;
      if (h.tracking_mode === "social_rule" && l.context_tag === "social") return false;
      return true;
    });
    if (!broke) cleanDays++;
  }
  $("kpi-clean-7d").textContent = `${cleanDays} / 7`;

  // KPI 3: Gym count
  $("kpi-gym-count").textContent = `${state.gymSessions.length} reg.`;

  // KPI 4: Latest weight
  const latestWeightCheckin = [...state.checkins]
    .filter((c) => c.weight_kg != null)
    .sort((a, b) => b.log_date.localeCompare(a.log_date))[0];
  $("kpi-weight").textContent = latestWeightCheckin ? `${latestWeightCheckin.weight_kg} kg` : "Sin reg.";

  // 14-day heatmap
  const heatEl = $("heatmap-list");
  heatEl.innerHTML = "";
  for (const h of state.habits.filter((x) => x.is_active)) {
    const dotsHtml = last14.map((d) => {
      const l = getLogFor(h.id, d);
      let cls = "h-dot";
      if (h.kind === "good") {
        if (l && l.completed) cls += " good";
      } else {
        if (l && l.completed && (l.count || 0) > 0) {
          cls += (h.tracking_mode === "social_rule" && l.context_tag === "social") ? " social" : " bad";
        } else {
          cls += " clean";
        }
      }
      return `<span class="${cls}" title="${d}"></span>`;
    }).join("");

    const row = document.createElement("div");
    row.className = "heatmap-row";
    row.innerHTML = `
      <div class="row-between">
        <span class="small strong">${escapeHtml(displayHabitName(h))}</span>
        <span class="small muted">${h.kind === "good" ? "Últimos 14d" : "Verde = limpio"}</span>
      </div>
      <div class="heatmap-dots">${dotsHtml}</div>
    `;
    heatEl.appendChild(row);
  }

  // Triggers breakdown (last 30 days)
  const triggerCounts = {};
  for (const l of state.logs) {
    if (l.log_date >= last30Start && l.completed && l.trigger_tag) {
      triggerCounts[l.trigger_tag] = (triggerCounts[l.trigger_tag] || 0) + (l.count || 1);
    }
  }
  const triggerEntries = Object.entries(triggerCounts).sort((a, b) => b[1] - a[1]);
  const trigEl = $("triggers-box");
  if (!triggerEntries.length) {
    trigEl.innerHTML = `<p class="muted small" style="margin:0;">Sin detonantes registrados en los últimos 30 días. Al marcar un hábito a reducir, elige el detonante para detectar patrones.</p>`;
  } else {
    const maxC = triggerEntries[0][1];
    trigEl.innerHTML = triggerEntries.map(([tag, cnt]) => `
      <div class="bar-row">
        <div class="row-between small">
          <span>${escapeHtml(TRIGGER_LABELS[tag] || tag)}</span>
          <strong>${cnt}×</strong>
        </div>
        <div class="bar-track"><div class="bar-fill" style="width:${Math.round((cnt / maxC) * 100)}%"></div></div>
      </div>
    `).join("");
  }

  // Gym sessions from Google Calendar
  const gymEl = $("gym-list");
  if (!state.gymSessions.length) {
    gymEl.innerHTML = `<div class="card muted small">Aún no hay sesiones sincronizadas desde Google Calendar.</div>`;
  } else {
    gymEl.innerHTML = state.gymSessions.slice(0, 8).map((g) => `
      <div class="card stack-sm">
        <div class="row-between">
          <strong class="small">${escapeHtml(g.focus_area || g.title)}</strong>
          <span class="pill accent">${g.duration_minutes} min</span>
        </div>
        <div class="habit-meta">
          <span>${escapeHtml(g.session_date)}</span>
          <span class="pill ${g.is_usual_gym ? "good" : "warn"}">${escapeHtml(g.location_name)}</span>
          ${g.with_friends ? `<span class="pill">Con amigos</span>` : ""}
        </div>
        ${g.routine_summary ? `<div class="muted small">${escapeHtml(g.routine_summary)}</div>` : ""}
      </div>
    `).join("");
  }

  // Finance snapshots from Wallet
  const finEl = $("finance-box");
  if (!state.financeSnapshots.length) {
    finEl.innerHTML = `<div class="card muted small">Sin resúmenes financieros sincronizados todavía.</div>`;
  } else {
    finEl.innerHTML = state.financeSnapshots.slice(0, 3).map((f) => `
      <div class="card stack-sm">
        <div class="row-between">
          <strong>Periodo ${escapeHtml(f.period_label)}</strong>
          <span class="pill good">${f.days_logged} días activos</span>
        </div>
        <div class="habit-meta">
          <span>Total egresos: $${Number(f.total_expenses_usd).toFixed(2)}</span>
          <span>Necesario: $${Number(f.necesario_usd).toFixed(2)}</span>
          <span>Gusto: $${Number(f.gusto_usd).toFixed(2)}</span>
        </div>
        ${f.notes ? `<div class="muted small">${escapeHtml(f.notes)}</div>` : ""}
      </div>
    `).join("");
  }
}

function renderPlanAndGoals() {
  const plan = state.weeklyPlans[0] || null;
  const planBox = $("weekly-plan-box");
  $("plan-week-badge").textContent = plan ? plan.week_label : "Sin plan";

  if (!plan) {
    planBox.innerHTML = `<p class="muted small" style="margin:0;">Cuando generes tu plan semanal en Antigravity, aparecerá aquí con acciones marcables.</p>`;
  } else {
    const winsHtml = (plan.wins || []).map((w) => `<li>${escapeHtml(w)}</li>`).join("");
    const insightsHtml = (plan.trigger_insights || []).map((t) => `<li>${escapeHtml(t)}</li>`).join("");

    planBox.innerHTML = `
      <div class="small muted">${escapeHtml(plan.week_start)} → ${escapeHtml(plan.week_end)}</div>
      <div>${escapeHtml(plan.summary)}</div>
      ${winsHtml ? `<div class="stack-sm"><div class="small strong">Logros</div><ul class="small muted" style="margin:0;padding-left:18px;">${winsHtml}</ul></div>` : ""}
      ${insightsHtml ? `<div class="stack-sm"><div class="small strong">Patrones y foco</div><ul class="small muted" style="margin:0;padding-left:18px;">${insightsHtml}</ul></div>` : ""}
      <div class="stack-sm">
        <div class="small strong">Acciones de la semana</div>
        <div id="plan-actions-list" class="stack-sm"></div>
      </div>
      ${plan.calendar_focus ? `<div class="small muted"><strong>Agenda:</strong> ${escapeHtml(plan.calendar_focus)}</div>` : ""}
    `;

    const actionsEl = $("plan-actions-list");
    for (const item of plan.action_items || []) {
      const row = document.createElement("label");
      row.className = `action-item${item.done ? " done" : ""}`;
      row.innerHTML = `
        <input type="checkbox" ${item.done ? "checked" : ""} />
        <div class="stack-sm" style="gap:2px;">
          <span class="small">${escapeHtml(item.text)}</span>
          ${item.area ? `<span class="pill" style="width:fit-content;">${escapeHtml(item.area)}</span>` : ""}
        </div>
      `;
      row.querySelector("input").addEventListener("change", () => togglePlanActionItem(plan, item.id));
      actionsEl.appendChild(row);
    }
  }

  // Goals list
  const goalsEl = $("goals-list");
  const filtered = state.goals.filter((g) => state.goalFilter === "all" || g.horizon === state.goalFilter);
  goalsEl.innerHTML = "";
  if (!filtered.length) {
    goalsEl.innerHTML = `<div class="card muted small">Sin metas en este filtro. Toca "+ Nuevo" para añadir un enfoque.</div>`;
    return;
  }

  for (const g of filtered) {
    const card = document.createElement("div");
    card.className = `goal-card${g.status === "completed" ? " completed" : ""}`;
    card.innerHTML = `
      <div class="row-between">
        <strong class="small">${escapeHtml(g.title)}</strong>
        <button type="button" class="chip-btn ${g.status === "completed" ? "active" : ""}">${g.status === "completed" ? "Hecho ✓" : "Marcar"}</button>
      </div>
      <div class="habit-meta">
        <span class="pill accent">${escapeHtml(HORIZON_LABELS[g.horizon] || g.horizon)}</span>
        <span class="pill">${escapeHtml(g.area)}</span>
      </div>
      ${g.details ? `<div class="muted small">${escapeHtml(g.details)}</div>` : ""}
    `;
    card.querySelector("button").addEventListener("click", () => toggleGoalDone(g));
    goalsEl.appendChild(card);
  }
}

function renderManageHabits() {
  const listEl = $("manage-habits-list");
  listEl.innerHTML = "";

  for (const h of state.habits) {
    const card = document.createElement("div");
    card.className = "card row-between";
    card.innerHTML = `
      <div class="habit-main">
        <div class="habit-name">${escapeHtml(displayHabitName(h))}</div>
        <div class="habit-meta">
          <span class="pill ${h.kind === "good" ? "good" : "bad"}">${h.kind === "good" ? "Bueno" : "A reducir"}</span>
          <span>${h.is_active ? "Activo" : "Pausado"}</span>
          ${h.is_sensitive ? `<span>Discreto: ${escapeHtml(h.discreet_label || "Privado")}</span>` : ""}
        </div>
      </div>
      <div class="row-between">
        <button type="button" class="btn btn-secondary btn-xs btn-edit">Editar</button>
        <button type="button" class="btn btn-secondary btn-xs btn-toggle">${h.is_active ? "Pausar" : "Activar"}</button>
      </div>
    `;
    card.querySelector(".btn-edit").addEventListener("click", () => openHabitModal(h));
    card.querySelector(".btn-toggle").addEventListener("click", () => toggleHabitActive(h));
    listEl.appendChild(card);
  }

  $("account-email").textContent = state.user?.email || "";
}

function openHabitModal(habit = null) {
  $("habit-modal-title").textContent = habit ? "Editar hábito" : "Nuevo hábito";
  $("habit-id").value = habit?.id || "";
  $("habit-name").value = habit?.name || "";
  $("habit-kind").value = habit?.kind || "good";
  $("habit-mode").value = habit?.tracking_mode || "boolean";
  $("habit-category").value = habit?.category || "salud";
  $("habit-target").value = habit?.target_per_week ?? 7;
  $("habit-sensitive").checked = Boolean(habit?.is_sensitive);
  $("habit-discreet-label").value = habit?.discreet_label || "";
  $("modal-habit").classList.remove("hidden");
}

// =========================================
// Auth Flow
// =========================================
function setAuthMessage(msg, isError = false) {
  const el = $("auth-message");
  if (!msg) {
    el.classList.add("hidden");
    return;
  }
  el.textContent = msg;
  el.classList.toggle("error", isError);
  el.classList.remove("hidden");
}

async function handleAuthSubmit(e) {
  e.preventDefault();
  const email = $("auth-email").value.trim().toLowerCase();
  const password = $("auth-password").value;
  setAuthMessage("");
  $("auth-submit").disabled = true;

  try {
    if (state.authMode === "signup") {
      const redirectTo = window.location.origin + window.location.pathname;
      const { data, error } = await sb.auth.signUp({
        email,
        password,
        options: { emailRedirectTo: redirectTo }
      });
      if (error) throw error;
      if (data.session) {
        await enterApp(data.session.user);
      } else {
        setAuthMessage("Cuenta creada. Revisa tu correo para confirmar el enlace y luego inicia sesión aquí.");
      }
    } else {
      const { data, error } = await sb.auth.signInWithPassword({ email, password });
      if (error) throw error;
      await enterApp(data.user);
    }
  } catch (err) {
    setAuthMessage(err.message || "Error de autenticación", true);
  } finally {
    $("auth-submit").disabled = false;
  }
}

async function enterApp(user) {
  state.user = user;
  $("auth-view").classList.add("hidden");
  $("main-view").classList.remove("hidden");
  await loadFromIndexedDB();
  renderAll();
  await syncAll({ silent: true });
}

function showAuth() {
  state.user = null;
  $("main-view").classList.add("hidden");
  $("auth-view").classList.remove("hidden");
}

// =========================================
// Event Wiring + Bootstrap
// =========================================
function wireEvents() {
  // Auth tabs
  $("tab-signin").addEventListener("click", () => {
    state.authMode = "signin";
    $("tab-signin").classList.add("active");
    $("tab-signup").classList.remove("active");
    $("auth-submit").textContent = "Entrar";
    setAuthMessage("");
  });
  $("tab-signup").addEventListener("click", () => {
    state.authMode = "signup";
    $("tab-signup").classList.add("active");
    $("tab-signin").classList.remove("active");
    $("auth-submit").textContent = "Crear mi acceso privado";
    setAuthMessage("");
  });
  $("auth-form").addEventListener("submit", handleAuthSubmit);

  // Bottom navigation
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab;
      state.activeTab = tab;
      document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === `panel-${tab}`));
    });
  });

  // Topbar actions
  $("btn-discreet").addEventListener("click", () => {
    state.discreetMode = !state.discreetMode;
    $("btn-discreet").setAttribute("aria-pressed", String(state.discreetMode));
    $("discreet-icon").textContent = state.discreetMode ? "🙈" : "👁️";
    renderAll();
  });
  $("btn-sync").addEventListener("click", () => syncAll({ silent: false }));
  $("btn-sync-now").addEventListener("click", () => syncAll({ silent: false }));

  // Date switcher
  $("btn-prev-day").addEventListener("click", () => {
    state.selectedDate = shiftDateISO(state.selectedDate, -1);
    renderToday();
  });
  $("btn-next-day").addEventListener("click", () => {
    if (state.selectedDate < getLocalDateISO()) {
      state.selectedDate = shiftDateISO(state.selectedDate, 1);
      renderToday();
    }
  });

  // Daily check-in
  document.querySelectorAll("#energy-picker .chip-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const val = Number(btn.dataset.energy);
      document.querySelectorAll("#energy-picker .chip-btn").forEach((b) => b.classList.toggle("active", b === btn));
      saveDailyCheckin({ energy: val });
    });
  });
  $("btn-save-checkin").addEventListener("click", () => {
    saveDailyCheckin();
    showToast("Check-in guardado");
  });

  // Bad habit modal controls
  $("btn-count-minus").addEventListener("click", () => {
    state.badModal.count = Math.max(1, state.badModal.count - 1);
    $("bad-modal-count").textContent = String(state.badModal.count);
  });
  $("btn-count-plus").addEventListener("click", () => {
    state.badModal.count = Math.min(20, state.badModal.count + 1);
    $("bad-modal-count").textContent = String(state.badModal.count);
  });
  document.querySelectorAll("#social-rule-section .chip-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.badModal.contextTag = btn.dataset.context;
      document.querySelectorAll("#social-rule-section .chip-btn").forEach((b) => b.classList.toggle("active", b === btn));
    });
  });
  document.querySelectorAll("#trigger-chips .chip-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const t = btn.dataset.trigger;
      state.badModal.triggerTag = state.badModal.triggerTag === t ? null : t;
      document.querySelectorAll("#trigger-chips .chip-btn").forEach((b) =>
        b.classList.toggle("active", b.dataset.trigger === state.badModal.triggerTag)
      );
    });
  });
  $("btn-bad-save").addEventListener("click", () => saveBadHabitLog({ clear: false }));
  $("btn-bad-clear").addEventListener("click", () => saveBadHabitLog({ clear: true }));

  // Modals close
  document.querySelectorAll("[data-close]").forEach((el) => {
    el.addEventListener("click", () => $(el.dataset.close).classList.add("hidden"));
  });

  // Habit modal
  $("btn-open-habit-modal").addEventListener("click", () => openHabitModal(null));
  $("habit-form").addEventListener("submit", saveHabitFromModal);

  // Goal modal & filters
  $("btn-open-goal-modal").addEventListener("click", () => $("modal-goal").classList.remove("hidden"));
  $("goal-form").addEventListener("submit", saveGoalFromModal);
  document.querySelectorAll("#goal-filters .chip-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.goalFilter = btn.dataset.horizon;
      document.querySelectorAll("#goal-filters .chip-btn").forEach((b) => b.classList.toggle("active", b === btn));
      renderPlanAndGoals();
    });
  });

  // Settings
  $("pref-discreet-default").addEventListener("change", async (e) => {
    const checked = e.target.checked;
    await setMeta("discreetDefault", checked);
    state.discreetMode = checked;
    $("btn-discreet").setAttribute("aria-pressed", String(checked));
    $("discreet-icon").textContent = checked ? "🙈" : "👁️";
    renderAll();
  });

  $("btn-signout").addEventListener("click", async () => {
    await sb.auth.signOut();
    await clearAllLocalData();
    showAuth();
  });

  // Online / visibility auto-sync
  window.addEventListener("online", () => {
    updateSyncIndicator();
    syncAll({ silent: true });
  });
  window.addEventListener("offline", () => updateSyncIndicator());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && navigator.onLine && state.user) {
      syncAll({ silent: true });
    }
  });
}

async function init() {
  wireEvents();

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch((e) => console.warn("SW register:", e));
  }

  const { data } = await sb.auth.getSession();
  if (data?.session?.user) {
    await enterApp(data.session.user);
  } else {
    showAuth();
  }
}

init();
