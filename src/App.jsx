import { useState, useEffect, useRef, useCallback } from "react";
import { initializeApp } from "firebase/app";
import { getDatabase, ref, onValue, set, runTransaction } from "firebase/database";
import {
  getAuth,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  sendPasswordResetEmail,
} from "firebase/auth";

// ── Firebase Configuration ────────────────────────────────────────────────────
// PASTE YOUR EXISTING firebaseConfig VALUES HERE
const firebaseConfig = {
  apiKey: "AIzaSyCIThT9HC0J3AdXDxmwN0Gb2iiV49wOKnY",
  authDomain: "tasks-work-6bc3c.firebaseapp.com",
  databaseURL: "https://tasks-work-6bc3c-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "tasks-work-6bc3c",
  storageBucket: "tasks-work-6bc3c.firebasestorage.app",
  messagingSenderId: "1056042686196",
  appId: "1:1056042686196:web:236eb067c26fd31b2070a1",
  measurementId: "G-LTGMWWD2JX"
};

const firebaseApp = initializeApp(firebaseConfig);
const db = getDatabase(firebaseApp);
const auth = getAuth(firebaseApp);
const DATA_REF = ref(db, "tasks-data");
const CONNECTED_REF = ref(db, ".info/connected");

// ── Offline Cache Helpers ─────────────────────────────────────────────────────
const CACHE_KEY = "tasks_app2_cache_v1";
const PENDING_KEY = "tasks_app2_pending_sync_v1";
const DELETED_KEY = "tasks_app2_deleted_ids_v1";
const USER_KEY = "tasks_app2_cached_user_v1";

function loadCachedData() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveCachedData(data) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(data));
  } catch (e) {
    console.error("Local cache save error", e);
  }
}

function isPendingSync() {
  return localStorage.getItem(PENDING_KEY) === "1";
}

function setPendingSync(flag) {
  if (flag) localStorage.setItem(PENDING_KEY, "1");
  else localStorage.removeItem(PENDING_KEY);
}

function loadDeletedIds() {
  try {
    const raw = localStorage.getItem(DELETED_KEY);
    return new Set(raw ? JSON.parse(raw) : []);
  } catch {
    return new Set();
  }
}

function saveDeletedIds(idsSet) {
  try {
    if (idsSet.size === 0) localStorage.removeItem(DELETED_KEY);
    else localStorage.setItem(DELETED_KEY, JSON.stringify(Array.from(idsSet)));
  } catch (e) {
    console.error("Deleted IDs save error", e);
  }
}

function recordDeletedIds(ids) {
  if (!ids || ids.length === 0) return;
  const set = loadDeletedIds();
  ids.forEach((id) => { if (id) set.add(id); });
  saveDeletedIds(set);
}

function clearDeletedIds() {
  localStorage.removeItem(DELETED_KEY);
}

function mergeById(remoteArr = [], localArr = [], deletedIds = new Set()) {
  const map = new Map();
  for (const item of remoteArr ?? []) {
    if (item && item.id && !deletedIds.has(item.id)) {
      map.set(item.id, item);
    }
  }
  for (const item of localArr ?? []) {
    if (!item || !item.id || deletedIds.has(item.id)) continue;
    const existing = map.get(item.id);
    if (!existing || (item.updatedAt ?? 0) >= (existing.updatedAt ?? 0)) {
      map.set(item.id, item);
    }
  }
  return Array.from(map.values());
}

function mergeDatasets(remote, local, deletedIds = new Set()) {
  if (!remote) return local;
  if (!local) return remote;

  const lists = mergeById(remote.lists, local.lists, deletedIds);
  const validListIds = new Set(lists.map((l) => l.id));
  const combinedOrder = [];
  const seen = new Set();
  for (const id of [...(local.listOrder ?? []), ...(remote.listOrder ?? [])]) {
    if (validListIds.has(id) && !deletedIds.has(id) && !seen.has(id)) {
      seen.add(id);
      combinedOrder.push(id);
    }
  }

  return {
    ...remote,
    listOrder: combinedOrder,
    lists,
    stakeholders: mergeById(remote.stakeholders, local.stakeholders, deletedIds),
    categories: mergeById(remote.categories, local.categories, deletedIds),
    tasks: mergeById(remote.tasks, local.tasks, deletedIds),
  };
}

async function mergeAndSaveData(localData) {
  saveCachedData(localData);
  if (!navigator.onLine) {
    setPendingSync(true);
    return { ok: false, merged: localData };
  }
  try {
    const deletedIds = loadDeletedIds();
    const result = await runTransaction(DATA_REF, (remote) => {
      if (!remote) return localData;
      return mergeDatasets(remote, localData, deletedIds);
    });
    const merged = result.snapshot?.val() ?? localData;
    saveCachedData(merged);
    setPendingSync(false);
    clearDeletedIds();
    return { ok: true, merged };
  } catch (e) {
    console.error("Firebase merge error (queued for offline sync)", e);
    setPendingSync(true);
    return { ok: false, merged: localData };
  }
}

// ── Utilities ─────────────────────────────────────────────────────────────────
const uid = () => Math.random().toString(36).slice(2, 10);
const now = () => Date.now();

// Timeline cycle: (blank) -> Q -> T -> 2 -> W -> (blank)
const TIMELINE_VALUES = [null, "Q", "T", "2", "W"];
const TIMELINE_META = {
  Q:   { label: "Quick",    bg: "#e0f2f1", text: "#00695c", border: "#80cbc4" },
  T:   { label: "Today",    bg: "#f3e8fd", text: "#8e24aa", border: "#ce93d8" },
  "2": { label: "Tomorrow", bg: "#e3f2fd", text: "#1565c0", border: "#90caf9" },
  W:   { label: "Week",     bg: "#fff3e0", text: "#ef6c00", border: "#ffcc80" },
};
const TIMELINE_ORDER = { Q: 0, T: 1, "2": 2, W: 3 };

// Backward-compatible helper (reads task.timeline or legacy task.today)
const getTaskTimeline = (t) => {
  const val = t.timeline !== undefined ? t.timeline : t.today;
  return val === "Q" || val === "T" || val === "2" || val === "W" ? val : null;
};

function nextTimeline(curr) {
  const normalized = curr === "Q" || curr === "T" || curr === "2" || curr === "W" ? curr : null;
  const idx = TIMELINE_VALUES.indexOf(normalized);
  return TIMELINE_VALUES[(idx + 1) % TIMELINE_VALUES.length];
}

function compareRank(a, b) {
  if (a.rank == null && b.rank == null) return 0;
  if (a.rank == null) return 1;
  if (b.rank == null) return -1;
  return a.rank - b.rank;
}

function sortActiveTasks(tasks, sort) {
  const active = tasks.filter((t) => !t.completed);
  const done = tasks.filter((t) => t.completed);
  let s = [...active];
  if (sort === "az") s.sort((a, b) => a.text.localeCompare(b.text));
  else if (sort === "rank") s.sort(compareRank);
  else if (sort === "timeline") {
    s.sort((a, b) => {
      const ta = TIMELINE_ORDER[getTaskTimeline(a)] ?? 9;
      const tb = TIMELINE_ORDER[getTaskTimeline(b)] ?? 9;
      if (ta !== tb) return ta - tb;
      return compareRank(a, b);
    });
  } else if (sort === "category") {
    s.sort((a, b) => {
      const ca = a.category || "\uffff";
      const cb = b.category || "\uffff";
      if (ca !== cb) return ca.localeCompare(cb);
      return compareRank(a, b);
    });
  } else if (sort === "stakeholder") {
    s.sort((a, b) => {
      const sa = a.stakeholder || "\uffff";
      const sb = b.stakeholder || "\uffff";
      if (sa !== sb) return sa.localeCompare(sb);
      return compareRank(a, b);
    });
  }
  return [...s, ...done];
}

function sortByRank(tasks) {
  return tasks.filter((t) => !t.completed).sort(compareRank);
}

function applySmartRank(allTasks, taskId, newRank) {
  const ts = now();
  let tasks = allTasks.map((t) => ({ ...t }));
  const task = tasks.find((t) => t.id === taskId);
  if (!task) return allTasks;
  const oldRank = task.rank;
  if (newRank == null) {
    if (oldRank != null) tasks.forEach((t) => {
      if (t.id !== taskId && t.rank != null && t.rank > oldRank) {
        t.rank--;
        t.updatedAt = ts;
      }
    });
    task.rank = null;
    task.updatedAt = ts;
    return tasks;
  }
  if (oldRank == null) {
    tasks.forEach((t) => {
      if (t.id !== taskId && t.rank != null && t.rank >= newRank) {
        t.rank++;
        t.updatedAt = ts;
      }
    });
    task.rank = newRank;
    task.updatedAt = ts;
  } else if (newRank < oldRank) {
    tasks.forEach((t) => {
      if (t.id !== taskId && t.rank != null && t.rank >= newRank && t.rank < oldRank) {
        t.rank++;
        t.updatedAt = ts;
      }
    });
    task.rank = newRank;
    task.updatedAt = ts;
  } else if (newRank > oldRank) {
    tasks.forEach((t) => {
      if (t.id !== taskId && t.rank != null && t.rank > oldRank && t.rank <= newRank) {
        t.rank--;
        t.updatedAt = ts;
      }
    });
    task.rank = newRank;
    task.updatedAt = ts;
  }
  return tasks;
}

function clearAndCompactRank(allTasks, taskId) {
  const task = allTasks.find((t) => t.id === taskId);
  if (!task || task.rank == null) return allTasks;
  const r = task.rank;
  const ts = now();
  return allTasks.map((t) => {
    if (t.id === taskId) return { ...t, rank: null, updatedAt: ts };
    if (t.rank != null && t.rank > r) return { ...t, rank: t.rank - 1, updatedAt: ts };
    return t;
  });
}

function makeDefault() {
  const l1 = uid(), l2 = uid(), l3 = uid();
  const ts = now();
  return {
    listOrder: [l1, l2, l3],
    lists: [
      { id: l1, title: "My Tasks", sort: "manual", updatedAt: ts },
      { id: l2, title: "Work", sort: "manual", updatedAt: ts },
      { id: l3, title: "Personal", sort: "manual", updatedAt: ts },
    ],
    stakeholders: [
      { id: uid(), name: "Self", abbr: "ME", updatedAt: ts },
    ],
    categories: [
      { id: uid(), name: "Work", abbr: "W", updatedAt: ts },
      { id: uid(), name: "Personal", abbr: "P", updatedAt: ts },
    ],
    tasks: [
      { id: uid(), listId: l1, text: "Review project proposal", rank: 1, timeline: "T", stakeholder: "ME", category: "W", completed: false, updatedAt: ts },
      { id: uid(), listId: l1, text: "Send weekly update email", rank: 3, timeline: "Q", stakeholder: null, category: "W", completed: false, updatedAt: ts },
      { id: uid(), listId: l2, text: "Fix critical bug in prod", rank: 2, timeline: "T", stakeholder: null, category: "W", completed: false, updatedAt: ts },
      { id: uid(), listId: l2, text: "Write unit tests", rank: null, timeline: "2", stakeholder: null, category: "W", completed: false, updatedAt: ts },
      { id: uid(), listId: l3, text: "Book dentist appointment", rank: 4, timeline: "W", stakeholder: null, category: "P", completed: false, updatedAt: ts },
    ],
  };
}

// ── Login Screen ──────────────────────────────────────────────────────────────
function LoginScreen() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [showReset, setShowReset] = useState(false);
  const [resetEmail, setResetEmail] = useState("");
  const [resetSent, setResetSent] = useState(false);

  const login = async (e) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      await signInWithEmailAndPassword(auth, email, password);
    } catch (err) {
      const msgs = {
        "auth/user-not-found": "No account found with this email.",
        "auth/wrong-password": "Incorrect password.",
        "auth/invalid-email": "Please enter a valid email address.",
        "auth/too-many-requests": "Too many attempts. Try again later.",
        "auth/invalid-credential": "Incorrect email or password.",
      };
      setError(msgs[err.code] ?? "Login failed. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  const sendReset = async (e) => {
    e.preventDefault();
    setError("");
    try {
      await sendPasswordResetEmail(auth, resetEmail);
      setResetSent(true);
    } catch {
      setError("Could not send reset email. Check the address and try again.");
    }
  };

  const inputStyle = {
    width: "100%", padding: "10px 12px", border: "1.5px solid #dadce0",
    borderRadius: 8, fontSize: 14, outline: "none", fontFamily: "inherit",
    boxSizing: "border-box", color: "#202124",
  };

  return (
    <div style={{ display: "flex", height: "100vh", alignItems: "center", justifyContent: "center", background: "#f8f9fa", fontFamily: "'Google Sans', Roboto, Arial, sans-serif", padding: 16 }}>
      <div style={{ background: "white", borderRadius: 12, boxShadow: "0 2px 16px rgba(0,0,0,0.12)", padding: "40px 36px", width: "100%", maxWidth: 380 }}>
        <div style={{ textAlign: "center", marginBottom: 28 }}>
          <div style={{ fontSize: 36, marginBottom: 8 }}>✓</div>
          <div style={{ fontSize: 22, fontWeight: 700, color: "#202124" }}>TasksPro</div>
          <div style={{ fontSize: 13, color: "#5f6368", marginTop: 4 }}>
            {showReset ? "Reset your password" : "Sign in to continue"}
          </div>
        </div>

        {!showReset ? (
          <form onSubmit={login}>
            <div style={{ marginBottom: 14 }}>
              <label style={{ fontSize: 12, fontWeight: 600, color: "#5f6368", display: "block", marginBottom: 5 }}>Email</label>
              <input type="email" value={email} onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com" required autoFocus style={inputStyle}
                onFocus={(e) => e.target.style.borderColor = "#1a73e8"}
                onBlur={(e) => e.target.style.borderColor = "#dadce0"} />
            </div>
            <div style={{ marginBottom: 6 }}>
              <label style={{ fontSize: 12, fontWeight: 600, color: "#5f6368", display: "block", marginBottom: 5 }}>Password</label>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••" required style={inputStyle}
                onFocus={(e) => e.target.style.borderColor = "#1a73e8"}
                onBlur={(e) => e.target.style.borderColor = "#dadce0"} />
            </div>
            <div style={{ textAlign: "right", marginBottom: 18 }}>
              <button type="button" onClick={() => { setShowReset(true); setResetEmail(email); setError(""); }}
                style={{ background: "none", border: "none", color: "#1a73e8", fontSize: 12, cursor: "pointer", padding: 0, fontFamily: "inherit" }}>
                Forgot password?
              </button>
            </div>
            {error && <div style={{ background: "#fce8e6", color: "#c5221f", borderRadius: 8, padding: "9px 12px", fontSize: 13, marginBottom: 14 }}>{error}</div>}
            <button type="submit" disabled={loading}
              style={{ width: "100%", padding: 11, background: loading ? "#9aa0a6" : "#1a73e8", color: "white", border: "none", borderRadius: 8, fontSize: 15, fontWeight: 600, cursor: loading ? "not-allowed" : "pointer", fontFamily: "inherit" }}>
              {loading ? "Signing in…" : "Sign in"}
            </button>
          </form>
        ) : (
          <>
            {!resetSent ? (
              <form onSubmit={sendReset}>
                <p style={{ fontSize: 13, color: "#5f6368", marginTop: 0, marginBottom: 16 }}>Enter your email and we'll send a password reset link.</p>
                <div style={{ marginBottom: 14 }}>
                  <input type="email" value={resetEmail} onChange={(e) => setResetEmail(e.target.value)}
                    placeholder="you@example.com" required autoFocus style={inputStyle}
                    onFocus={(e) => e.target.style.borderColor = "#1a73e8"}
                    onBlur={(e) => e.target.style.borderColor = "#dadce0"} />
                </div>
                {error && <div style={{ background: "#fce8e6", color: "#c5221f", borderRadius: 8, padding: "9px 12px", fontSize: 13, marginBottom: 14 }}>{error}</div>}
                <button type="submit"
                  style={{ width: "100%", padding: 11, background: "#1a73e8", color: "white", border: "none", borderRadius: 8, fontSize: 15, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", marginBottom: 10 }}>
                  Send reset link
                </button>
              </form>
            ) : (
              <div style={{ background: "#e6f4ea", color: "#137333", borderRadius: 8, padding: 16, fontSize: 13, marginBottom: 16, textAlign: "center" }}>
                ✓ Reset email sent! Check your inbox.
              </div>
            )}
            <button onClick={() => { setShowReset(false); setResetSent(false); setError(""); }}
              style={{ width: "100%", padding: 10, background: "none", color: "#5f6368", border: "1.5px solid #dadce0", borderRadius: 8, fontSize: 14, cursor: "pointer", fontFamily: "inherit" }}>
              ← Back to sign in
            </button>
          </>
        )}
      </div>
    </div>
  );
}

// ── Sync Status Dot ───────────────────────────────────────────────────────────
function SyncDot({ status }) {
  const cfg = {
    connecting: { color: "#fbbc04", title: "Connecting…" },
    synced:     { color: "#34a853", title: "Synced — real-time" },
    saving:     { color: "#1a73e8", title: "Saving…" },
    offline:    { color: "#f59e0b", title: "Offline — changes saved locally" },
    error:      { color: "#ea4335", title: "Sync error" },
  }[status] ?? { color: "#9aa0a6", title: "" };
  return (
    <div title={cfg.title} style={{
      width: 8, height: 8, borderRadius: "50%", background: cfg.color,
      flexShrink: 0, transition: "background 0.3s",
      boxShadow: status === "saving" ? `0 0 0 3px ${cfg.color}33` : "none",
    }} />
  );
}

// ── TimelineBtn ───────────────────────────────────────────────────────────────
// Cycles: (blank) -> Q (Quick) -> T (Today) -> 2 (Tomorrow) -> W (Week) -> (blank)
function TimelineBtn({ timeline, onChange }) {
  const val = timeline === "Q" || timeline === "T" || timeline === "2" || timeline === "W" ? timeline : null;
  const meta = val ? TIMELINE_META[val] : null;
  const next = nextTimeline(val);
  const nextLabel = next ? `${next} (${TIMELINE_META[next].label})` : "blank";

  return (
    <button
      onPointerDown={(e) => { e.stopPropagation(); e.preventDefault(); onChange(next); }}
      title={`Timeline: ${meta ? `${val} (${meta.label})` : "None"} — click for ${nextLabel}`}
      style={{
        background: meta ? meta.bg : "#f8f9fa",
        color: meta ? meta.text : "#bdbdbd",
        border: `1.5px solid ${meta ? meta.border : "#dadce0"}`,
        borderRadius: 4, fontWeight: 700, fontSize: 10, lineHeight: "14px",
        padding: "1px 5px", cursor: "pointer", flexShrink: 0, fontFamily: "inherit",
        minWidth: 22, textAlign: "center", userSelect: "none", WebkitTapHighlightColor: "transparent",
      }}
    >{val ?? "\u00A0"}</button>
  );
}

// ── TagAbbrevField (shared for 2-letter Stakeholder & 1-letter Category) ───────
function TagAbbrevField({
  value,
  items,
  maxLength,
  emptyLabel,
  entityName,
  activeColors,
  dropdownAlign = "right",
  onChange,
}) {
  const [editing, setEditing] = useState(false);
  const [input, setInput] = useState(value ?? "");
  const containerRef = useRef();
  const inputRef = useRef();

  const validMap = new Map(items.map((item) => [item.abbr.toUpperCase(), item]));
  const currentItem = value ? validMap.get(value.toUpperCase()) : null;

  useEffect(() => {
    if (!editing) setInput(value ?? "");
  }, [value, editing]);

  useEffect(() => {
    if (!editing) return;
    const handleOutside = (e) => {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        commit(input);
      }
    };
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  });

  const commit = (raw) => {
    setEditing(false);
    const cleaned = (raw ?? "").trim().toUpperCase();
    if (!cleaned) {
      onChange(null);
      setInput("");
      return;
    }
    if (validMap.has(cleaned)) {
      onChange(cleaned);
      setInput(cleaned);
    } else {
      setInput(value ?? "");
    }
  };

  const selectAbbr = (abbr) => {
    setEditing(false);
    onChange(abbr);
    setInput(abbr ?? "");
  };

  const filtered = items.filter(
    (item) =>
      !input.trim() ||
      item.abbr.toUpperCase().includes(input.trim().toUpperCase()) ||
      item.name.toUpperCase().includes(input.trim().toUpperCase())
  );

  const width = maxLength === 1 ? 24 : 30;

  if (editing) {
    return (
      <div ref={containerRef} onClick={(e) => e.stopPropagation()} style={{ position: "relative", flexShrink: 0 }}>
        <input
          ref={inputRef}
          value={input}
          maxLength={maxLength}
          placeholder="—"
          onChange={(e) => {
            const up = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "");
            setInput(up);
            if (up.length === maxLength && validMap.has(up)) {
              selectAbbr(up);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") { e.preventDefault(); commit(input); }
            if (e.key === "Escape") { setEditing(false); setInput(value ?? ""); }
          }}
          style={{
            width: width + 4, fontSize: 10, fontWeight: 700, textAlign: "center",
            border: "1.5px solid #1a73e8", borderRadius: 4, padding: "1px 2px",
            outline: "none", background: "#e8f0fe", color: "#1a73e8",
            fontFamily: "inherit", textTransform: "uppercase",
          }}
          autoFocus
        />
        <div style={{
          position: "absolute", top: "100%",
          ...(dropdownAlign === "left" ? { left: 0 } : { right: 0 }),
          marginTop: 3,
          background: "white", border: "1px solid #dadce0", borderRadius: 6,
          boxShadow: "0 4px 12px rgba(0,0,0,0.14)", zIndex: 50, minWidth: 135,
          maxHeight: 160, overflowY: "auto",
        }}>
          {value && (
            <div
              onMouseDown={(e) => { e.preventDefault(); selectAbbr(null); }}
              style={{ padding: "5px 8px", fontSize: 11, color: "#c5221f", cursor: "pointer", borderBottom: "1px solid #f1f3f4" }}
            >
              Clear ({value})
            </div>
          )}
          {filtered.length === 0 ? (
            <div style={{ padding: "6px 8px", fontSize: 11, color: "#9aa0a6" }}>
              {items.length === 0 ? `Add ${entityName} in tab` : "No match"}
            </div>
          ) : (
            filtered.map((item) => (
              <div
                key={item.id}
                onMouseDown={(e) => { e.preventDefault(); selectAbbr(item.abbr.toUpperCase()); }}
                style={{
                  display: "flex", alignItems: "center", gap: 6, padding: "5px 8px",
                  fontSize: 11, cursor: "pointer",
                  background: value === item.abbr ? activeColors.bg : "white",
                }}
              >
                <span style={{ fontWeight: 700, color: activeColors.text, minWidth: 22 }}>{item.abbr}</span>
                <span style={{ color: "#5f6368", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{item.name}</span>
              </div>
            ))
          )}
        </div>
      </div>
    );
  }

  return (
    <button
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        setEditing(true);
        setTimeout(() => inputRef.current?.select(), 30);
      }}
      title={currentItem ? `${emptyLabel}: ${currentItem.name} (${currentItem.abbr})` : `Assign ${emptyLabel.toLowerCase()}`}
      style={{
        minWidth: width, fontSize: 10, fontWeight: 700, lineHeight: "14px", textAlign: "center",
        border: `1.5px solid ${currentItem ? activeColors.border : "#dadce0"}`,
        borderRadius: 4, padding: "1px 3px",
        background: currentItem ? activeColors.bg : "#f8f9fa",
        color: currentItem ? activeColors.text : "#9aa0a6",
        cursor: "pointer", fontFamily: "inherit", flexShrink: 0,
        WebkitTapHighlightColor: "transparent",
      }}
    >
      {currentItem ? currentItem.abbr : "—"}
    </button>
  );
}

function StakeholderField({ value, stakeholders, onChange }) {
  return (
    <TagAbbrevField
      value={value}
      items={stakeholders}
      maxLength={2}
      emptyLabel="Stakeholder"
      entityName="stakeholders"
      activeColors={{ bg: "#e3f2fd", text: "#1565c0", border: "#90caf9" }}
      dropdownAlign="right"
      onChange={onChange}
    />
  );
}

function CategoryField({ value, categories, onChange }) {
  return (
    <TagAbbrevField
      value={value}
      items={categories}
      maxLength={1}
      emptyLabel="Category"
      entityName="categories"
      activeColors={{ bg: "#e8f5e9", text: "#2e7d32", border: "#a5d6a7" }}
      dropdownAlign="left"
      onChange={onChange}
    />
  );
}

// ── RankField ─────────────────────────────────────────────────────────────────
function RankField({ rank, onChange }) {
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState(rank ?? "");
  const inputRef = useRef();
  useEffect(() => { if (!editing) setVal(rank ?? ""); }, [rank, editing]);
  const commit = () => {
    setEditing(false);
    if (val === "" || val == null) { onChange(null); return; }
    const n = parseInt(val, 10);
    if (!isNaN(n) && n > 0) onChange(n);
    else { onChange(null); setVal(""); }
  };
  if (editing) return (
    <input ref={inputRef} type="number" min={1} value={val}
      onChange={(e) => setVal(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === "Enter") commit(); if (e.key === "Escape") { setEditing(false); setVal(rank ?? ""); } }}
      onClick={(e) => e.stopPropagation()}
      style={{ width: 38, fontSize: 11, textAlign: "center", border: "1.5px solid #1a73e8", borderRadius: 4, padding: "1px 3px", outline: "none", background: "#e8f0fe", color: "#1a73e8", fontFamily: "inherit", flexShrink: 0 }}
      autoFocus />
  );
  return (
    <button
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => { e.stopPropagation(); setEditing(true); setTimeout(() => inputRef.current?.select(), 40); }}
      title="Click to set rank"
      style={{
        minWidth: 36, fontSize: 11, textAlign: "center",
        border: `1.5px solid ${rank != null ? "#1a73e8" : "#dadce0"}`,
        borderRadius: 4, padding: "1px 4px",
        background: rank != null ? "#e8f0fe" : "#f8f9fa",
        color: rank != null ? "#1a73e8" : "#9aa0a6",
        cursor: "pointer", fontFamily: "inherit", flexShrink: 0,
        WebkitTapHighlightColor: "transparent",
      }}
    >{rank != null ? `#${rank}` : "—"}</button>
  );
}

// ── InlineText ────────────────────────────────────────────────────────────────
function InlineText({ value, onSave, multiline = false, textStyle = {}, placeholder = "" }) {
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState(value);
  useEffect(() => { if (!editing) setVal(value); }, [value, editing]);
  const commit = () => {
    setEditing(false);
    if (val.trim()) onSave(val.trim());
    else setVal(value);
  };
  if (editing) {
    if (multiline) return (
      <textarea value={val} onChange={(e) => setVal(e.target.value)} onBlur={commit}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); commit(); } if (e.key === "Escape") { setEditing(false); setVal(value); } }}
        rows={2} autoFocus
        style={{ flex: 1, border: "none", borderBottom: "2px solid #1a73e8", outline: "none", fontSize: 14, background: "transparent", fontFamily: "inherit", color: "#202124", minWidth: 0, resize: "none", lineHeight: "1.4", ...textStyle }} />
    );
    return (
      <input value={val} onChange={(e) => setVal(e.target.value)} onBlur={commit} autoFocus
        onKeyDown={(e) => { if (e.key === "Enter") commit(); if (e.key === "Escape") { setEditing(false); setVal(value); } }}
        style={{ flex: 1, border: "none", borderBottom: "2px solid #1a73e8", outline: "none", fontSize: 14, background: "transparent", fontFamily: "inherit", color: "#202124", minWidth: 0, ...textStyle }} />
    );
  }
  return (
    <span onDoubleClick={() => setEditing(true)} title="Double-click to edit"
      style={{ flex: 1, fontSize: 14, cursor: "text", minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", lineHeight: "1.4", ...textStyle }}>
      {value || <span style={{ color: "#9aa0a6" }}>{placeholder}</span>}
    </span>
  );
}

// ── TaskRow ───────────────────────────────────────────────────────────────────
// Order: Category -> Text -> Stakeholder -> Timeline -> Rank
function TaskRow({ task, stakeholders, categories, onUpdate, onDelete, onComplete, onRank, onTimeline, onStakeholder, onCategory, isDragging, onDragStart, onDragEnd, onDragOver, onDrop }) {
  return (
    <div draggable
      onDragStart={(e) => { e.dataTransfer.setData("taskId", task.id); onDragStart(task.id); }}
      onDragEnd={onDragEnd}
      onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); onDragOver(task.id); }}
      onDrop={(e) => { e.preventDefault(); e.stopPropagation(); onDrop(task.id); }}
      style={{ display: "flex", alignItems: "center", gap: 4, padding: "8px 10px", background: isDragging ? "#e8f0fe" : "white", borderBottom: "1px solid #f1f3f4", cursor: "grab", opacity: task.completed ? 0.65 : 1, minWidth: 0 }}>
      <input type="checkbox" checked={task.completed} onChange={() => onComplete(task.id)}
        onClick={(e) => e.stopPropagation()}
        style={{ accentColor: "#1a73e8", flexShrink: 0, width: 15, height: 15, cursor: "pointer" }} />
      <CategoryField value={task.category} categories={categories} onChange={(c) => onCategory(task.id, c)} />
      <InlineText value={task.text} onSave={(t) => onUpdate(task.id, { text: t })} multiline={false}
        textStyle={task.completed ? { textDecoration: "line-through", color: "#9aa0a6" } : { color: "#202124" }} placeholder="Task" />
      <StakeholderField value={task.stakeholder} stakeholders={stakeholders} onChange={(s) => onStakeholder(task.id, s)} />
      <TimelineBtn timeline={getTaskTimeline(task)} onChange={(v) => onTimeline(task.id, v)} />
      <RankField rank={task.rank} onChange={(r) => onRank(task.id, r)} />
      <button onClick={(e) => { e.stopPropagation(); onDelete(task.id); }}
        style={{ background: "none", border: "none", cursor: "pointer", color: "#bdbdbd", fontSize: 17, padding: "0 2px", lineHeight: 1, flexShrink: 0 }}
        title="Delete">×</button>
    </div>
  );
}

// ── NewTask ───────────────────────────────────────────────────────────────────
// Order: Category -> Text -> Stakeholder -> Timeline -> Add
function NewTask({ stakeholders, categories, onAdd }) {
  const [text, setText] = useState("");
  const [timeline, setTimeline] = useState(null);
  const [stakeholder, setStakeholder] = useState(null);
  const [category, setCategory] = useState(null);

  const submit = () => {
    if (!text.trim()) return;
    onAdd(text.trim(), timeline, stakeholder, category);
    setText("");
    setTimeline(null);
    setStakeholder(null);
    setCategory(null);
  };

  return (
    <div style={{ display: "flex", alignItems: "center", gap: 4, padding: "7px 10px", borderTop: "1px solid #f1f3f4", background: "#fafafa", flexShrink: 0 }}>
      <span style={{ color: "#9aa0a6", fontSize: 16, flexShrink: 0 }}>+</span>
      <CategoryField value={category} categories={categories} onChange={setCategory} />
      <input value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
        placeholder="Add a task"
        style={{ flex: 1, border: "none", outline: "none", fontSize: 13, background: "transparent", fontFamily: "inherit", color: "#202124", minWidth: 0 }} />
      <StakeholderField value={stakeholder} stakeholders={stakeholders} onChange={setStakeholder} />
      <TimelineBtn timeline={timeline} onChange={setTimeline} />
      <button onClick={submit}
        style={{ background: "#1a73e8", color: "white", border: "none", borderRadius: 4, fontSize: 12, padding: "3px 8px", cursor: "pointer", fontFamily: "inherit", flexShrink: 0 }}>Add</button>
    </div>
  );
}

// ── ListCard ──────────────────────────────────────────────────────────────────
function ListCard({ list, tasks, stakeholders, categories, onAddTask, onUpdateTask, onDeleteTask, onCompleteTask, onRank, onTimeline, onStakeholder, onCategory, onDeleteList, onRenameList, onSortChange, onTaskDragStart, onTaskDragEnd, onTaskDragOver, onTaskDrop, onListDragStart, onListDragEnd, onListDragOver, onListDrop, isListDragging, draggingTaskId }) {
  const [completedOpen, setCompletedOpen] = useState(false);
  const sorted = sortActiveTasks(tasks, list.sort);
  const active = sorted.filter((t) => !t.completed);
  const done = sorted.filter((t) => t.completed);
  return (
    <div onDragOver={(e) => { e.preventDefault(); onListDragOver(list.id); }} onDrop={(e) => { e.preventDefault(); onListDrop(list.id); }}
      style={{ width: 375, minWidth: 375, flexShrink: 0, background: "white", borderRadius: 8, border: `2px solid ${isListDragging ? "#1a73e8" : "#e0e0e0"}`, boxShadow: "0 1px 3px rgba(0,0,0,0.07)", display: "flex", flexDirection: "column", maxHeight: "calc(100vh - 80px)" }}>
      <div draggable
        onDragStart={(e) => { e.dataTransfer.setData("listId", list.id); onListDragStart(list.id); }}
        onDragEnd={onListDragEnd}
        style={{ display: "flex", alignItems: "center", gap: 6, padding: "9px 10px", borderBottom: "1px solid #f1f3f4", background: "#f8f9fa", cursor: "grab", flexShrink: 0, borderRadius: "6px 6px 0 0" }}>
        <span style={{ color: "#bdbdbd", fontSize: 12, flexShrink: 0 }}>⠿</span>
        <InlineText value={list.title} onSave={(t) => onRenameList(list.id, t)} textStyle={{ fontWeight: 600, color: "#202124" }} placeholder="List name" />
        <select value={list.sort === "priority" ? "manual" : list.sort} onChange={(e) => onSortChange(list.id, e.target.value)} onClick={(e) => e.stopPropagation()}
          style={{ fontSize: 11, border: "1px solid #dadce0", borderRadius: 4, padding: "2px 3px", background: "white", color: "#5f6368", cursor: "pointer", fontFamily: "inherit", flexShrink: 0 }}>
          <option value="manual">Manual</option>
          <option value="az">A→Z</option>
          <option value="rank">Rank</option>
          <option value="timeline">Timeline</option>
          <option value="category">Category</option>
          <option value="stakeholder">Stakeholder</option>
        </select>
        <button onClick={() => onDeleteList(list.id)} style={{ background: "none", border: "none", cursor: "pointer", color: "#bdbdbd", fontSize: 17, padding: "0 2px", lineHeight: 1, flexShrink: 0 }} title="Delete list">×</button>
      </div>
      <div style={{ flex: 1, overflowY: "auto" }}>
        {active.length === 0 && <div style={{ padding: "18px 10px", color: "#9aa0a6", fontSize: 13, textAlign: "center" }}>No tasks yet</div>}
        {active.map((t) => (
          <TaskRow key={t.id} task={t} stakeholders={stakeholders} categories={categories} isDragging={draggingTaskId === t.id}
            onUpdate={onUpdateTask} onDelete={onDeleteTask} onComplete={onCompleteTask}
            onRank={onRank} onTimeline={onTimeline} onStakeholder={onStakeholder} onCategory={onCategory}
            onDragStart={onTaskDragStart} onDragEnd={onTaskDragEnd}
            onDragOver={(overId) => onTaskDragOver(overId, list.id)}
            onDrop={(overId) => onTaskDrop(overId, list.id)} />
        ))}
        {done.length > 0 && (
          <>
            <button onClick={() => setCompletedOpen((o) => !o)}
              style={{ width: "100%", textAlign: "left", padding: "5px 10px", background: "#f8f9fa", border: "none", borderTop: "1px solid #f1f3f4", fontSize: 12, color: "#5f6368", cursor: "pointer", fontFamily: "inherit", display: "flex", alignItems: "center", gap: 4 }}>
              <span style={{ display: "inline-block", transform: completedOpen ? "rotate(90deg)" : "none", transition: "transform .2s" }}>▶</span>
              {" "}Completed ({done.length})
            </button>
            {completedOpen && done.map((t) => (
              <TaskRow key={t.id} task={t} stakeholders={stakeholders} categories={categories} isDragging={false}
                onUpdate={onUpdateTask} onDelete={onDeleteTask} onComplete={onCompleteTask}
                onRank={onRank} onTimeline={onTimeline} onStakeholder={onStakeholder} onCategory={onCategory}
                onDragStart={onTaskDragStart} onDragEnd={onTaskDragEnd}
                onDragOver={(overId) => onTaskDragOver(overId, list.id)}
                onDrop={(overId) => onTaskDrop(overId, list.id)} />
            ))}
          </>
        )}
      </div>
      <NewTask stakeholders={stakeholders} categories={categories} onAdd={(text, tl, st, cat) => onAddTask(list.id, text, tl, st, cat)} />
    </div>
  );
}

// ── SummaryView ───────────────────────────────────────────────────────────────
function SummaryView({ allTasks, stakeholders, categories, onComplete, onRank, onTimeline, onStakeholder, onCategory, onUpdateTask }) {
  const ranked = allTasks.filter((t) => t.rank != null && !t.completed).sort((a, b) => a.rank - b.rank);
  return (
    <div style={{ padding: "20px 24px", maxWidth: 720 }}>
      <h2 style={{ margin: "0 0 4px", fontSize: 18, fontWeight: 600, color: "#202124" }}>⭐ Focus Summary</h2>
      <p style={{ margin: "0 0 16px", fontSize: 13, color: "#5f6368" }}>Ranked tasks — double-tap text to edit</p>
      {ranked.length === 0
        ? <div style={{ padding: 24, background: "white", borderRadius: 8, border: "1px solid #e0e0e0", color: "#9aa0a6", fontSize: 14, textAlign: "center" }}>No ranked tasks yet. Click — on any task to assign a rank.</div>
        : ranked.map((task) => (
          <div key={task.id} style={{ display: "flex", alignItems: "center", gap: 6, padding: "10px 12px", background: "white", borderRadius: 8, border: "1px solid #e0e0e0", marginBottom: 6, boxShadow: "0 1px 2px rgba(0,0,0,0.05)" }}>
            <input type="checkbox" checked={task.completed} onChange={() => onComplete(task.id)}
              style={{ accentColor: "#1a73e8", flexShrink: 0, width: 15, height: 15, cursor: "pointer" }} />
            <CategoryField value={task.category} categories={categories} onChange={(c) => onCategory(task.id, c)} />
            <InlineText value={task.text} onSave={(t) => onUpdateTask(task.id, { text: t })} multiline={false} textStyle={{ color: "#202124" }} placeholder="Task" />
            <StakeholderField value={task.stakeholder} stakeholders={stakeholders} onChange={(s) => onStakeholder(task.id, s)} />
            <TimelineBtn timeline={getTaskTimeline(task)} onChange={(v) => onTimeline(task.id, v)} />
            <RankField rank={task.rank} onChange={(r) => onRank(task.id, r)} />
          </div>
        ))
      }
    </div>
  );
}

// ── TimelineView ──────────────────────────────────────────────────────────────
function TimelineView({ allTasks, lists, stakeholders, categories, onComplete, onRank, onTimeline, onStakeholder, onCategory, onUpdateTask }) {
  const [filter, setFilter] = useState("T"); // "T" | "2" | "Q" | "W"

  const filteredTasks = allTasks.filter((t) => getTaskTimeline(t) === filter);
  const active = sortByRank(filteredTasks);
  const done = filteredTasks.filter((t) => t.completed);
  const listName = (id) => lists.find((l) => l.id === id)?.title ?? "";

  const counts = {
    T: allTasks.filter((t) => getTaskTimeline(t) === "T" && !t.completed).length,
    "2": allTasks.filter((t) => getTaskTimeline(t) === "2" && !t.completed).length,
    Q: allTasks.filter((t) => getTaskTimeline(t) === "Q" && !t.completed).length,
    W: allTasks.filter((t) => getTaskTimeline(t) === "W" && !t.completed).length,
  };

  const row = (task) => (
    <div key={task.id} style={{ display: "flex", alignItems: "center", gap: 6, padding: "10px 12px", background: "white", borderRadius: 8, border: "1px solid #e0e0e0", marginBottom: 6, boxShadow: "0 1px 2px rgba(0,0,0,0.05)", opacity: task.completed ? 0.65 : 1 }}>
      <input type="checkbox" checked={task.completed} onChange={() => onComplete(task.id)}
        style={{ accentColor: "#1a73e8", flexShrink: 0, width: 15, height: 15, cursor: "pointer" }} />
      <CategoryField value={task.category} categories={categories} onChange={(c) => onCategory(task.id, c)} />
      <InlineText value={task.text} onSave={(t) => onUpdateTask(task.id, { text: t })} multiline={false}
        textStyle={task.completed ? { textDecoration: "line-through", color: "#9aa0a6" } : { color: "#202124" }} placeholder="Task" />
      <span style={{ fontSize: 11, color: "#9aa0a6", flexShrink: 0, maxWidth: 90, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{listName(task.listId)}</span>
      <StakeholderField value={task.stakeholder} stakeholders={stakeholders} onChange={(s) => onStakeholder(task.id, s)} />
      <TimelineBtn timeline={getTaskTimeline(task)} onChange={(v) => onTimeline(task.id, v)} />
      <RankField rank={task.rank} onChange={(r) => onRank(task.id, r)} />
    </div>
  );

  return (
    <div style={{ padding: "20px 24px", maxWidth: 720 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 4, flexWrap: "wrap" }}>
        <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600, color: "#202124" }}>⏱️ Timeline</h2>
        <select
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          style={{
            fontSize: 13, fontWeight: 600, border: "1.5px solid #dadce0", borderRadius: 8,
            padding: "5px 10px", background: "white", color: "#202124", cursor: "pointer",
            fontFamily: "inherit", outline: "none",
          }}
        >
          <option value="T">Today — T ({counts.T})</option>
          <option value="2">Tomorrow — 2 ({counts["2"]})</option>
          <option value="Q">Quick — Q ({counts.Q})</option>
          <option value="W">Week — W ({counts.W})</option>
        </select>
      </div>
      <p style={{ margin: "0 0 16px", fontSize: 13, color: "#5f6368" }}>
        Tasks marked "{filter}" ({TIMELINE_META[filter].label}) — sorted by rank.
      </p>
      {filteredTasks.length === 0
        ? (
          <div style={{ padding: 24, background: "white", borderRadius: 8, border: "1px solid #e0e0e0", color: "#9aa0a6", fontSize: 14, textAlign: "center" }}>
            No tasks marked "{filter}". Click the timeline box on any task to cycle (blank → Q → T → 2 → W).
          </div>
        )
        : (
          <>
            {active.map(row)}
            {done.length > 0 && (
              <>
                <div style={{ fontSize: 12, color: "#5f6368", margin: "16px 0 8px" }}>Completed ({done.length})</div>
                {done.map(row)}
              </>
            )}
          </>
        )
      }
    </div>
  );
}

// ── ByStakeholderView ─────────────────────────────────────────────────────────
function ByStakeholderView({ allTasks, lists, stakeholders, categories, onComplete, onRank, onTimeline, onStakeholder, onCategory, onUpdateTask }) {
  const [selectedAbbr, setSelectedAbbr] = useState(() => stakeholders[0]?.abbr ?? "");

  useEffect(() => {
    if (stakeholders.length === 0) {
      setSelectedAbbr("");
    } else if (!stakeholders.some((s) => s.abbr.toUpperCase() === selectedAbbr.toUpperCase())) {
      setSelectedAbbr(stakeholders[0].abbr);
    }
  }, [stakeholders, selectedAbbr]);

  const currentStakeholder = stakeholders.find((s) => s.abbr.toUpperCase() === selectedAbbr.toUpperCase());
  const filteredTasks = selectedAbbr
    ? allTasks.filter((t) => t.stakeholder?.toUpperCase() === selectedAbbr.toUpperCase())
    : [];
  const active = sortByRank(filteredTasks);
  const done = filteredTasks.filter((t) => t.completed);
  const listName = (id) => lists.find((l) => l.id === id)?.title ?? "";

  const row = (task) => (
    <div key={task.id} style={{ display: "flex", alignItems: "center", gap: 6, padding: "10px 12px", background: "white", borderRadius: 8, border: "1px solid #e0e0e0", marginBottom: 6, boxShadow: "0 1px 2px rgba(0,0,0,0.05)", opacity: task.completed ? 0.65 : 1 }}>
      <input type="checkbox" checked={task.completed} onChange={() => onComplete(task.id)}
        style={{ accentColor: "#1a73e8", flexShrink: 0, width: 15, height: 15, cursor: "pointer" }} />
      <CategoryField value={task.category} categories={categories} onChange={(c) => onCategory(task.id, c)} />
      <InlineText value={task.text} onSave={(t) => onUpdateTask(task.id, { text: t })} multiline={false}
        textStyle={task.completed ? { textDecoration: "line-through", color: "#9aa0a6" } : { color: "#202124" }} placeholder="Task" />
      <span style={{ fontSize: 11, color: "#9aa0a6", flexShrink: 0, maxWidth: 90, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{listName(task.listId)}</span>
      <StakeholderField value={task.stakeholder} stakeholders={stakeholders} onChange={(s) => onStakeholder(task.id, s)} />
      <TimelineBtn timeline={getTaskTimeline(task)} onChange={(v) => onTimeline(task.id, v)} />
      <RankField rank={task.rank} onChange={(r) => onRank(task.id, r)} />
    </div>
  );

  return (
    <div style={{ padding: "20px 24px", maxWidth: 720 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 4, flexWrap: "wrap" }}>
        <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600, color: "#202124" }}>👤 By Stakeholder</h2>
        {stakeholders.length > 0 && (
          <select
            value={selectedAbbr}
            onChange={(e) => setSelectedAbbr(e.target.value)}
            style={{
              fontSize: 13, fontWeight: 600, border: "1.5px solid #dadce0", borderRadius: 8,
              padding: "5px 10px", background: "white", color: "#202124", cursor: "pointer",
              fontFamily: "inherit", outline: "none",
            }}
          >
            {stakeholders.map((s) => {
              const cnt = allTasks.filter((t) => t.stakeholder?.toUpperCase() === s.abbr.toUpperCase() && !t.completed).length;
              return (
                <option key={s.id} value={s.abbr}>
                  {s.abbr} — {s.name} ({cnt})
                </option>
              );
            })}
          </select>
        )}
      </div>

      {stakeholders.length === 0 ? (
        <div style={{ padding: 24, marginTop: 16, background: "white", borderRadius: 8, border: "1px solid #e0e0e0", color: "#9aa0a6", fontSize: 14, textAlign: "center" }}>
          No stakeholders configured yet. Add stakeholders in the "Stakeholders" tab first.
        </div>
      ) : (
        <>
          <p style={{ margin: "0 0 16px", fontSize: 13, color: "#5f6368" }}>
            Tasks tagged to {currentStakeholder?.name} ({currentStakeholder?.abbr}) — sorted by rank.
          </p>
          {filteredTasks.length === 0 ? (
            <div style={{ padding: 24, background: "white", borderRadius: 8, border: "1px solid #e0e0e0", color: "#9aa0a6", fontSize: 14, textAlign: "center" }}>
              No tasks tagged to {currentStakeholder?.name} ({currentStakeholder?.abbr}).
            </div>
          ) : (
            <>
              {active.map(row)}
              {done.length > 0 && (
                <>
                  <div style={{ fontSize: 12, color: "#5f6368", margin: "16px 0 8px" }}>Completed ({done.length})</div>
                  {done.map(row)}
                </>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}

// ── ByCategoryView ────────────────────────────────────────────────────────────
function ByCategoryView({ allTasks, lists, stakeholders, categories, onComplete, onRank, onTimeline, onStakeholder, onCategory, onUpdateTask }) {
  const [selectedAbbr, setSelectedAbbr] = useState(() => categories[0]?.abbr ?? "");

  useEffect(() => {
    if (categories.length === 0) {
      setSelectedAbbr("");
    } else if (!categories.some((c) => c.abbr.toUpperCase() === selectedAbbr.toUpperCase())) {
      setSelectedAbbr(categories[0].abbr);
    }
  }, [categories, selectedAbbr]);

  const currentCategory = categories.find((c) => c.abbr.toUpperCase() === selectedAbbr.toUpperCase());
  const filteredTasks = selectedAbbr
    ? allTasks.filter((t) => t.category?.toUpperCase() === selectedAbbr.toUpperCase())
    : [];
  const active = sortByRank(filteredTasks);
  const done = filteredTasks.filter((t) => t.completed);
  const listName = (id) => lists.find((l) => l.id === id)?.title ?? "";

  const row = (task) => (
    <div key={task.id} style={{ display: "flex", alignItems: "center", gap: 6, padding: "10px 12px", background: "white", borderRadius: 8, border: "1px solid #e0e0e0", marginBottom: 6, boxShadow: "0 1px 2px rgba(0,0,0,0.05)", opacity: task.completed ? 0.65 : 1 }}>
      <input type="checkbox" checked={task.completed} onChange={() => onComplete(task.id)}
        style={{ accentColor: "#1a73e8", flexShrink: 0, width: 15, height: 15, cursor: "pointer" }} />
      <CategoryField value={task.category} categories={categories} onChange={(c) => onCategory(task.id, c)} />
      <InlineText value={task.text} onSave={(t) => onUpdateTask(task.id, { text: t })} multiline={false}
        textStyle={task.completed ? { textDecoration: "line-through", color: "#9aa0a6" } : { color: "#202124" }} placeholder="Task" />
      <span style={{ fontSize: 11, color: "#9aa0a6", flexShrink: 0, maxWidth: 90, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{listName(task.listId)}</span>
      <StakeholderField value={task.stakeholder} stakeholders={stakeholders} onChange={(s) => onStakeholder(task.id, s)} />
      <TimelineBtn timeline={getTaskTimeline(task)} onChange={(v) => onTimeline(task.id, v)} />
      <RankField rank={task.rank} onChange={(r) => onRank(task.id, r)} />
    </div>
  );

  return (
    <div style={{ padding: "20px 24px", maxWidth: 720 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 4, flexWrap: "wrap" }}>
        <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600, color: "#202124" }}>📂 By Category</h2>
        {categories.length > 0 && (
          <select
            value={selectedAbbr}
            onChange={(e) => setSelectedAbbr(e.target.value)}
            style={{
              fontSize: 13, fontWeight: 600, border: "1.5px solid #dadce0", borderRadius: 8,
              padding: "5px 10px", background: "white", color: "#202124", cursor: "pointer",
              fontFamily: "inherit", outline: "none",
            }}
          >
            {categories.map((c) => {
              const cnt = allTasks.filter((t) => t.category?.toUpperCase() === c.abbr.toUpperCase() && !t.completed).length;
              return (
                <option key={c.id} value={c.abbr}>
                  {c.abbr} — {c.name} ({cnt})
                </option>
              );
            })}
          </select>
        )}
      </div>

      {categories.length === 0 ? (
        <div style={{ padding: 24, marginTop: 16, background: "white", borderRadius: 8, border: "1px solid #e0e0e0", color: "#9aa0a6", fontSize: 14, textAlign: "center" }}>
          No categories configured yet. Add categories in the "Categories" tab first.
        </div>
      ) : (
        <>
          <p style={{ margin: "0 0 16px", fontSize: 13, color: "#5f6368" }}>
            Tasks tagged to {currentCategory?.name} ({currentCategory?.abbr}) — sorted by rank.
          </p>
          {filteredTasks.length === 0 ? (
            <div style={{ padding: 24, background: "white", borderRadius: 8, border: "1px solid #e0e0e0", color: "#9aa0a6", fontSize: 14, textAlign: "center" }}>
              No tasks tagged to {currentCategory?.name} ({currentCategory?.abbr}).
            </div>
          ) : (
            <>
              {active.map(row)}
              {done.length > 0 && (
                <>
                  <div style={{ fontSize: 12, color: "#5f6368", margin: "16px 0 8px" }}>Completed ({done.length})</div>
                  {done.map(row)}
                </>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}

// ── TagDefinitionManagerView (shared for Stakeholders & Categories) ───────────
function TagDefinitionManagerView({
  title,
  icon,
  description,
  singularLabel,
  placeholderName,
  placeholderAbbr,
  abbrLength,
  badgeColors,
  items,
  tasks,
  taskFieldKey,
  onAdd,
  onUpdate,
  onDelete,
  onReorder,
}) {
  const [name, setName] = useState("");
  const [abbr, setAbbr] = useState("");
  const [error, setError] = useState("");
  const dragRef = useRef({});
  const [draggingId, setDraggingId] = useState(null);
  const [dragOverId, setDragOverId] = useState(null);

  const handleAdd = (e) => {
    e.preventDefault();
    setError("");
    const cleanName = name.trim();
    const cleanAbbr = abbr.trim().toUpperCase();
    if (!cleanName) {
      setError(`Please enter a ${singularLabel.toLowerCase()} name.`);
      return;
    }
    const regex = abbrLength === 1 ? /^[A-Z0-9]{1}$/ : /^[A-Z0-9]{2}$/;
    if (!regex.test(cleanAbbr)) {
      setError(`Abbreviation must be exactly ${abbrLength} ${abbrLength === 1 ? "letter or digit" : "letters or digits"}.`);
      return;
    }
    if (items.some((item) => item.abbr.toUpperCase() === cleanAbbr)) {
      setError(`Abbreviation "${cleanAbbr}" is already in use.`);
      return;
    }
    onAdd(cleanName, cleanAbbr);
    setName("");
    setAbbr("");
  };

  const handleDragStart = (e, id) => {
    e.dataTransfer.setData("itemId", id);
    dragRef.current = { id };
    setDraggingId(id);
  };

  const handleDragOver = (e, id) => {
    e.preventDefault();
    if (dragRef.current.id && dragRef.current.id !== id) {
      setDragOverId(id);
    }
  };

  const handleDrop = (e, targetId) => {
    e.preventDefault();
    const sourceId = dragRef.current.id;
    setDraggingId(null);
    setDragOverId(null);
    dragRef.current = {};
    if (!sourceId || sourceId === targetId) return;
    onReorder(sourceId, targetId);
  };

  const handleDragEnd = () => {
    setDraggingId(null);
    setDragOverId(null);
    dragRef.current = {};
  };

  return (
    <div style={{ padding: "20px 24px", maxWidth: 620 }}>
      <h2 style={{ margin: "0 0 4px", fontSize: 18, fontWeight: 600, color: "#202124" }}>{icon} {title}</h2>
      <p style={{ margin: "0 0 16px", fontSize: 13, color: "#5f6368" }}>{description} Drag rows to reorder.</p>

      <form onSubmit={handleAdd} style={{ display: "flex", gap: 8, marginBottom: 14, background: "white", padding: 12, borderRadius: 8, border: "1px solid #e0e0e0", boxShadow: "0 1px 2px rgba(0,0,0,0.05)" }}>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={placeholderName}
          style={{ flex: 1, padding: "7px 10px", border: "1.5px solid #dadce0", borderRadius: 6, fontSize: 13, outline: "none", fontFamily: "inherit", minWidth: 0 }}
        />
        <input
          value={abbr}
          maxLength={abbrLength}
          onChange={(e) => setAbbr(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))}
          placeholder={placeholderAbbr}
          style={{ width: 88, padding: "7px 8px", border: "1.5px solid #dadce0", borderRadius: 6, fontSize: 13, fontWeight: 700, textAlign: "center", outline: "none", fontFamily: "inherit", textTransform: "uppercase" }}
        />
        <button
          type="submit"
          style={{ background: "#1a73e8", color: "white", border: "none", borderRadius: 6, padding: "7px 14px", fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", flexShrink: 0 }}
        >
          Add
        </button>
      </form>

      {error && (
        <div style={{ background: "#fce8e6", color: "#c5221f", borderRadius: 6, padding: "8px 12px", fontSize: 12, marginBottom: 14 }}>
          {error}
        </div>
      )}

      {items.length === 0 ? (
        <div style={{ padding: 24, background: "white", borderRadius: 8, border: "1px solid #e0e0e0", color: "#9aa0a6", fontSize: 14, textAlign: "center" }}>
          No {title.toLowerCase()} added yet.
        </div>
      ) : (
        items.map((item) => {
          const assignedCount = tasks.filter((t) => t[taskFieldKey]?.toUpperCase() === item.abbr.toUpperCase() && !t.completed).length;
          const isDragging = draggingId === item.id;
          const isOver = dragOverId === item.id;
          return (
            <div
              key={item.id}
              draggable
              onDragStart={(e) => handleDragStart(e, item.id)}
              onDragOver={(e) => handleDragOver(e, item.id)}
              onDragLeave={() => { if (dragOverId === item.id) setDragOverId(null); }}
              onDrop={(e) => handleDrop(e, item.id)}
              onDragEnd={handleDragEnd}
              style={{
                display: "flex", alignItems: "center", gap: 10, padding: "10px 12px",
                background: isDragging ? "#e8f0fe" : "white",
                borderRadius: 8,
                border: isOver ? "1.5px solid #1a73e8" : "1px solid #e0e0e0",
                marginBottom: 6, boxShadow: "0 1px 2px rgba(0,0,0,0.05)",
                cursor: "grab", opacity: isDragging ? 0.75 : 1,
              }}
            >
              <span style={{ color: "#bdbdbd", fontSize: 13, flexShrink: 0, userSelect: "none" }} title="Drag to reorder">⠿</span>
              <span style={{
                minWidth: 34, textAlign: "center", fontSize: 11, fontWeight: 700,
                background: badgeColors.bg, color: badgeColors.text, border: `1.5px solid ${badgeColors.border}`,
                borderRadius: 4, padding: "2px 6px", flexShrink: 0,
              }}>
                {item.abbr}
              </span>
              <InlineText
                value={item.name}
                onSave={(newName) => onUpdate(item.id, { name: newName })}
                textStyle={{ fontWeight: 500, color: "#202124" }}
                placeholder={`${singularLabel} name`}
              />
              <span style={{ fontSize: 11, color: "#9aa0a6", flexShrink: 0 }}>
                {assignedCount} active {assignedCount === 1 ? "task" : "tasks"}
              </span>
              <button
                onClick={() => onDelete(item.id)}
                title={`Delete ${singularLabel.toLowerCase()} (clears from tasks)`}
                style={{ background: "none", border: "none", cursor: "pointer", color: "#bdbdbd", fontSize: 17, padding: "0 4px", lineHeight: 1, flexShrink: 0 }}
              >
                ×
              </button>
            </div>
          );
        })
      )}
    </div>
  );
}

// ── NavItem ───────────────────────────────────────────────────────────────────
function NavItem({ label, icon, count, active, onClick }) {
  return (
    <div onClick={onClick} style={{ display: "flex", alignItems: "center", gap: 10, padding: "7px 12px", borderRadius: 24, cursor: "pointer", marginBottom: 2, background: active ? "#e8f0fe" : "transparent", color: active ? "#1a73e8" : "#202124", fontWeight: active ? 600 : 400, fontSize: 14, userSelect: "none" }}>
      {icon && <span style={{ color: "#9aa0a6", fontSize: 12 }}>{icon}</span>}
      <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
      {count != null && <span style={{ fontSize: 11, color: "#9aa0a6" }}>{count}</span>}
    </div>
  );
}

// ── TaskApp (shown after successful login) ────────────────────────────────────
function TaskApp({ user }) {
  const cachedInitial = loadCachedData();
  const [data, setData] = useState(cachedInitial);
  const [activeView, setActiveView] = useState("__all__");
  const [syncStatus, setSyncStatus] = useState(navigator.onLine ? "connecting" : "offline");
  const [ready, setReady] = useState(Boolean(cachedInitial));
  const [sidebarOpen, setSidebarOpen] = useState(true);

  const saveTimer = useRef(null);
  const taskDragRef = useRef({});
  const [draggingTaskId, setDraggingTaskId] = useState(null);
  const listDragRef = useRef({});
  const [draggingListId, setDraggingListId] = useState(null);

  // Merge queued offline edits with remote Firebase data whenever connection returns
  const flushPending = useCallback(async () => {
    if (!isPendingSync() || !navigator.onLine) return;
    const cached = loadCachedData();
    if (!cached) return;
    setSyncStatus("saving");
    const { ok, merged } = await mergeAndSaveData(cached);
    if (ok && merged) {
      setData(merged);
    }
    setSyncStatus(ok ? "synced" : "offline");
  }, []);

  useEffect(() => {
    // 1. Listen to Firebase Realtime Database updates
    const unsubData = onValue(
      DATA_REF,
      (snapshot) => {
        // Merge instead of blindly overwriting when offline edits are pending
        if (isPendingSync()) {
          flushPending();
          return;
        }
        const val = snapshot.val();
        if (val) {
          setData(val);
          saveCachedData(val);
        } else {
          const defaults = makeDefault();
          setData(defaults);
          saveCachedData(defaults);
          if (navigator.onLine) set(DATA_REF, defaults);
        }
        setReady(true);
        setSyncStatus(navigator.onLine ? "synced" : "offline");
      },
      (error) => {
        console.error("Firebase error", error);
        const fallback = loadCachedData() ?? makeDefault();
        setData(fallback);
        setReady(true);
        setSyncStatus(navigator.onLine ? "error" : "offline");
      }
    );

    // 2. Track Firebase connection state
    const unsubConn = onValue(CONNECTED_REF, (snap) => {
      if (snap.val() === true) {
        if (isPendingSync()) flushPending();
        else setSyncStatus("synced");
      } else {
        setSyncStatus("offline");
      }
    });

    // 3. Track browser online/offline events
    const handleOnline = () => flushPending();
    const handleOffline = () => setSyncStatus("offline");
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    return () => {
      unsubData();
      unsubConn();
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, [flushPending]);

  const persist = useCallback((d) => {
    // Always write to localStorage immediately so offline reloads keep changes
    saveCachedData(d);
    clearTimeout(saveTimer.current);

    if (!navigator.onLine) {
      setPendingSync(true);
      setSyncStatus("offline");
      return;
    }

    setSyncStatus("saving");
    saveTimer.current = setTimeout(async () => {
      const { ok, merged } = await mergeAndSaveData(d);
      if (ok && merged) {
        setData(merged);
      }
      setSyncStatus(ok ? "synced" : "offline");
    }, 400);
  }, []);

  const update = useCallback((fn) => {
    setData((prev) => { const next = fn(prev); persist(next); return next; });
  }, [persist]);

  if (!ready) return (
    <div style={{ display: "flex", height: "100vh", alignItems: "center", justifyContent: "center", fontFamily: "Google Sans, Roboto, sans-serif", color: "#5f6368", flexDirection: "column", gap: 12 }}>
      <div style={{ fontSize: 28 }}>✓</div>
      <div style={{ fontSize: 15 }}>Loading your tasks…</div>
    </div>
  );

  // Firebase drops empty arrays, so guard against missing fields
  const lists = data.lists ?? [];
  const tasks = data.tasks ?? [];
  const listOrder = data.listOrder ?? [];
  const stakeholders = data.stakeholders ?? [];
  const categories = data.categories ?? [];
  const orderedLists = listOrder.map((id) => lists.find((l) => l.id === id)).filter(Boolean);

  const addList = () => {
    const id = uid();
    update((d) => ({
      ...d,
      lists: [...(d.lists ?? []), { id, title: "New List", sort: "manual", updatedAt: now() }],
      listOrder: [...(d.listOrder ?? []), id],
    }));
    setActiveView(id);
  };
  const deleteList = (listId) => {
    update((d) => {
      const removedIds = (d.tasks ?? []).filter((t) => t.listId === listId).map((t) => t.id);
      recordDeletedIds([listId, ...removedIds]);
      let ts = [...(d.tasks ?? [])];
      removedIds.forEach((tid) => { ts = clearAndCompactRank(ts, tid); });
      return { ...d, lists: (d.lists ?? []).filter((l) => l.id !== listId), tasks: ts.filter((t) => t.listId !== listId), listOrder: (d.listOrder ?? []).filter((id) => id !== listId) };
    });
    if (activeView === listId) setActiveView("__all__");
  };
  const renameList = (listId, title) =>
    update((d) => ({ ...d, lists: (d.lists ?? []).map((l) => l.id === listId ? { ...l, title, updatedAt: now() } : l) }));
  const sortList = (listId, sort) =>
    update((d) => ({ ...d, lists: (d.lists ?? []).map((l) => l.id === listId ? { ...l, sort, updatedAt: now() } : l) }));

  const addTask = (listId, text, timeline = null, stakeholder = null, category = null) =>
    update((d) => ({
      ...d,
      tasks: [...(d.tasks ?? []), { id: uid(), listId, text, rank: null, timeline: timeline ?? null, stakeholder: stakeholder ?? null, category: category ?? null, completed: false, updatedAt: now() }],
    }));
  const updateTask = (taskId, patch) =>
    update((d) => ({ ...d, tasks: (d.tasks ?? []).map((t) => t.id === taskId ? { ...t, ...patch, updatedAt: now() } : t) }));
  const deleteTask = (taskId) => {
    recordDeletedIds([taskId]);
    update((d) => ({ ...d, tasks: clearAndCompactRank(d.tasks ?? [], taskId).filter((t) => t.id !== taskId) }));
  };
  const completeTask = (taskId) => update((d) => {
    const task = (d.tasks ?? []).find((t) => t.id === taskId);
    if (!task) return d;
    const tsNow = now();
    if (!task.completed) {
      const ts = clearAndCompactRank(d.tasks ?? [], taskId).map((t) => t.id === taskId ? { ...t, completed: true, updatedAt: tsNow } : t);
      return { ...d, tasks: ts };
    }
    return { ...d, tasks: (d.tasks ?? []).map((t) => t.id === taskId ? { ...t, completed: false, updatedAt: tsNow } : t) };
  });
  const changeRank = (taskId, r) => update((d) => ({ ...d, tasks: applySmartRank(d.tasks ?? [], taskId, r) }));
  const changeTimeline = (taskId, v) =>
    update((d) => ({
      ...d,
      tasks: (d.tasks ?? []).map((t) =>
        t.id === taskId
          ? { ...t, timeline: v === "Q" || v === "T" || v === "2" || v === "W" ? v : null, today: null, updatedAt: now() }
          : t
      ),
    }));
  const changeStakeholder = (taskId, s) =>
    update((d) => ({
      ...d,
      tasks: (d.tasks ?? []).map((t) => (t.id === taskId ? { ...t, stakeholder: s ?? null, updatedAt: now() } : t)),
    }));
  const changeCategory = (taskId, c) =>
    update((d) => ({
      ...d,
      tasks: (d.tasks ?? []).map((t) => (t.id === taskId ? { ...t, category: c ?? null, updatedAt: now() } : t)),
    }));

  // Stakeholder CRUD & Reorder
  const addStakeholder = (name, abbr) =>
    update((d) => ({
      ...d,
      stakeholders: [...(d.stakeholders ?? []), { id: uid(), name, abbr: abbr.toUpperCase(), updatedAt: now() }],
    }));
  const updateStakeholder = (id, patch) =>
    update((d) => ({
      ...d,
      stakeholders: (d.stakeholders ?? []).map((s) => (s.id === id ? { ...s, ...patch, updatedAt: now() } : s)),
    }));
  const deleteStakeholder = (id) => {
    recordDeletedIds([id]);
    update((d) => {
      const target = (d.stakeholders ?? []).find((s) => s.id === id);
      const removedAbbr = target?.abbr?.toUpperCase();
      const tsNow = now();
      return {
        ...d,
        stakeholders: (d.stakeholders ?? []).filter((s) => s.id !== id),
        tasks: (d.tasks ?? []).map((t) =>
          t.stakeholder?.toUpperCase() === removedAbbr ? { ...t, stakeholder: null, updatedAt: tsNow } : t
        ),
      };
    });
  };
  const reorderStakeholders = (fromId, toId) =>
    update((d) => {
      const arr = [...(d.stakeholders ?? [])];
      const fi = arr.findIndex((s) => s.id === fromId);
      const ti = arr.findIndex((s) => s.id === toId);
      if (fi < 0 || ti < 0) return d;
      const [moved] = arr.splice(fi, 1);
      arr.splice(ti, 0, moved);
      return { ...d, stakeholders: arr.map((s) => ({ ...s, updatedAt: now() })) };
    });

  // Category CRUD & Reorder
  const addCategory = (name, abbr) =>
    update((d) => ({
      ...d,
      categories: [...(d.categories ?? []), { id: uid(), name, abbr: abbr.toUpperCase(), updatedAt: now() }],
    }));
  const updateCategory = (id, patch) =>
    update((d) => ({
      ...d,
      categories: (d.categories ?? []).map((c) => (c.id === id ? { ...c, ...patch, updatedAt: now() } : c)),
    }));
  const deleteCategory = (id) => {
    recordDeletedIds([id]);
    update((d) => {
      const target = (d.categories ?? []).find((c) => c.id === id);
      const removedAbbr = target?.abbr?.toUpperCase();
      const tsNow = now();
      return {
        ...d,
        categories: (d.categories ?? []).filter((c) => c.id !== id),
        tasks: (d.tasks ?? []).map((t) =>
          t.category?.toUpperCase() === removedAbbr ? { ...t, category: null, updatedAt: tsNow } : t
        ),
      };
    });
  };
  const reorderCategories = (fromId, toId) =>
    update((d) => {
      const arr = [...(d.categories ?? [])];
      const fi = arr.findIndex((c) => c.id === fromId);
      const ti = arr.findIndex((c) => c.id === toId);
      if (fi < 0 || ti < 0) return d;
      const [moved] = arr.splice(fi, 1);
      arr.splice(ti, 0, moved);
      return { ...d, categories: arr.map((c) => ({ ...c, updatedAt: now() })) };
    });

  const onTaskDragStart = (taskId) => { taskDragRef.current = { taskId }; setDraggingTaskId(taskId); };
  const onTaskDragEnd = () => { setDraggingTaskId(null); taskDragRef.current = {}; };
  const onTaskDragOver = (overTaskId, toListId) => { taskDragRef.current.overTaskId = overTaskId; taskDragRef.current.toListId = toListId; };
  const onTaskDrop = (overTaskId, toListId) => {
    const { taskId } = taskDragRef.current;
    if (!taskId || taskId === overTaskId) { onTaskDragEnd(); return; }
    update((d) => {
      let ts = [...(d.tasks ?? [])];
      const fi = ts.findIndex((t) => t.id === taskId);
      const ti = ts.findIndex((t) => t.id === overTaskId);
      if (fi < 0 || ti < 0) return d;
      const [moved] = ts.splice(fi, 1);
      ts.splice(ti, 0, { ...moved, listId: toListId, updatedAt: now() });
      return { ...d, tasks: ts };
    });
    onTaskDragEnd();
  };

  const onListDragStart = (listId) => { listDragRef.current = { listId }; setDraggingListId(listId); };
  const onListDragEnd = () => { setDraggingListId(null); listDragRef.current = {}; };
  const onListDragOver = (overListId) => { listDragRef.current.overListId = overListId; };
  const onListDrop = (toListId) => {
    const { listId } = listDragRef.current;
    if (!listId || listId === toListId) { onListDragEnd(); return; }
    update((d) => {
      const order = [...(d.listOrder ?? [])];
      const fi = order.indexOf(listId), ti = order.indexOf(toListId);
      if (fi < 0 || ti < 0) return d;
      order.splice(fi, 1); order.splice(ti, 0, listId);
      return { ...d, listOrder: order };
    });
    onListDragEnd();
  };

  const timelineCount = tasks.filter((t) => getTaskTimeline(t) !== null && !t.completed).length;

  const visibleLists = activeView === "__all__" ? orderedLists : orderedLists.filter((l) => l.id === activeView);
  const sharedProps = {
    stakeholders,
    categories,
    onUpdateTask: updateTask, onDeleteTask: deleteTask, onCompleteTask: completeTask,
    onRank: changeRank, onTimeline: changeTimeline, onStakeholder: changeStakeholder, onCategory: changeCategory,
    onTaskDragStart, onTaskDragEnd, onTaskDragOver, onTaskDrop,
    onListDragStart, onListDragEnd, onListDragOver, onListDrop, draggingTaskId,
  };

  return (
    <div style={{ display: "flex", height: "100vh", fontFamily: "'Google Sans', Roboto, Arial, sans-serif", background: "#f8f9fa", overflow: "hidden" }}>

      {/* Collapsible Sidebar */}
      <aside style={{ width: sidebarOpen ? 220 : 0, minWidth: sidebarOpen ? 220 : 0, background: "white", borderRight: sidebarOpen ? "1px solid #e0e0e0" : "none", display: "flex", flexDirection: "column", overflow: "hidden", flexShrink: 0, transition: "width 0.25s ease, min-width 0.25s ease" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "14px 14px 10px", minWidth: 220 }}>
          <span style={{ fontSize: 22 }}>✓</span>
          <span style={{ fontSize: 16, fontWeight: 600, color: "#202124", flex: 1 }}>Tasks</span>
          <SyncDot status={syncStatus} />
        </div>
        <nav style={{ flex: 1, overflowY: "auto", padding: "0 8px", minWidth: 220 }}>
          <NavItem label="⊞ Board View" active={activeView === "__all__"} onClick={() => setActiveView("__all__")} />
          <NavItem label="⏱️ Timeline" count={timelineCount} active={activeView === "__timeline__"} onClick={() => setActiveView("__timeline__")} />
          <NavItem label="⭐ Focus Summary" active={activeView === "__summary__"} onClick={() => setActiveView("__summary__")} />
          <NavItem label="👤 By Stakeholder" active={activeView === "__by_stakeholder__"} onClick={() => setActiveView("__by_stakeholder__")} />
          <NavItem label="📂 By Category" active={activeView === "__by_category__"} onClick={() => setActiveView("__by_category__")} />
          <NavItem label="👥 Stakeholders" count={stakeholders.length} active={activeView === "__stakeholders__"} onClick={() => setActiveView("__stakeholders__")} />
          <NavItem label="🏷️ Categories" count={categories.length} active={activeView === "__categories__"} onClick={() => setActiveView("__categories__")} />
          <div style={{ borderTop: "1px solid #f1f3f4", margin: "6px 0" }} />
          <div style={{ fontSize: 11, color: "#9aa0a6", padding: "0 12px 4px", textTransform: "uppercase", letterSpacing: "0.06em" }}>My Lists</div>
          {orderedLists.map((list) => (
            <NavItem key={list.id} label={list.title} icon="☰"
              count={tasks.filter((t) => t.listId === list.id && !t.completed).length}
              active={activeView === list.id} onClick={() => setActiveView(list.id)} />
          ))}
        </nav>
        <div style={{ padding: "8px 10px", borderTop: "1px solid #f1f3f4", minWidth: 220 }}>
          <button onClick={addList} style={{ width: "100%", padding: "7px 10px", borderRadius: 24, border: "none", background: "transparent", cursor: "pointer", textAlign: "left", fontSize: 14, color: "#1a73e8", display: "flex", alignItems: "center", gap: 8, fontFamily: "inherit" }}>
            <span style={{ fontSize: 18, lineHeight: 1 }}>+</span> New list
          </button>
        </div>
      </aside>

      {/* Main */}
      <div style={{ flex: 1, overflow: "hidden", display: "flex", flexDirection: "column", minWidth: 0 }}>

        {/* Top bar */}
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", background: "white", borderBottom: "1px solid #e0e0e0", flexShrink: 0 }}>
          <button onClick={() => setSidebarOpen((o) => !o)}
            style={{ background: "none", border: "none", cursor: "pointer", padding: "4px 6px", borderRadius: 6, display: "flex", flexDirection: "column", gap: 3, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
            <span style={{ display: "block", width: 18, height: 2, background: "#5f6368", borderRadius: 2 }} />
            <span style={{ display: "block", width: 18, height: 2, background: "#5f6368", borderRadius: 2 }} />
            <span style={{ display: "block", width: 18, height: 2, background: "#5f6368", borderRadius: 2 }} />
          </button>
          <span style={{ fontSize: 15, fontWeight: 600, color: "#202124", flex: 1 }}>
            {activeView === "__all__" ? "⊞ Board View"
              : activeView === "__timeline__" ? "⏱️ Timeline"
              : activeView === "__summary__" ? "⭐ Focus Summary"
              : activeView === "__by_stakeholder__" ? "👤 By Stakeholder"
              : activeView === "__by_category__" ? "📂 By Category"
              : activeView === "__stakeholders__" ? "👥 Stakeholders"
              : activeView === "__categories__" ? "🏷️ Categories"
              : orderedLists.find((l) => l.id === activeView)?.title ?? "Tasks"}
          </span>
          {!sidebarOpen && <SyncDot status={syncStatus} />}
          {/* Signed-in user + sign out */}
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
            <span style={{ fontSize: 12, color: "#5f6368", maxWidth: 140, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{user.email}</span>
            <button onClick={() => signOut(auth)}
              style={{ fontSize: 12, color: "#5f6368", background: "none", border: "1px solid #dadce0", borderRadius: 6, padding: "4px 10px", cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap" }}>
              Sign out
            </button>
          </div>
        </div>

        <main style={{ flex: 1, overflow: "hidden", display: "flex", flexDirection: "column" }}>
          {activeView === "__timeline__" ? (
            <div style={{ flex: 1, overflowY: "auto" }}>
              <TimelineView
                allTasks={tasks} lists={lists} stakeholders={stakeholders} categories={categories}
                onComplete={completeTask} onRank={changeRank}
                onTimeline={changeTimeline} onStakeholder={changeStakeholder} onCategory={changeCategory}
                onUpdateTask={updateTask}
              />
            </div>
          ) : activeView === "__summary__" ? (
            <div style={{ flex: 1, overflowY: "auto" }}>
              <SummaryView
                allTasks={tasks} stakeholders={stakeholders} categories={categories}
                onComplete={completeTask} onRank={changeRank}
                onTimeline={changeTimeline} onStakeholder={changeStakeholder} onCategory={changeCategory}
                onUpdateTask={updateTask}
              />
            </div>
          ) : activeView === "__by_stakeholder__" ? (
            <div style={{ flex: 1, overflowY: "auto" }}>
              <ByStakeholderView
                allTasks={tasks} lists={lists} stakeholders={stakeholders} categories={categories}
                onComplete={completeTask} onRank={changeRank}
                onTimeline={changeTimeline} onStakeholder={changeStakeholder} onCategory={changeCategory}
                onUpdateTask={updateTask}
              />
            </div>
          ) : activeView === "__by_category__" ? (
            <div style={{ flex: 1, overflowY: "auto" }}>
              <ByCategoryView
                allTasks={tasks} lists={lists} stakeholders={stakeholders} categories={categories}
                onComplete={completeTask} onRank={changeRank}
                onTimeline={changeTimeline} onStakeholder={changeStakeholder} onCategory={changeCategory}
                onUpdateTask={updateTask}
              />
            </div>
          ) : activeView === "__stakeholders__" ? (
            <div style={{ flex: 1, overflowY: "auto" }}>
              <TagDefinitionManagerView
                title="Stakeholders"
                icon="👥"
                description="Manage stakeholders and their 2-letter abbreviations. Only these abbreviations can be assigned to tasks."
                singularLabel="Stakeholder"
                placeholderName="Stakeholder name (e.g., John Doe)"
                placeholderAbbr="2-ltr (JD)"
                abbrLength={2}
                badgeColors={{ bg: "#e3f2fd", text: "#1565c0", border: "#90caf9" }}
                items={stakeholders}
                tasks={tasks}
                taskFieldKey="stakeholder"
                onAdd={addStakeholder}
                onUpdate={updateStakeholder}
                onDelete={deleteStakeholder}
                onReorder={reorderStakeholders}
              />
            </div>
          ) : activeView === "__categories__" ? (
            <div style={{ flex: 1, overflowY: "auto" }}>
              <TagDefinitionManagerView
                title="Categories"
                icon="🏷️"
                description="Manage categories and their 1-letter abbreviations. Only these abbreviations can be assigned to tasks."
                singularLabel="Category"
                placeholderName="Category name (e.g., Work)"
                placeholderAbbr="1-ltr (W)"
                abbrLength={1}
                badgeColors={{ bg: "#e8f5e9", text: "#2e7d32", border: "#a5d6a7" }}
                items={categories}
                tasks={tasks}
                taskFieldKey="category"
                onAdd={addCategory}
                onUpdate={updateCategory}
                onDelete={deleteCategory}
                onReorder={reorderCategories}
              />
            </div>
          ) : (
            <div style={{ flex: 1, overflowX: "auto", overflowY: "hidden", padding: 16, display: "flex", gap: 14, alignItems: "flex-start" }}>
              {visibleLists.map((list) => (
                <ListCard key={list.id} list={list} tasks={tasks.filter((t) => t.listId === list.id)}
                  isListDragging={draggingListId === list.id}
                  onAddTask={addTask} onDeleteList={deleteList} onRenameList={renameList} onSortChange={sortList}
                  {...sharedProps} />
              ))}
              <button onClick={addList} style={{ flexShrink: 0, height: 48, padding: "0 18px", border: "2px dashed #dadce0", borderRadius: 8, background: "transparent", color: "#5f6368", cursor: "pointer", fontSize: 13, fontFamily: "inherit", display: "flex", alignItems: "center", gap: 6, whiteSpace: "nowrap", alignSelf: "flex-start" }}>
                + New list
              </button>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}

// ── Root — Auth Gate ──────────────────────────────────────────────────────────
export default function App() {
  const [user, setUser] = useState(() => {
    try {
      const cached = localStorage.getItem(USER_KEY);
      return cached ? JSON.parse(cached) : undefined;
    } catch {
      return undefined;
    }
  });

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => {
      if (u) {
        const info = { uid: u.uid, email: u.email };
        localStorage.setItem(USER_KEY, JSON.stringify(info));
        setUser(info);
      } else if (navigator.onLine) {
        localStorage.removeItem(USER_KEY);
        setUser(null);
      }
    });
    return () => unsub();
  }, []);

  if (user === undefined) return (
    <div style={{ display: "flex", height: "100vh", alignItems: "center", justifyContent: "center", fontFamily: "Google Sans, Roboto, sans-serif", color: "#5f6368", flexDirection: "column", gap: 12 }}>
      <div style={{ fontSize: 28 }}>✓</div>
      <div style={{ fontSize: 15 }}>Loading…</div>
    </div>
  );

  return user ? <TaskApp user={user} /> : <LoginScreen />;
}
