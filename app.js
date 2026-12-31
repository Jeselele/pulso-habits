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
import { buildXlsxBlob } from "./xlsx-export.js";

const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true
  }
});

const state = {
  user: null,
  authMode: "signin",
  activeTab: "today",
  planSubTab: "plan",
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
  therapySessions: [],
  outboxCount: 0,
  lastSyncAt: null,
  badModal: {
    habitId: null,
    count: 1,
    contextTag: null,
    triggerTag: null
  },
  wizard: {
    step: 0,
    newFocusText: ""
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

const MOOD_LABELS = {
  1: "😣 Muy bajo",
  2: "😕 Bajo",
  3: "😐 Neutro",
  4: "🙂 Bien",
  5: "😄 Excelente"
};

const MOOD_TAG_LABELS = {
  tranquilo: "Tranquilo",
  motivado: "Motivado",
  agradecido: "Agradecido",
  cansado: "Cansado",
  estresado: "Estresado",
  ansioso: "Ansioso",
  bajoneado: "Bajoneado",
  irritado: "Irritado"
};

const NEGATIVE_MOOD_TAGS = new Set(["estresado", "ansioso", "bajoneado", "irritado"]);

const ACTION_RECIPES = {
  ansioso: [
    "Respiración 4-4-6 durante 2 minutos (inhala 4 s, sostén 4 s, exhala lento 6 s).",
    "Anota en 3 líneas qué te preocupa hoy y separa lo que SÍ depende de ti hoy de lo que no."
  ],
  estresado: [
    "Pausa de 10 minutos sin pantallas: toma agua, estira espalda/hombros y elige UNA sola prioridad.",
    "Reduce el día al mínimo viable: cumple 1 hábito fácil (leer 5 páginas o skincare) para recuperar control."
  ],
  bajoneado: [
    "Activa el cuerpo suave: caminata de 10 minutos afuera o ducha rápida para cambiar de estado.",
    "Escribe a una persona de confianza o registra un tema breve para tu próxima sesión."
  ],
  irritado: [
    "Haz una pausa de 5 minutos antes de responder mensajes o tomar decisiones.",
    "Descarga la tensión en journaling o con una serie corta de movimiento físico."
  ],
  cansado: [
    "Protege tu descanso hoy: deja el celular lejos de la cama y prioriza dormir más temprano.",
    "Elige solo lo esencial hoy sin castigarte; mañana retomas con más energía."
  ],
  general_low: [
    "Aléjate del celular 15 minutos para cortar detonantes automáticos de la noche.",
    "Haz una sola micro-acción ganable hoy (agua, skincare o 5 minutos de lectura)."
  ]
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
  showToast._t = setTimeout(() => el.classList.add("hidden"), 2500);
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

function isNegativeMood(checkin) {
  if (!checkin) return false;
  if (checkin.mood_score != null && checkin.mood_score <= 2) return true;
  const tags = Array.isArray(checkin.mood_tags) ? checkin.mood_tags : [];
  return tags.some((t) => NEGATIVE_MOOD_TAGS.has(t));
}

function getPersonalTherapyTools() {
  const tools = [];
  for (const s of state.therapySessions) {
    const arr = Array.isArray(s.tools) ? s.tools : [];
    for (const item of arr) {
      const clean = String(item || "").trim();
      if (clean && !tools.includes(clean)) tools.push(clean);
    }
  }
  return tools.slice(0, 4);
}

function buildActionKitHtml(checkin) {
  if (!isNegativeMood(checkin)) return "";
  const tags = Array.isArray(checkin.mood_tags) ? checkin.mood_tags : [];
  const personalTools = getPersonalTherapyTools();
  const suggestions = [];

  for (const t of tags) {
    const list = ACTION_RECIPES[t];
    if (list) {
      for (const item of list) {
        if (!suggestions.includes(item)) suggestions.push(item);
      }
    }
  }
  if (!suggestions.length) {
    suggestions.push(...ACTION_RECIPES.general_low);
  }

  const toolsTitle = state.discreetMode ? "Tus herramientas guardadas" : "Tus herramientas de sesión";
  const personalHtml = personalTools.length
    ? `
      <div class="stack-sm">
        <div class="small strong" style="color:var(--good);">★ ${toolsTitle}</div>
        ${personalTools.map((t) => `<div class="action-kit-item"><span>•</span><span>${escapeHtml(t)}</span></div>`).join("")}
      </div>
    `
    : "";

  return `
    <div class="row-between">
      <strong class="small" style="color:var(--warn);">Kit de acción rápida (ánimo bajo)</strong>
      <span class="pill warn">1 paso a la vez</span>
    </div>
    ${personalHtml}
    <div class="stack-sm">
      <div class="small strong">Acciones prácticas sugeridas ahora</div>
      ${suggestions.slice(0, 3).map((s) => `<div class="action-kit-item"><span>→</span><span>${escapeHtml(s)}</span></div>`).join("")}
    </div>
    <div class="muted small">Apoyo práctico de hábitos (no reemplaza orientación profesional).</div>
  `;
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
  const [
    habits,
    logs,
    checkins,
    goals,
    gymSessions,
    financeSnapshots,
    weeklyPlans,
    therapySessions,
    outbox,
    lastSyncAt,
    discreetDefault
  ] = await Promise.all([
    getAll("habits"),
    getAll("habit_logs"),
    getAll("daily_checkins"),
    getAll("goals"),
    getAll("gym_sessions"),
    getAll("finance_snapshots"),
    getAll("weekly_plans"),
    getAll("therapy_sessions"),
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
  state.therapySessions = therapySessions.sort((a, b) => b.session_date.localeCompare(a.session_date));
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

    const since120 = shiftDateISO(getLocalDateISO(), -120);
    const [habitsRes, logsRes, checkinsRes, goalsRes, gymRes, finRes, plansRes, therapyRes] = await Promise.all([
      sb.from("habits").select("*").order("sort_order", { ascending: true }),
      sb.from("habit_logs").select("*").gte("log_date", since120).order("log_date", { ascending: false }),
      sb.from("daily_checkins").select("*").gte("log_date", since120).order("log_date", { ascending: false }),
      sb.from("goals").select("*").order("created_at", { ascending: false }),
      sb.from("gym_sessions").select("*").order("session_date", { ascending: false }).limit(80),
      sb.from("finance_snapshots").select("*").order("period_end", { ascending: false }).limit(12),
      sb.from("weekly_plans").select("*").order("week_start", { ascending: false }).limit(12),
      sb.from("therapy_sessions").select("*").order("session_date", { ascending: false }).limit(60)
    ]);

    const firstErr = [habitsRes, logsRes, checkinsRes, goalsRes, gymRes, finRes, plansRes, therapyRes].find((r) => r.error)?.error;
    if (firstErr) throw firstErr;

    await Promise.all([
      replaceStore("habits", habitsRes.data || []),
      replaceStore("habit_logs", logsRes.data || []),
      replaceStore("daily_checkins", checkinsRes.data || []),
      replaceStore("goals", goalsRes.data || []),
      replaceStore("gym_sessions", gymRes.data || []),
      replaceStore("finance_snapshots", finRes.data || []),
      replaceStore("weekly_plans", plansRes.data || []),
      replaceStore("therapy_sessions", therapyRes.data || [])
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
  if (!$("modal-wizard").classList.contains("hidden")) renderWizardStep();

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
  const weightVal = overrides.weight_kg !== undefined ? overrides.weight_kg : $("checkin-weight").value.trim();
  const parsedWeight = weightVal !== "" && weightVal !== null ? Number(weightVal) : null;
  const energy = overrides.energy !== undefined ? overrides.energy : (existing?.energy ?? null);
  const moodScore = overrides.mood_score !== undefined ? overrides.mood_score : (existing?.mood_score ?? null);
  const moodTags = overrides.mood_tags !== undefined ? overrides.mood_tags : (Array.isArray(existing?.mood_tags) ? existing.mood_tags : []);
  const quickNote = overrides.quick_note !== undefined ? overrides.quick_note : ($("checkin-note").value.trim() || null);

  const record = {
    id: existing?.id || crypto.randomUUID(),
    user_id: state.user.id,
    log_date: state.selectedDate,
    energy,
    mood_score: moodScore,
    mood_tags: moodTags,
    mood_context: existing?.mood_context || null,
    weight_kg: Number.isFinite(parsedWeight) && parsedWeight > 30 && parsedWeight < 250 ? parsedWeight : null,
    quick_note: quickNote,
    client_updated_at: new Date().toISOString()
  };

  state.checkins = state.checkins.filter((c) => c.log_date !== state.selectedDate);
  state.checkins.push(record);
  $("checkin-saved-hint").textContent = "Guardado";
  renderToday();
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
  return record;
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

async function createGoal({ title, details = null, horizon = "weekly", area = "bienestar" }) {
  const nowIso = new Date().toISOString();
  const record = {
    id: crypto.randomUUID(),
    user_id: state.user.id,
    title: title.trim(),
    details: details ? details.trim() : null,
    horizon,
    area,
    status: "active",
    created_at: nowIso
  };

  state.goals.unshift(record);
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
  return record;
}

async function saveGoalFromModal(e) {
  e.preventDefault();
  await createGoal({
    title: $("goal-title").value,
    details: $("goal-details").value,
    horizon: $("goal-horizon").value,
    area: $("goal-area").value
  });
  $("modal-goal").classList.add("hidden");
  $("goal-form").reset();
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

async function saveSessionFromModal(e) {
  e.preventDefault();
  const idInput = $("session-id").value;
  const existing = idInput ? state.therapySessions.find((s) => s.id === idInput) : null;
  const toolsArr = $("session-tools").value
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^[-•*]\s*/, ""))
    .filter(Boolean);
  const moodAfterVal = $("session-mood-after").value;

  const record = {
    id: existing?.id || crypto.randomUUID(),
    user_id: state.user.id,
    session_date: $("session-date").value,
    topics: $("session-topics").value.trim(),
    tools: toolsArr,
    next_session_notes: $("session-next").value.trim() || null,
    mood_after: moodAfterVal ? Number(moodAfterVal) : null,
    client_updated_at: new Date().toISOString()
  };

  state.therapySessions = state.therapySessions.filter((s) => s.id !== record.id);
  state.therapySessions.push(record);
  state.therapySessions.sort((a, b) => b.session_date.localeCompare(a.session_date));

  $("modal-session").classList.add("hidden");
  renderToday();
  renderSessions();

  await applyLocalAndQueue({
    store: "therapy_sessions",
    item: record,
    op: {
      table: "therapy_sessions",
      action: "upsert",
      dedupeKey: `session:${record.id}`,
      payload: record
    }
  });
  showToast(existing ? "Sesión actualizada" : "Sesión guardada");
}

// =========================================
// Guided Daily Check-in Wizard
// =========================================
function openWizard() {
  state.wizard = { step: 0, newFocusText: "" };
  $("modal-wizard").classList.remove("hidden");
  renderWizardStep();
}

function renderWizardStep() {
  const step = state.wizard.step;
  const body = $("wizard-body");
  const prevBtn = $("btn-wizard-prev");
  const nextBtn = $("btn-wizard-next");
  const checkin = getCheckinFor(state.selectedDate);
  const activeGood = state.habits.filter((h) => h.is_active && h.kind === "good");
  const activeBad = state.habits.filter((h) => h.is_active && h.kind === "bad");

  const titles = [
    "¿Cómo está tu ánimo hoy?",
    "¿Qué buenos hábitos cumpliste?",
    "¿Hubo algún hábito a reducir?",
    "Cierre rápido del día",
    "Check-in completado"
  ];

  $("wizard-step-label").textContent = step < 4 ? `Paso ${step + 1} de 4` : "Resumen";
  $("wizard-title").textContent = titles[step];
  $("wizard-bar").style.width = `${Math.min(100, (step + 1) * 25)}%`;
  prevBtn.classList.toggle("hidden", step === 0);
  nextBtn.textContent = step === 3 ? "Finalizar ✓" : step === 4 ? "Cerrar" : "Siguiente →";

  if (step === 0) {
    const mood = checkin?.mood_score ?? null;
    const tags = Array.isArray(checkin?.mood_tags) ? checkin.mood_tags : [];
    const energy = checkin?.energy ?? null;
    body.innerHTML = `
      <div class="stack-sm">
        <div class="small muted">Nivel general (1 = muy bajo, 5 = excelente)</div>
        <div class="mood-picker" id="wiz-mood-picker">
          ${[1, 2, 3, 4, 5].map((n) => {
            const em = ["😣", "😕", "😐", "🙂", "😄"][n - 1];
            return `<button type="button" class="mood-btn${mood === n ? " active" : ""}" data-mood="${n}"><span>${em}</span><small>${n}</small></button>`;
          }).join("")}
        </div>
      </div>
      <div class="stack-sm">
        <div class="small muted">¿Qué emociones describes mejor hoy?</div>
        <div class="pill-grid" id="wiz-mtags">
          ${Object.entries(MOOD_TAG_LABELS).map(([k, lbl]) =>
            `<button type="button" class="chip-btn${tags.includes(k) ? " active" : ""}" data-mtag="${k}">${lbl}</button>`
          ).join("")}
        </div>
      </div>
      <div class="stack-sm">
        <div class="small muted">Energía física (1–5)</div>
        <div class="energy-picker" id="wiz-energy">
          ${[1, 2, 3, 4, 5].map((n) => `<button type="button" class="chip-btn${energy === n ? " active" : ""}" data-energy="${n}">${n}</button>`).join("")}
        </div>
      </div>
    `;

    body.querySelectorAll("#wiz-mood-picker .mood-btn").forEach((b) => {
      b.addEventListener("click", async () => {
        await saveDailyCheckin({ mood_score: Number(b.dataset.mood) });
        renderWizardStep();
      });
    });
    body.querySelectorAll("#wiz-mtags .chip-btn").forEach((b) => {
      b.addEventListener("click", async () => {
        const tag = b.dataset.mtag;
        const curr = Array.isArray(getCheckinFor(state.selectedDate)?.mood_tags)
          ? [...getCheckinFor(state.selectedDate).mood_tags]
          : [];
        const next = curr.includes(tag) ? curr.filter((x) => x !== tag) : [...curr, tag];
        await saveDailyCheckin({ mood_tags: next });
        renderWizardStep();
      });
    });
    body.querySelectorAll("#wiz-energy .chip-btn").forEach((b) => {
      b.addEventListener("click", async () => {
        await saveDailyCheckin({ energy: Number(b.dataset.energy) });
        renderWizardStep();
      });
    });
  } else if (step === 1) {
    body.innerHTML = `<div class="habit-list" id="wiz-good-list"></div>`;
    const list = body.querySelector("#wiz-good-list");
    for (const h of activeGood) {
      const log = getLogFor(h.id, state.selectedDate);
      const done = Boolean(log && log.completed);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `habit-card${done ? " done-good" : ""}`;
      btn.innerHTML = `
        <div class="habit-main"><div class="habit-name">${escapeHtml(displayHabitName(h))}</div></div>
        <div class="check-circle">${done ? "✓" : ""}</div>
      `;
      btn.addEventListener("click", async () => {
        await toggleGoodHabit(h);
        renderWizardStep();
      });
      list.appendChild(btn);
    }
  } else if (step === 2) {
    body.innerHTML = `
      <p class="small muted" style="margin:0;">Si el día estuvo limpio, solo avanza a Siguiente. Si ocurrió alguno, tócalo para registrar el detonante.</p>
      <div class="habit-list" id="wiz-bad-list"></div>
    `;
    const list = body.querySelector("#wiz-bad-list");
    for (const h of activeBad) {
      const log = getLogFor(h.id, state.selectedDate);
      const logged = Boolean(log && log.completed && (log.count || 0) > 0);
      const isSocialOk = logged && h.tracking_mode === "social_rule" && log.context_tag === "social";
      const badgeText = isSocialOk ? "Social ✓" : logged ? (h.tracking_mode === "social_rule" ? "Fuera de regla" : `${log.count}×`) : "Limpio";
      const cls = isSocialOk ? " logged-social" : logged ? " logged-bad" : "";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `habit-card${cls}`;
      btn.innerHTML = `
        <div class="habit-main">
          <div class="habit-name">${escapeHtml(displayHabitName(h))}</div>
          ${log?.trigger_tag ? `<div class="habit-meta"><span class="pill warn">${escapeHtml(TRIGGER_LABELS[log.trigger_tag] || log.trigger_tag)}</span></div>` : ""}
        </div>
        <div class="bad-badge">${badgeText}</div>
      `;
      btn.addEventListener("click", () => openBadHabitModal(h));
      list.appendChild(btn);
    }
  } else if (step === 3) {
    body.innerHTML = `
      <label class="field">
        <span>Peso corporal hoy (kg, opcional)</span>
        <input id="wiz-weight" type="number" step="0.1" min="35" max="200" value="${escapeHtml(checkin?.weight_kg ?? "")}" placeholder="70.5" />
      </label>
      <label class="field">
        <span>¿Qué te deja hoy o qué agradeces? (opcional)</span>
        <textarea id="wiz-note" rows="3" placeholder="1 o 2 líneas bastan...">${escapeHtml(checkin?.quick_note ?? "")}</textarea>
      </label>
      <label class="field">
        <span>¿Algún enfoque nuevo para esta semana? (opcional)</span>
        <input id="wiz-focus" type="text" maxlength="140" value="${escapeHtml(state.wizard.newFocusText)}" placeholder="Se guarda directo en tus metas semanales" />
      </label>
    `;
  } else {
    const goodDone = activeGood.filter((h) => getLogFor(h.id, state.selectedDate)?.completed).length;
    const kitHtml = buildActionKitHtml(checkin);
    body.innerHTML = `
      <div class="card stack-sm">
        <div class="row-between">
          <span class="muted small">Buenos hábitos</span>
          <strong>${goodDone} / ${activeGood.length}</strong>
        </div>
        <div class="row-between">
          <span class="muted small">Ánimo registrado</span>
          <strong>${checkin?.mood_score ? MOOD_LABELS[checkin.mood_score] : "Sin registrar"}</strong>
        </div>
      </div>
      ${kitHtml ? `<div class="action-kit">${kitHtml}</div>` : `<div class="card small" style="border-color:rgba(52,211,153,0.4);">¡Buen cierre! Todo quedó guardado en tu dispositivo y se sincroniza automáticamente.</div>`}
    `;
  }
}

async function handleWizardNext() {
  if (state.wizard.step === 3) {
    const w = $("wiz-weight")?.value.trim() ?? "";
    const n = $("wiz-note")?.value.trim() || null;
    const focus = $("wiz-focus")?.value.trim() || "";
    state.wizard.newFocusText = focus;
    await saveDailyCheckin({ weight_kg: w, quick_note: n });
    if (focus) {
      await createGoal({ title: focus, horizon: "weekly", area: "bienestar" });
    }
    state.wizard.step = 4;
    renderWizardStep();
    showToast("Check-in guardado");
    return;
  }
  if (state.wizard.step === 4) {
    $("modal-wizard").classList.add("hidden");
    return;
  }
  state.wizard.step += 1;
  renderWizardStep();
}

// =========================================
// Excel (.xlsx) Backup Export (Offline)
// =========================================
function exportExcelBackup() {
  const habitById = Object.fromEntries(state.habits.map((h) => [h.id, h]));
  const today = getLocalDateISO();

  const sheets = [
    {
      name: "Resumen",
      rows: [
        ["Campo", "Valor"],
        ["App", "Pulso — Habit Tracker"],
        ["Fecha respaldo", new Date().toLocaleString("es-EC")],
        ["Habitos", state.habits.length],
        ["Registros diarios", state.logs.length],
        ["Checkins y animo", state.checkins.length],
        ["Sesiones gimnasio", state.gymSessions.length],
        ["Snapshots finanzas", state.financeSnapshots.length],
        ["Metas y enfoques", state.goals.length],
        ["Planes semanales", state.weeklyPlans.length],
        ["Sesiones psicologa", state.therapySessions.length]
      ]
    },
    {
      name: "Habitos",
      rows: [
        ["Nombre", "Tipo", "Modo", "Categoria", "Meta_Semanal", "Sensible", "Codigo_Discreto", "Activo"],
        ...state.habits.map((h) => [
          h.name, h.kind, h.tracking_mode, h.category, h.target_per_week,
          h.is_sensitive ? "Si" : "No", h.discreet_label || "", h.is_active ? "Si" : "No"
        ])
      ]
    },
    {
      name: "Registro_Diario",
      rows: [
        ["Fecha", "Habito", "Tipo", "Completado", "Conteo", "Contexto", "Detonante", "Nota", "Fuente"],
        ...[...state.logs]
          .sort((a, b) => b.log_date.localeCompare(a.log_date))
          .map((l) => {
            const h = habitById[l.habit_id];
            return [
              l.log_date,
              h?.name || l.habit_id,
              h?.kind || "",
              l.completed ? "Si" : "No",
              l.count ?? 0,
              l.context_tag || "",
              l.trigger_tag || "",
              l.note || "",
              l.source || "pwa"
            ];
          })
      ]
    },
    {
      name: "Animo_y_Checkins",
      rows: [
        ["Fecha", "Animo_1a5", "Emociones", "Energia_1a5", "Peso_kg", "Nota"],
        ...[...state.checkins]
          .sort((a, b) => b.log_date.localeCompare(a.log_date))
          .map((c) => [
            c.log_date,
            c.mood_score ?? "",
            Array.isArray(c.mood_tags) ? c.mood_tags.join(", ") : "",
            c.energy ?? "",
            c.weight_kg ?? "",
            c.quick_note || ""
          ])
      ]
    },
    {
      name: "Gimnasio_Calendar",
      rows: [
        ["Fecha", "Titulo", "Enfoque", "Duracion_min", "Ubicacion", "Gym_Habitual", "Con_Amigos", "Resumen_Rutina"],
        ...state.gymSessions.map((g) => [
          g.session_date, g.title, g.focus_area || "", g.duration_minutes,
          g.location_name, g.is_usual_gym ? "Si" : "No", g.with_friends ? "Si" : "No", g.routine_summary || ""
        ])
      ]
    },
    {
      name: "Finanzas_Wallet",
      rows: [
        ["Periodo", "Inicio", "Fin", "Dias_Activos", "Total_USD", "Necesario_USD", "Gusto_USD", "Fijo_USD", "Notas"],
        ...state.financeSnapshots.map((f) => [
          f.period_label, f.period_start, f.period_end, f.days_logged,
          Number(f.total_expenses_usd), Number(f.necesario_usd), Number(f.gusto_usd), Number(f.fijo_usd), f.notes || ""
        ])
      ]
    },
    {
      name: "Metas_y_Enfoques",
      rows: [
        ["Titulo", "Horizonte", "Area", "Estado", "Semana", "Detalle"],
        ...state.goals.map((g) => [g.title, g.horizon, g.area, g.status, g.week_label || "", g.details || ""])
      ]
    },
    {
      name: "Planes_Semanales",
      rows: [
        ["Semana", "Inicio", "Fin", "Resumen", "Acciones", "Enfoque_Agenda"],
        ...state.weeklyPlans.map((p) => [
          p.week_label, p.week_start, p.week_end, p.summary,
          (p.action_items || []).map((a) => `${a.done ? "[x]" : "[ ]"} ${a.text}`).join(" | "),
          p.calendar_focus || ""
        ])
      ]
    },
    {
      name: "Sesiones_Psicologa",
      rows: [
        ["Fecha", "Temas_Trabajados", "Herramientas_Acordadas", "Proxima_Sesion", "Animo_Al_Salir"],
        ...state.therapySessions.map((s) => [
          s.session_date,
          s.topics,
          Array.isArray(s.tools) ? s.tools.join(" | ") : "",
          s.next_session_notes || "",
          s.mood_after ?? ""
        ])
      ]
    }
  ];

  const blob = buildXlsxBlob(sheets);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `Pulso_Respaldo_${today}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast("Respaldo Excel descargado");
}

// =========================================
// Rendering
// =========================================
function renderAll() {
  renderToday();
  renderProgress();
  renderPlanAndGoals();
  renderSessions();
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

  const checkin = getCheckinFor(state.selectedDate);
  $("today-good-ratio").textContent = `${goodDone} / ${goodHabits.length}`;
  $("today-bad-status").textContent = badRuleBreaks === 0 ? "Limpio ✓" : `${badRuleBreaks} alerta${badRuleBreaks > 1 ? "s" : ""}`;
  $("today-mood-summary").textContent = checkin?.mood_score ? MOOD_LABELS[checkin.mood_score].split(" ")[0] + ` ${checkin.mood_score}/5` : "—";

  // Mood buttons & tags
  const mTags = Array.isArray(checkin?.mood_tags) ? checkin.mood_tags : [];
  document.querySelectorAll("#mood-score-picker .mood-btn").forEach((b) => {
    b.classList.toggle("active", Number(b.dataset.mood) === checkin?.mood_score);
  });
  document.querySelectorAll("#mood-tags-picker .chip-btn").forEach((b) => {
    b.classList.toggle("active", mTags.includes(b.dataset.mtag));
  });

  // Action kit visibility
  const kitEl = $("mood-action-kit");
  const kitHtml = buildActionKitHtml(checkin);
  if (kitHtml) {
    kitEl.innerHTML = kitHtml;
    kitEl.classList.remove("hidden");
  } else {
    kitEl.classList.add("hidden");
    kitEl.innerHTML = "";
  }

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

  let possible7 = activeGood.length * 7;
  let done7 = 0;
  for (const d of last7) {
    for (const h of activeGood) {
      const l = getLogFor(h.id, d);
      if (l && l.completed) done7++;
    }
  }
  $("kpi-good-7d").textContent = possible7 ? `${Math.round((done7 / possible7) * 100)}%` : "—";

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

  const mood7Vals = last7
    .map((d) => getCheckinFor(d)?.mood_score)
    .filter((v) => v != null);
  $("kpi-mood-7d").textContent = mood7Vals.length
    ? `${(mood7Vals.reduce((a, b) => a + b, 0) / mood7Vals.length).toFixed(1)} / 5`
    : "Sin reg.";

  const latestWeightCheckin = [...state.checkins]
    .filter((c) => c.weight_kg != null)
    .sort((a, b) => b.log_date.localeCompare(a.log_date))[0];
  $("kpi-weight").textContent = latestWeightCheckin ? `${latestWeightCheckin.weight_kg} kg` : "Sin reg.";

  // Mood 14-day trend
  const moodTrendEl = $("mood-trend-box");
  const moodDots = last14.map((d) => {
    const c = getCheckinFor(d);
    let cls = "h-dot";
    if (c?.mood_score != null) {
      if (c.mood_score >= 4) cls += " good";
      else if (c.mood_score === 3) cls += " neutral";
      else cls += " bad";
    }
    return `<span class="${cls}" title="${d}${c?.mood_score ? ` · Ánimo ${c.mood_score}/5` : ""}"></span>`;
  }).join("");
  moodTrendEl.innerHTML = `<div class="heatmap-dots">${moodDots}</div>`;

  // 14-day habit heatmap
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

  // Triggers breakdown
  const triggerCounts = {};
  for (const l of state.logs) {
    if (l.log_date >= last30Start && l.completed && l.trigger_tag) {
      triggerCounts[l.trigger_tag] = (triggerCounts[l.trigger_tag] || 0) + (l.count || 1);
    }
  }
  const triggerEntries = Object.entries(triggerCounts).sort((a, b) => b[1] - a[1]);
  const trigEl = $("triggers-box");
  if (!triggerEntries.length) {
    trigEl.innerHTML = `<p class="muted small" style="margin:0;">Sin detonantes registrados en los últimos 30 días.</p>`;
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

  // Gym sessions
  $("kpi-gym-count-sub").textContent = `${state.gymSessions.length} sesiones`;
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

  // Finance snapshots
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

function renderSessions() {
  $("subtab-sessions").textContent = state.discreetMode ? "Notas S" : "Sesiones";
  $("sessions-heading").textContent = state.discreetMode ? "Notas S (privado)" : "Sesiones con psicóloga";

  const latestWithNext = state.therapySessions.find((s) => s.next_session_notes);
  const callout = $("next-session-callout");
  if (latestWithNext) {
    callout.classList.remove("hidden");
    callout.innerHTML = `
      <div class="small strong" style="color:var(--accent);">Para llevar a tu próxima sesión</div>
      <div class="small">${escapeHtml(latestWithNext.next_session_notes)}</div>
    `;
  } else {
    callout.classList.add("hidden");
  }

  const listEl = $("sessions-list");
  listEl.innerHTML = "";
  if (!state.therapySessions.length) {
    listEl.innerHTML = `<div class="card muted small">Aún no has registrado sesiones. Toca <strong>+ Sesión</strong> para guardar temas y herramientas acordadas.</div>`;
    return;
  }

  for (const s of state.therapySessions) {
    const tools = Array.isArray(s.tools) ? s.tools : [];
    const card = document.createElement("div");
    card.className = "card stack-sm";
    card.innerHTML = `
      <div class="row-between">
        <strong>${escapeHtml(s.session_date)}</strong>
        <div class="row-between">
          ${s.mood_after ? `<span class="pill good">Al salir: ${s.mood_after}/5</span>` : ""}
          <button type="button" class="btn btn-secondary btn-xs btn-edit-session">Editar</button>
        </div>
      </div>
      <div class="small">${escapeHtml(s.topics)}</div>
      ${tools.length ? `
        <div class="stack-sm" style="gap:4px;">
          <div class="small strong" style="color:var(--good);">Herramientas acordadas</div>
          <ul class="small muted" style="margin:0;padding-left:18px;">
            ${tools.map((t) => `<li>${escapeHtml(t)}</li>`).join("")}
          </ul>
        </div>
      ` : ""}
      ${s.next_session_notes ? `<div class="small muted"><strong>Próxima cita:</strong> ${escapeHtml(s.next_session_notes)}</div>` : ""}
    `;
    card.querySelector(".btn-edit-session").addEventListener("click", () => openSessionModal(s));
    listEl.appendChild(card);
  }
}

function openSessionModal(session = null) {
  $("session-modal-title").textContent = session ? "Editar sesión" : "Registrar sesión";
  $("session-id").value = session?.id || "";
  $("session-date").value = session?.session_date || getLocalDateISO();
  $("session-mood-after").value = session?.mood_after ?? "";
  $("session-topics").value = session?.topics || "";
  $("session-tools").value = Array.isArray(session?.tools) ? session.tools.join("\n") : "";
  $("session-next").value = session?.next_session_notes || "";
  $("modal-session").classList.remove("hidden");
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

  // Plan sub-tabs
  $("subtab-plan").addEventListener("click", () => {
    state.planSubTab = "plan";
    $("subtab-plan").classList.add("active");
    $("subtab-sessions").classList.remove("active");
    $("subpanel-plan").classList.remove("hidden");
    $("subpanel-sessions").classList.add("hidden");
  });
  $("subtab-sessions").addEventListener("click", () => {
    state.planSubTab = "sessions";
    $("subtab-sessions").classList.add("active");
    $("subtab-plan").classList.remove("active");
    $("subpanel-sessions").classList.remove("hidden");
    $("subpanel-plan").classList.add("hidden");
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
  $("btn-export-xlsx").addEventListener("click", exportExcelBackup);

  // Guided check-in wizard
  $("btn-start-wizard").addEventListener("click", openWizard);
  $("btn-wizard-prev").addEventListener("click", () => {
    state.wizard.step = Math.max(0, state.wizard.step - 1);
    renderWizardStep();
  });
  $("btn-wizard-next").addEventListener("click", handleWizardNext);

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

  // Quick Mood on Today
  document.querySelectorAll("#mood-score-picker .mood-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      saveDailyCheckin({ mood_score: Number(btn.dataset.mood) });
    });
  });
  document.querySelectorAll("#mood-tags-picker .chip-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tag = btn.dataset.mtag;
      const curr = Array.isArray(getCheckinFor(state.selectedDate)?.mood_tags)
        ? [...getCheckinFor(state.selectedDate).mood_tags]
        : [];
      const next = curr.includes(tag) ? curr.filter((x) => x !== tag) : [...curr, tag];
      saveDailyCheckin({ mood_tags: next });
    });
  });

  // Daily energy & note
  document.querySelectorAll("#energy-picker .chip-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      saveDailyCheckin({ energy: Number(btn.dataset.energy) });
    });
  });
  $("btn-save-checkin").addEventListener("click", () => {
    saveDailyCheckin();
    showToast("Check-in guardado");
  });

  // Bad habit modal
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

  // Close modals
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

  // Therapy session modal
  $("btn-open-session-modal").addEventListener("click", () => openSessionModal(null));
  $("session-form").addEventListener("submit", saveSessionFromModal);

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
