/* ═══════════════════════════════════════════════════════════
   HOSPITALITY ANALYTICS — app.js
═══════════════════════════════════════════════════════════ */

const UI_SERVER = "";   // Relative — works whether served from localhost or Cloud Run

/* ── App State ──────────────────────────────────────────── */
const state = {
  running: false,
  noAi: false,
  activeTab: "analysis",

  // Filter selections
  selectedBiz: new Set(),
  selectedExp: new Set(),
  selectedFY:  new Set(),
  selectedAudience: new Set(),
  dateFrom: "",
  dateTo:   "",

  // Loaded filter options
  bizOptions: [],
  expOptions: [],       // all experience names
  fyOptions:  [],       // fiscal year values e.g. ['FY 22', 'FY 23', ...]
  audienceOptions: [],  // [{value, label}] from customer_audiences table
  bizExpMap: {},        // {biz_name: [exp_name, ...]} — used for cross-filtering
  fields: {},           // field name mappings from server

  // Last run results
  lastKpi:    null,
  lastBizRows: [],
  lastExpRows: [],
  lastFyRows:  [],
  lastGeoRows: [],
  lastReservationData: null,
  lastClvData: null,
  lastRunFiltersHash: null,   // hash of filters at last Run Analysis — detects stale data

  // Tab period selections (persist across re-renders)
  reservationFY:  "all",   // "all" | fiscal year string
  spendTime:      "all",  // "all" | "12m"
  spendBrand:     "brand", // "brand" | "allbrands"
};

/* ── Utilities ──────────────────────────────────────────── */
function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtNum(v, decimals = 0) {
  if (v == null || v === "" || isNaN(Number(v))) return "—";
  return Number(v).toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function fmtCurrency(v, decimals = 0) {
  if (v == null || v === "" || isNaN(Number(v))) return "—";
  return "$" + Number(v).toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function fmtCurrencyShort(v) {
  if (v == null || v === "" || isNaN(Number(v))) return "—";
  const n = Number(v);
  if (Math.abs(n) >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
  if (Math.abs(n) >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (Math.abs(n) >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  return "$" + n.toFixed(0);
}

function fmtPct(num, denom) {
  if (!denom || !num) return "—";
  return ((Number(num) / Number(denom)) * 100).toFixed(1) + "%";
}

/* Simple markdown → HTML (headers, bold, italic, lists, code) */
function renderMarkdown(md) {
  if (!md) return "";
  return md
    .replace(/^### (.+)$/gm,    "<h3>$1</h3>")
    .replace(/^## (.+)$/gm,     "<h2>$1</h2>")
    .replace(/^# (.+)$/gm,      "<h1>$1</h1>")
    .replace(/\*\*(.+?)\*\*/g,  "<strong>$1</strong>")
    .replace(/__(.+?)__/g,      "<strong>$1</strong>")
    .replace(/\*(.+?)\*/g,      "<em>$1</em>")
    .replace(/_(.+?)_/g,        "<em>$1</em>")
    .replace(/`(.+?)`/g,        "<code>$1</code>")
    .replace(/^\s*[-*] (.+)$/gm,"<li>$1</li>")
    .replace(/(<li>.*<\/li>)/gs, "<ul>$1</ul>")
    .replace(/\n\n/g, "</p><p>")
    .replace(/^(?!<[hul])/gm,   "")
    .replace(/<\/p><p>/g, "</p>\n<p>")
    || `<p>${md}</p>`;
}

/* ═══════════════════════════════════════════════════════════
   INITIALISATION
═══════════════════════════════════════════════════════════ */
async function init() {
  // Switch to first tab
  switchTab("analysis");
  // Load filter options from server
  await loadFilterOptions();
}

async function loadFilterOptions() {
  document.getElementById("filterLoading").style.display = "flex";
  document.getElementById("filterForm").style.display   = "none";
  document.getElementById("filterError").style.display  = "none";

  try {
    const res  = await fetch(`${UI_SERVER}/api/filter-options`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();

    state.bizOptions = data.business_names   || [];
    state.expOptions = data.experience_names  || [];
    state.fyOptions  = data.fiscal_years      || [];
    state.audienceOptions = (data.audience_options || []);
    state.bizExpMap  = data.biz_exp_map       || {};
    state.fields     = data.fields            || {};

    renderCheckboxList("biz", state.bizOptions, state.selectedBiz);
    renderCheckboxList("exp", availableExpOptions(), state.selectedExp);
    renderCheckboxList("fy",  state.fyOptions, state.selectedFY);
    renderAudienceList();

    // Hide experience section if no options
    if (state.expOptions.length === 0) {
      const sec = document.getElementById("expSection");
      if (sec) sec.style.display = "none";
    }

    // Hide fiscal year section if no options
    if (state.fyOptions.length === 0) {
      const sec = document.getElementById("fySection");
      if (sec) sec.style.display = "none";
    }

    // Hide audience section if table not present / empty — intentionally NOT hidden
    // so users can see it exists; renderAudienceList shows a not-configured message.
    renderAudienceList();

    document.getElementById("filterLoading").style.display = "none";
    document.getElementById("filterForm").style.display   = "flex";
    document.getElementById("filterForm").style.flexDirection = "column";

    // Enable run button
    document.getElementById("runBtn").disabled = false;

    setStatus("connected", `${state.bizOptions.length} businesses loaded`);
  } catch (err) {
    console.error("[loadFilterOptions]", err);
    document.getElementById("filterLoading").style.display  = "none";
    document.getElementById("filterError").style.display    = "flex";
    document.getElementById("filterErrorMsg").textContent   = err.message;
    setStatus("", "Connection error");
  }
}

/* ═══════════════════════════════════════════════════════════
   FILTER UI
═══════════════════════════════════════════════════════════ */
function renderCheckboxList(type, options, selectedSet, filter = "") {
  const listEl = document.getElementById(`${type}List`);
  if (!listEl) return;
  listEl.innerHTML = "";

  const filtered = filter
    ? options.filter(o => o.toLowerCase().includes(filter.toLowerCase()))
    : options;

  if (filtered.length === 0) {
    listEl.innerHTML = `<div style="padding:10px;font-size:12px;color:var(--muted)">No matches</div>`;
    return;
  }

  filtered.forEach(opt => {
    const checked = selectedSet.has(opt);
    const item = document.createElement("div");
    item.className = `checkbox-item${checked ? " checked" : ""}`;
    const id = `chk_${type}_${btoa(unescape(encodeURIComponent(opt))).replace(/[^a-z0-9]/gi,"").slice(0,20)}`;
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.id   = id;
    cb.checked = checked;
    cb.addEventListener("change", () => onCheckboxChange(type, opt, cb.checked));
    const lbl = document.createElement("label");
    lbl.htmlFor = id;
    lbl.textContent = opt;
    item.appendChild(cb);
    item.appendChild(lbl);
    listEl.appendChild(item);
  });

  updateFilterCount(type);
}

/* Returns experience options available given the current business selection.
   If no businesses are selected, all experiences are available. */
function availableExpOptions() {
  if (state.selectedBiz.size === 0) return state.expOptions;
  const available = new Set();
  state.selectedBiz.forEach(biz => {
    (state.bizExpMap[biz] || []).forEach(exp => available.add(exp));
  });
  return state.expOptions.filter(e => available.has(e));
}

function onCheckboxChange(type, value, checked) {
  const set = type === "biz" ? state.selectedBiz
            : type === "exp" ? state.selectedExp
            : state.selectedFY;
  if (checked) set.add(value);
  else         set.delete(value);
  updateFilterCount(type);
  updateClearBtn(type);

  // Re-render to update .checked class
  const search  = document.getElementById(`${type}Search`)?.value || "";
  const options = type === "biz" ? state.bizOptions
                : type === "exp" ? availableExpOptions()
                : state.fyOptions;
  renderCheckboxList(type, options, set, search);

  // When business selection changes, re-render experiences with cross-filter applied
  // and drop any selected experiences that are no longer available
  if (type === "biz") {
    const avail = new Set(availableExpOptions());
    state.selectedExp.forEach(e => { if (!avail.has(e)) state.selectedExp.delete(e); });
    const expSearch = document.getElementById("expSearch")?.value || "";
    renderCheckboxList("exp", availableExpOptions(), state.selectedExp, expSearch);
    updateFilterCount("exp");
    updateClearBtn("exp");
  }
}

function filterOptions(type, search) {
  const options = type === "biz" ? state.bizOptions : availableExpOptions();
  const set     = type === "biz" ? state.selectedBiz : state.selectedExp;
  renderCheckboxList(type, options, set, search);
}

/* ── Audience-specific filter functions ─────────────────── */
function renderAudienceList(filter = "") {
  const listEl = document.getElementById("audienceList");
  if (!listEl) return;
  listEl.innerHTML = "";

  const filtered = filter
    ? state.audienceOptions.filter(o => o.label.toLowerCase().includes(filter.toLowerCase()))
    : state.audienceOptions;

  if (filtered.length === 0) {
    listEl.innerHTML = state.audienceOptions.length === 0
      ? `<div style="padding:10px;font-size:12px;color:var(--muted)">No audiences configured — populate the <code>customer_audiences</code> table in Treasure Data to enable this filter.</div>`
      : `<div style="padding:10px;font-size:12px;color:var(--muted)">No matches</div>`;
    updateAudienceCount();
    return;
  }

  filtered.forEach(opt => {
    const checked = state.selectedAudience.has(opt.value);
    const item = document.createElement("div");
    item.className = `checkbox-item${checked ? " checked" : ""}`;
    const id = `chk_aud_${btoa(unescape(encodeURIComponent(opt.value))).replace(/[^a-z0-9]/gi, "").slice(0, 20)}`;
    const cb = document.createElement("input");
    cb.type    = "checkbox";
    cb.id      = id;
    cb.checked = checked;
    cb.addEventListener("change", () => onAudienceChange(opt.value, cb.checked));
    const lbl = document.createElement("label");
    lbl.htmlFor    = id;
    lbl.textContent = opt.label;
    item.appendChild(cb);
    item.appendChild(lbl);
    listEl.appendChild(item);
  });
  updateAudienceCount();
}

function onAudienceChange(value, checked) {
  if (checked) state.selectedAudience.add(value);
  else         state.selectedAudience.delete(value);
  const search = document.getElementById("audienceSearch")?.value || "";
  renderAudienceList(search);
  document.getElementById("clearAudience").style.display =
    state.selectedAudience.size > 0 ? "" : "none";
}

function filterAudienceOptions(search) {
  renderAudienceList(search);
}

function updateAudienceCount() {
  const el = document.getElementById("audienceCount");
  if (!el) return;
  const total = state.audienceOptions.length;
  if (state.selectedAudience.size === 0) {
    el.textContent = total > 0 ? `${total} options — select one or more` : "";
  } else {
    el.textContent = `${state.selectedAudience.size} of ${total} selected`;
  }
}

function updateFilterCount(type) {
  const set     = type === "biz" ? state.selectedBiz
                : type === "exp" ? state.selectedExp
                : state.selectedFY;
  const countEl = document.getElementById(`${type}Count`);
  if (!countEl) return;
  const available = type === "biz" ? state.bizOptions
                  : type === "exp" ? availableExpOptions()
                  : state.fyOptions;
  const total    = available.length;
  const allTotal = type === "exp" ? state.expOptions.length : total;
  if (set.size === 0) {
    if (type === "exp" && state.selectedBiz.size > 0 && total < allTotal) {
      countEl.textContent = `${total} of ${allTotal} experiences available for selected businesses`;
    } else {
      countEl.textContent = total > 0 ? `${total} options — select one or more` : "";
    }
  } else {
    countEl.textContent = `${set.size} of ${total} selected`;
  }
}

function updateClearBtn(type) {
  const set    = type === "biz" ? state.selectedBiz : state.selectedExp;
  const btnEl  = document.getElementById(`clear${type.charAt(0).toUpperCase() + type.slice(1)}`);
  if (btnEl) btnEl.style.display = set.size > 0 ? "" : "none";
}

function clearFilter(type) {
  if (type === "biz") {
    state.selectedBiz.clear();
    renderCheckboxList("biz", state.bizOptions, state.selectedBiz);
  } else if (type === "exp") {
    state.selectedExp.clear();
    renderCheckboxList("exp", state.expOptions, state.selectedExp);
  } else if (type === "fy") {
    state.selectedFY.clear();
    renderCheckboxList("fy", state.fyOptions, state.selectedFY);
    updateClearBtn("fy");
    updateFilterCount("fy");
    return;
  } else if (type === "audience") {
    state.selectedAudience.clear();
    renderAudienceList();
    document.getElementById("clearAudience").style.display = "none";
    return;
  } else if (type === "date") {
    state.dateFrom = "";
    state.dateTo   = "";
    document.getElementById("dateFrom").value = "";
    document.getElementById("dateTo").value   = "";
    updateDateLabel();
    document.getElementById("clearDate").style.display = "none";
  }
  updateClearBtn(type);
}

function onDateChange() {
  state.dateFrom = document.getElementById("dateFrom").value;
  state.dateTo   = document.getElementById("dateTo").value;
  updateDateLabel();
  const hasDate = state.dateFrom || state.dateTo;
  document.getElementById("clearDate").style.display = hasDate ? "" : "none";
}

function updateDateLabel() {
  const el   = document.getElementById("dateRangeLabel");
  if (!el) return;
  const from = state.dateFrom;
  const to   = state.dateTo;
  if (from && to)   el.textContent = `${from} → ${to}`;
  else if (from)    el.textContent = `From ${from} (all future)`;
  else if (to)      el.textContent = `All time → ${to}`;
  else              el.textContent = "No date filter — showing all time periods";
}

function buildFilters() {
  return {
    business_names:   [...state.selectedBiz],
    experience_names: [...state.selectedExp],
    fiscal_years:     [...state.selectedFY],
    audience_names:   [...state.selectedAudience],
    date_from: state.dateFrom,
    date_to:   state.dateTo,
  };
}

function filtersHash() {
  const f = buildFilters();
  return JSON.stringify([
    [...f.business_names].sort(),
    [...f.experience_names].sort(),
    [...f.fiscal_years].sort(),
    [...f.audience_names].sort(),
    f.date_from, f.date_to,
  ]);
}

/* ═══════════════════════════════════════════════════════════
   TAB SWITCHING
═══════════════════════════════════════════════════════════ */
function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll(".tab-content").forEach(el => el.classList.remove("active"));
  document.querySelectorAll(".tab-btn").forEach(el => el.classList.remove("active"));

  const tabEl  = document.getElementById(`tab${tab.charAt(0).toUpperCase() + tab.slice(1)}`);
  const btnEl  = document.getElementById(`tabBtn${tab.charAt(0).toUpperCase() + tab.slice(1)}`);
  if (tabEl) tabEl.classList.add("active");
  if (btnEl) btnEl.classList.add("active");

  // Auto-refresh verification log when switching to that tab
  if (tab === "verification") loadVerificationLog();

  // If filters changed since last Run Analysis, reload data tabs on switch
  const stale = state.lastRunFiltersHash !== null &&
                state.lastRunFiltersHash !== filtersHash();
  if (stale) {
    if (tab === "clv")         loadClv();
    if (tab === "geo")         loadGeoData();
    if (tab === "reservation") loadReservationDetails();
    if (tab === "wineClub")    loadWineClub();
  }
}

/* ═══════════════════════════════════════════════════════════
   STATUS BAR
═══════════════════════════════════════════════════════════ */
function setStatus(dotClass, text) {
  const dot  = document.getElementById("statusDot");
  const span = document.getElementById("statusText");
  dot.className  = `status-dot${dotClass ? " " + dotClass : ""}`;
  span.textContent = text;
}

/* ═══════════════════════════════════════════════════════════
   RUN ANALYSIS
═══════════════════════════════════════════════════════════ */
function toggleNoAi(checked) {
  state.noAi = checked;
}

async function runAnalysis() {
  if (state.running) return;
  state.running = true;
  setRunning(true);
  switchTab("analysis");

  const filters = buildFilters();
  showProgress();

  let currentStep = null;
  const results   = {};

  try {
    const resp = await fetch(`${UI_SERVER}/api/run-analysis`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filters, skip_ai: !!state.noAi }),
    });

    if (!resp.ok) throw new Error(`Server error ${resp.status}`);

    const reader  = resp.body.getReader();
    const decoder = new TextDecoder();
    let   buf     = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });

      const parts = buf.split("\n\n");
      buf = parts.pop();

      for (const part of parts) {
        if (!part.startsWith("data: ")) continue;
        const raw = part.slice(6).trim();
        if (raw === "[DONE]") break;

        let event;
        try { event = JSON.parse(raw); }
        catch { continue; }

        await handleAnalysisEvent(event, currentStep, results);
        if (event.type === "step") currentStep = getLastStepEl();
      }
    }

    setStatus("connected", "Analysis complete");

  } catch (err) {
    console.error("[runAnalysis]", err);
    markStepError(currentStep, err.message);
    addErrorCard(err.message);
    setStatus("", "Error");
  } finally {
    state.running = false;
    setRunning(false);
  }
}

async function handleAnalysisEvent(event, currentStep, results) {
  switch (event.type) {

    case "step": {
      if (currentStep) markStepDone(currentStep);
      const el = addStep(event.message);
      // Store reference for later updates
      el.id = `step-${event.name}`;
      break;
    }

    case "kpi": {
      state.lastKpi = event.data;
      results.kpi   = event.data;
      renderKpiCards(event.data);
      break;
    }

    case "narrative_chunk": {
      // Ensure output card exists
      let outCard = document.getElementById("outputCard");
      if (!outCard) {
        outCard = document.createElement("div");
        outCard.className = "card";
        outCard.id = "outputCard";
        outCard.innerHTML = `
          <div class="card-header">
            <div>
              <div class="card-label">AI Analysis</div>
              <div class="card-title">Hospitality Insights</div>
            </div>
          </div>
          <div class="card-body">
            <div class="analysis-output" id="analysisOutput"></div>
          </div>`;
        document.getElementById("resultsPanel").appendChild(outCard);
      }
      const outputEl = document.getElementById("analysisOutput");
      if (outputEl) {
        // Accumulate raw text, re-render markdown each chunk
        outputEl._raw = (outputEl._raw || "") + event.text;
        outputEl.innerHTML = renderMarkdown(outputEl._raw);
        // Auto-scroll to bottom of panel
        const panel = document.getElementById("resultsPanel");
        if (panel) panel.scrollTop = panel.scrollHeight;
      }
      break;
    }

    case "done": {
      results.geoRows         = event.geo_rows  || [];
      results.reservationData = null;   // loaded via separate tab endpoint
      state.lastBizRows = event.biz_rows || [];
      state.lastExpRows = event.exp_rows || [];
      state.lastFyRows  = event.fy_rows  || [];
      state.lastGeoRows = event.geo_rows || [];
      state.fields      = event.fields   || state.fields;

      // Trigger all data tabs
      state.lastRunFiltersHash = filtersHash();
      await loadGeoData();
      await loadReservationDetails();
      await loadWineClub();
      await loadClv();
      break;
    }

    case "error": {
      addErrorCard(event.message || "Analysis failed");
      break;
    }
  }
}

/* ═══════════════════════════════════════════════════════════
   PROGRESS UI
═══════════════════════════════════════════════════════════ */
function showProgress() {
  const panel = document.getElementById("resultsPanel");
  panel.innerHTML = `
    <div class="card" id="progressCard">
      <div class="card-header progress-card-header" onclick="toggleProgress()">
        <div style="display:flex;align-items:center;gap:10px">
          <div class="step-spinner" style="flex-shrink:0"></div>
          <span class="card-title" id="progressTitle" style="font-size:13px;font-weight:600;margin:0">Running Analysis…</span>
        </div>
        <div class="progress-toggle"><span class="toggle-icon">▾</span></div>
      </div>
      <div class="card-body" style="padding-top:10px">
        <div class="progress-steps" id="progressSteps"></div>
      </div>
    </div>`;
}

function addStep(message) {
  const steps = document.getElementById("progressSteps");
  if (!steps) return null;
  const el = document.createElement("div");
  el.className = "step-item active";
  el.innerHTML = `<div class="step-icon"><div class="step-spinner"></div></div><span>${escHtml(message)}</span>`;
  steps.appendChild(el);
  return el;
}

function getLastStepEl() {
  const steps = document.getElementById("progressSteps");
  if (!steps) return null;
  return steps.lastElementChild;
}

function markStepDone(el) {
  if (!el) return;
  el.classList.remove("active");
  el.classList.add("done");
  const icon = el.querySelector(".step-icon");
  if (icon) icon.innerHTML = "✅";
}

function markStepError(el, msg) {
  if (!el) return;
  el.classList.remove("active");
  el.classList.add("error");
  const icon = el.querySelector(".step-icon");
  if (icon) icon.innerHTML = "❌";
  if (msg) {
    const span = el.querySelector("span");
    if (span) span.textContent += ` — ${msg}`;
  }
}

function toggleProgress() {
  const card = document.getElementById("progressCard");
  if (card) card.classList.toggle("progress-collapsed");
}

function setRunning(on) {
  const btn  = document.getElementById("runBtn");
  const text = document.getElementById("runBtnText");
  btn.disabled = on;
  btn.classList.toggle("loading", on);
  if (text) text.textContent = on ? "Running…" : "Run Analysis";

  if (!on) {
    const card  = document.getElementById("progressCard");
    const title = document.getElementById("progressTitle");
    if (card)  card.classList.add("progress-collapsed");
    if (title) title.textContent = "Analysis Complete";

    // Swap spinner → green dot in header
    const hdr     = card?.querySelector(".progress-card-header > div");
    const spinner = hdr?.querySelector(".step-spinner");
    if (spinner) {
      const dot = document.createElement("span");
      dot.style.cssText = "width:10px;height:10px;border-radius:50%;flex-shrink:0;background:#22c55e;display:inline-block";
      spinner.replaceWith(dot);
    }
  }
}

function addErrorCard(msg) {
  const panel = document.getElementById("resultsPanel");
  if (!panel) return;
  const el = document.createElement("div");
  el.className = "error-state";
  el.textContent = `⚠️ ${msg}`;
  panel.appendChild(el);
}

/* ═══════════════════════════════════════════════════════════
   KPI CARDS (Analysis Tab)
═══════════════════════════════════════════════════════════ */
function renderKpiCards(kpi) {
  const panel = document.getElementById("resultsPanel");
  if (!panel) return;

  // Remove existing KPI grid if present
  const existing = document.getElementById("kpiGrid");
  if (existing) existing.remove();

  const totalRes  = kpi.total_reservations;
  const totalVis  = kpi.total_visitors;
  const preSp     = kpi.total_pre_spend;
  const postSp    = kpi.total_post_spend;
  const wcVisit   = kpi.wc_visit_day_count;
  const wcPost    = kpi.wc_post_visit_count;

  const convRate = (wcPost != null && totalRes)
    ? fmtPct(wcPost, totalRes)
    : "—";

  const kpis = [
    { label: "Total Reservations",       value: fmtNum(totalRes),    cls: "",      sub: "Filtered period" },
    { label: "Total Visitors",           value: fmtNum(totalVis),    cls: "",      sub: "Party members" },
    { label: "Pre-Visit Spend",          value: fmtCurrency(preSp),  cls: "spend", sub: "Total across categories" },
    { label: "Post-Visit Spend",         value: fmtCurrency(postSp), cls: "spend", sub: "Total across categories" },
    { label: "Visit-Day Wine Club",      value: fmtNum(wcVisit),     cls: "wine",  sub: "Joined on visit day" },
    { label: "Post-Visit Wine Club",     value: fmtNum(wcPost),      cls: "wine",  sub: `${convRate} of reservations` },
  ];

  const grid = document.createElement("div");
  grid.className = "kpi-grid";
  grid.id = "kpiGrid";
  kpis.forEach(k => {
    grid.innerHTML += `
      <div class="kpi-card ${k.cls}">
        <div class="kpi-label">${escHtml(k.label)}</div>
        <div class="kpi-value">${escHtml(k.value)}</div>
        <div class="kpi-sub">${escHtml(k.sub)}</div>
      </div>`;
  });

  // Insert after progress card
  const progressCard = document.getElementById("progressCard");
  if (progressCard && progressCard.nextSibling) {
    panel.insertBefore(grid, progressCard.nextSibling);
  } else {
    panel.appendChild(grid);
  }
}

/* ═══════════════════════════════════════════════════════════
   GEOGRAPHIC TAB
═══════════════════════════════════════════════════════════ */
async function loadGeoData() {
  try {
    const res  = await fetch(`${UI_SERVER}/api/geo-data`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filters: buildFilters() }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    renderGeo(data.us_states || [], data.international || []);
  } catch (err) {
    console.error("[loadGeoData]", err);
    const content = document.getElementById("geoContent");
    if (content) content.innerHTML = `<div class="error-state" style="margin:20px">⚠️ Could not load geographic data: ${escHtml(err.message)}</div>`;
  }
}

async function renderGeo(usStates, international) {
  const container = document.getElementById("geoContent");
  if (!container) return;
  container.innerHTML = "";

  const wrap = document.createElement("div");
  wrap.className = "geo-container";
  container.appendChild(wrap);

  /* ── US Map ─────────────────────────────────────────── */
  const mapSection = document.createElement("div");
  mapSection.className = "geo-map-section";

  const total = usStates.reduce((s, r) => s + (r.reservation_count || 0), 0);
  const maxCount = usStates.reduce((m, r) => Math.max(m, r.reservation_count || 0), 0);

  mapSection.innerHTML = `
    <div class="geo-map-header">
      <div>
        <div class="geo-map-title">US Distribution by State</div>
        <div class="geo-map-subtitle">${usStates.length} states represented · ${fmtNum(total)} total reservations</div>
      </div>
    </div>`;

  const mapWrap = document.createElement("div");
  mapWrap.className = "geo-map-wrap";
  mapSection.appendChild(mapWrap);

  const svgEl = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svgEl.setAttribute("viewBox", "0 0 975 610");
  svgEl.setAttribute("preserveAspectRatio", "xMidYMid meet");
  svgEl.style.cssText = "width:100%;height:auto;display:block;background:#f8fafc;";
  mapWrap.appendChild(svgEl);

  const tooltip = document.createElement("div");
  tooltip.className = "geo-tooltip";
  tooltip.style.display = "none";
  mapWrap.appendChild(tooltip);

  // Legend
  const legendDiv = document.createElement("div");
  legendDiv.className = "geo-legend";
  legendDiv.innerHTML = `
    <span class="geo-legend-title">Reservations</span>
    <span class="geo-legend-item" style="background:#e0e7ff;color:#3730a3">Low</span>
    <span class="geo-legend-item" style="background:#818cf8;color:#fff">Medium</span>
    <span class="geo-legend-item" style="background:#3730a3;color:#fff">High</span>
    <span class="geo-legend-item" style="background:#dde1f0;color:#64748b">No data</span>`;
  mapSection.appendChild(legendDiv);
  wrap.appendChild(mapSection);

  // State lookup by abbreviation
  const stateMap = {};
  usStates.forEach(r => { stateMap[r.state] = r; });

  // FIPS → Abbreviation map (D3 atlas uses numeric FIPS ids)
  const fipsToAbbr = {
    1:"AL",2:"AK",4:"AZ",5:"AR",6:"CA",8:"CO",9:"CT",10:"DE",11:"DC",
    12:"FL",13:"GA",15:"HI",16:"ID",17:"IL",18:"IN",19:"IA",20:"KS",
    21:"KY",22:"LA",23:"ME",24:"MD",25:"MA",26:"MI",27:"MN",28:"MS",
    29:"MO",30:"MT",31:"NE",32:"NV",33:"NH",34:"NJ",35:"NM",36:"NY",
    37:"NC",38:"ND",39:"OH",40:"OK",41:"OR",42:"PA",44:"RI",45:"SC",
    46:"SD",47:"TN",48:"TX",49:"UT",50:"VT",51:"VA",53:"WA",54:"WV",
    55:"WI",56:"WY",
  };

  // Color scale: light → dark indigo based on reservation count
  function fillColor(count) {
    if (!count) return "#dde1f0";
    const pct = count / maxCount;
    if (pct > 0.7)  return "#3730a3";
    if (pct > 0.4)  return "#4f46e5";
    if (pct > 0.2)  return "#818cf8";
    if (pct > 0.05) return "#a5b4fc";
    return "#c7d2fe";
  }

  function labelColor(count) {
    if (!count) return "#94a3b8";
    const pct = count / maxCount;
    return pct > 0.2 ? "#fff" : "#1e1b4b";
  }

  try {
    if (typeof d3 === "undefined" || typeof topojson === "undefined") {
      throw new Error("D3 or TopoJSON not loaded");
    }

    const us        = await d3.json("https://cdn.jsdelivr.net/npm/us-atlas@3/states-10m.json");
    const statesGeo = topojson.feature(us, us.objects.states);
    const proj      = d3.geoAlbersUsa().fitSize([975, 610], statesGeo);
    const pathFn    = d3.geoPath().projection(proj);
    const meshInt   = topojson.mesh(us, us.objects.states, (a, b) => a !== b);
    const meshOuter = topojson.mesh(us, us.objects.states, (a, b) => a === b);
    const d3svg     = d3.select(svgEl);

    // State fills
    d3svg.selectAll("path.state-fill")
      .data(statesGeo.features)
      .join("path")
      .attr("class", "state-fill")
      .attr("d", pathFn)
      .attr("fill", d => {
        const abbr = fipsToAbbr[+d.id];
        const row  = abbr ? stateMap[abbr] : null;
        return fillColor(row?.reservation_count);
      })
      .attr("stroke", "none")
      .style("cursor", "pointer")
      .on("mousemove", function(event, d) {
        const abbr = fipsToAbbr[+d.id] || "?";
        const row  = stateMap[abbr];
        let html   = `<strong style="font-size:13px">${escHtml(abbr)}</strong>`;
        if (row) {
          html += `<br>Reservations: <strong>${fmtNum(row.reservation_count)}</strong>`;
          if (row.total_visitors) html += `<br>Visitors: ${fmtNum(row.total_visitors)}`;
          if (row.avg_age != null) html += `<br>Avg Age: <strong>${fmtNum(row.avg_age, 1)}</strong>`;
          const pct = total ? ((row.reservation_count / total) * 100).toFixed(1) : "—";
          html += `<br>Share: ${pct}%`;
        } else {
          html += `<br><span style="color:#94a3b8;font-size:11px">No data</span>`;
        }
        tooltip.innerHTML = html;
        const rect = mapWrap.getBoundingClientRect();
        tooltip.style.left = (event.clientX - rect.left + 14) + "px";
        tooltip.style.top  = (event.clientY - rect.top  - 10) + "px";
        tooltip.style.display = "block";
        d3.select(this).attr("opacity", 0.75);
      })
      .on("mouseleave", function() {
        tooltip.style.display = "none";
        d3.select(this).attr("opacity", 1);
      });

    // Borders
    d3svg.append("path").datum(meshInt).attr("fill","none").attr("stroke","#fff").attr("stroke-width",1.2).attr("d",pathFn);
    d3svg.append("path").datum(meshOuter).attr("fill","none").attr("stroke","#94a3b8").attr("stroke-width",1).attr("d",pathFn);

    // State labels
    d3svg.selectAll("g.state-lbl")
      .data(statesGeo.features)
      .join("g")
      .attr("class", "state-lbl")
      .attr("transform", d => {
        const c = pathFn.centroid(d);
        return (c && isFinite(c[0])) ? `translate(${c[0]},${c[1]})` : "translate(-9999,-9999)";
      })
      .style("pointer-events", "none")
      .each(function(d) {
        const abbr  = fipsToAbbr[+d.id];
        if (!abbr) return;
        const SMALL = new Set(["RI","CT","DE","NJ","MD","DC","VT","NH","MA"]);
        if (SMALL.has(abbr)) return;
        const row   = stateMap[abbr];
        const count = row?.reservation_count;
        const col   = labelColor(count);
        const g     = d3.select(this);
        g.append("text")
          .attr("text-anchor","middle").attr("dy", count ? "-0.15em" : "0.35em")
          .style("font-size","9.5px").style("font-weight","700")
          .style("font-family","system-ui,sans-serif").style("fill",col)
          .text(abbr);
        if (count) {
          g.append("text")
            .attr("text-anchor","middle").attr("dy","1.1em")
            .style("font-size","8px").style("font-weight","600")
            .style("font-family","system-ui,sans-serif").style("fill",col)
            .text(count >= 1000 ? `${(count/1000).toFixed(1)}k` : count);
        }
      });

  } catch (err) {
    svgEl.innerHTML = `<text x="487" y="305" text-anchor="middle" style="font-size:13px;fill:#94a3b8;font-family:sans-serif">Map unavailable: ${err.message}</text>`;
  }

  /* ── State Ranking Table ─────────────────────────────── */
  if (usStates.length > 0) {
    const tableSection = document.createElement("div");
    tableSection.className = "geo-table-section";
    tableSection.innerHTML = `
      <div class="section-header">
        <div class="section-title">State Rankings</div>
        <div class="section-count">${usStates.length} states</div>
      </div>
      <div class="data-table-wrap">
        <table class="data-table">
          <thead><tr>
            <th>State</th>
            <th class="num-cell">Reservations</th>
            <th class="num-cell">Share</th>
            <th class="num-cell">Visitors</th>
            <th class="num-cell">Avg Age</th>
          </tr></thead>
          <tbody>
            ${usStates.sort((a,b) => (b.reservation_count||0) - (a.reservation_count||0))
              .map(r => {
                const pct   = total ? ((r.reservation_count / total) * 100).toFixed(1) : "—";
                const barW  = maxCount ? Math.round((r.reservation_count / maxCount) * 120) : 0;
                return `<tr>
                  <td class="fy-cell">${escHtml(r.state)}</td>
                  <td class="num-cell">
                    <div class="inline-bar-wrap">
                      <span>${fmtNum(r.reservation_count)}</span>
                      <div class="inline-bar" style="width:${barW}px"></div>
                    </div>
                  </td>
                  <td class="num-cell">${pct}%</td>
                  <td class="num-cell">${fmtNum(r.total_visitors)}</td>
                  <td class="num-cell">${r.avg_age != null ? fmtNum(r.avg_age, 1) : "—"}</td>
                </tr>`;
              }).join("")}
          </tbody>
        </table>
      </div>`;
    wrap.appendChild(tableSection);
  }

  /* ── International Table ─────────────────────────────── */
  if (international && international.length > 0) {
    const intlSection = document.createElement("div");
    intlSection.className = "geo-table-section";
    const intlTotal = international.reduce((s, r) => s + (r.reservation_count || 0), 0);
    intlSection.innerHTML = `
      <div class="section-header">
        <div class="section-title">International Visitors</div>
        <div class="section-count">${fmtNum(intlTotal)} reservations from outside the US</div>
      </div>
      <div class="data-table-wrap">
        <table class="data-table">
          <thead><tr>
            <th>Country of Origin</th>
            <th class="num-cell">Reservations</th>
            <th class="num-cell">Visitors</th>
          </tr></thead>
          <tbody>
            ${international.map(r => `
              <tr>
                <td>${escHtml(r.country)}</td>
                <td class="num-cell">${fmtNum(r.reservation_count)}</td>
                <td class="num-cell">${fmtNum(r.total_visitors)}</td>
              </tr>`).join("")}
          </tbody>
        </table>
      </div>`;
    wrap.appendChild(intlSection);
  }
}

/* ═══════════════════════════════════════════════════════════
   RESERVATION DETAILS TAB
═══════════════════════════════════════════════════════════ */
async function loadReservationDetails() {
  try {
    const res  = await fetch(`${UI_SERVER}/api/reservation-details`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filters: buildFilters() }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.lastReservationData = data;
    renderReservation(data);
  } catch (err) {
    console.error("[loadReservationDetails]", err);
    const content = document.getElementById("reservationContent");
    if (content) content.innerHTML = `<div class="error-state" style="margin:20px">⚠️ ${escHtml(err.message)}</div>`;
  }
}

function renderReservation(data) {
  const container = document.getElementById("reservationContent");
  if (!container || !data) return;
  container.innerHTML = "";

  const wrap = document.createElement("div");
  wrap.className = "reservation-container";
  container.appendChild(wrap);

  const fyRows     = data.fiscal_years || [];
  const totals     = data.totals       || {};
  const spendMeta  = data.spend_meta   || [];
  const hasWcVisit = data.has_wc_visit;
  const hasWcPost  = data.has_wc_post;
  const hasVdTotal = data.has_vd_total;
  const hasAge     = data.has_age;
  const preMeta    = spendMeta.filter(s => s.type === "pre");
  const postMeta   = spendMeta.filter(s => s.type === "post");

  // Ensure selection is valid
  if (!state.reservationFY) state.reservationFY = "all";
  const validFYs = fyRows.map(r => String(r.fiscal_year));
  // If only one FY, force selection to that FY
  if (validFYs.length === 1) {
    state.reservationFY = validFYs[0];
  } else if (state.reservationFY !== "all" && !validFYs.includes(state.reservationFY)) {
    state.reservationFY = "all";
  }

  /* ── FY Selector (sticky top bar) ──────────────────────── */
  const sel = document.createElement("div");
  sel.className = "reservation-fy-bar";
  if (validFYs.length <= 1) {
    sel.innerHTML = `<span class="period-selector-label">Fiscal Year</span>` +
      `<button class="period-btn active">${escHtml(validFYs[0] || "—")}</button>`;
  } else {
    sel.innerHTML = `<span class="period-selector-label">Fiscal Year</span>` +
      `<button class="period-btn ${state.reservationFY === "all" ? "active" : ""}"
         onclick="setReservationFY('all')">All</button>` +
      validFYs.map(v =>
        `<button class="period-btn ${state.reservationFY === v ? "active" : ""}"
           onclick="setReservationFY('${escHtml(v)}')">${escHtml(v)}</button>`
      ).join("");
  }
  wrap.appendChild(sel);

  /* ── Body (padded area below sticky bar) ─────────────── */
  const body = document.createElement("div");
  body.className = "reservation-body";
  wrap.appendChild(body);

  /* ── Resolve the data row for the selected period ─────── */
  const row = state.reservationFY === "all"
    ? totals
    : fyRows.find(r => String(r.fiscal_year) === state.reservationFY) || totals;

  const totalRes       = row.reservation_count;
  const totalVis       = row.total_visitors;
  const wcVisit        = row.wc_visit_day_count;
  const wcPost         = row.wc_post_visit_count;
  const visitDayTotal  = row.visit_day_total;
  const avgAge         = row.avg_age;
  /* ── Classify spend columns by variant ──────────────── */
  function classifySpend(meta) {
    // Each entry has alias like "pre_reservation_club_brand", "_brand_12m", "_allbrands"
    return meta.map(m => {
      const a = m.alias;
      const is12m      = a.endsWith("_12m");
      const isAllBrand = a.includes("_allbrands");
      const isTotal    = a.includes("_total_");
      let variant;
      if (isTotal)         variant = "total";
      else if (is12m)      variant = "brand_12m";
      else if (isAllBrand) variant = "allbrands";
      else                 variant = "brand";
      return { ...m, variant };
    });
  }

  const preClassified  = classifySpend(preMeta);
  const postClassified = classifySpend(postMeta);

  // Filter spend columns based on current toggle state
  function filterSpend(classified) {
    const time  = state.spendTime;   // "all" | "12m"
    const brand = state.spendBrand;  // "brand" | "allbrands"

    let target;
    if (brand === "allbrands") {
      target = "allbrands";    // allbrands has no 12m variant
    } else if (time === "12m") {
      target = "brand_12m";
    } else {
      target = "brand";
    }
    return classified.filter(m => m.variant === target);
  }

  const preFiltered  = filterSpend(preClassified);
  const postFiltered = filterSpend(postClassified);

  // Compute KPI spend totals from filtered columns
  const totalPreSpend  = preFiltered.reduce((s, m) => s + (parseFloat(row[m.alias]) || 0), 0);
  const totalPostSpend = postFiltered.reduce((s, m) => s + (parseFloat(row[m.alias]) || 0), 0);

  /* ── KPI Cards ───────────────────────────────────────── */
  const kpiGrid = document.createElement("div");
  kpiGrid.className = "kpi-grid";
  [
    { label: "Reservations",          value: fmtNum(totalRes)                                          },
    { label: "Visitors",              value: fmtNum(totalVis)                                          },
    { label: "Avg Visitor Age",       value: hasAge ? (avgAge != null ? fmtNum(avgAge, 1) : "—") : "N/A", cls: "age" },
    { label: "Visit Day Total",       value: hasVdTotal ? fmtCurrency(visitDayTotal) : "N/A", cls: "spend" },
    { label: "Pre-Visit Spend",       value: fmtCurrency(totalPreSpend),   cls: "spend"                },
    { label: "Post-Visit Spend",      value: fmtCurrency(totalPostSpend),  cls: "spend"                },
    { label: "Visit-Day Wine Club",   value: hasWcVisit ? fmtNum(wcVisit) : "N/A", cls: "wine"        },
    { label: "Post-Visit Wine Club",  value: hasWcPost  ? fmtNum(wcPost)  : "N/A", cls: "wine"        },
  ].forEach(k => {
    kpiGrid.innerHTML += `
      <div class="kpi-card ${k.cls || ""}">
        <div class="kpi-label">${escHtml(k.label)}</div>
        <div class="kpi-value">${escHtml(k.value)}</div>
      </div>`;
  });
  body.appendChild(kpiGrid);

  /* ── Experience Breakdown (collapsed by default, appended after spend) ── */
  let expSectionData = null;
  const allExpRows = data.experience_rows || [];
  if (allExpRows.length > 0) {
    // Filter experience rows to the selected FY (or all)
    const expForPeriod = state.reservationFY === "all"
      ? allExpRows
      : allExpRows.filter(r => String(r.fiscal_year) === state.reservationFY);

    // Aggregate across FYs when "all" is selected (same experience may appear in multiple FYs)
    let expAgg;
    if (state.reservationFY === "all") {
      const byExp = {};
      expForPeriod.forEach(r => {
        const name = r.experience_name || "Unknown";
        if (!byExp[name]) byExp[name] = { experience_name: name, reservation_count: 0, total_visitors: 0,
          wc_visit_day_count: 0, wc_post_visit_count: 0, visit_day_total: 0, _age_sum: 0, _age_cnt: 0 };
        const e = byExp[name];
        e.reservation_count  += (r.reservation_count || 0);
        e.total_visitors     += (r.total_visitors || 0);
        e.wc_visit_day_count += (r.wc_visit_day_count || 0);
        e.wc_post_visit_count += (r.wc_post_visit_count || 0);
        e.visit_day_total    += (r.visit_day_total || 0);
        if (r.avg_age != null) { e._age_sum += r.avg_age * (r.reservation_count || 1); e._age_cnt += (r.reservation_count || 1); }
        // Aggregate spend columns
        spendMeta.forEach(m => {
          if (!e[m.alias]) e[m.alias] = 0;
          e[m.alias] += (parseFloat(r[m.alias]) || 0);
        });
      });
      expAgg = Object.values(byExp).sort((a, b) => b.reservation_count - a.reservation_count);
      expAgg.forEach(e => { if (e._age_cnt > 0) e.avg_age = e._age_sum / e._age_cnt; });
    } else {
      expAgg = [...expForPeriod].sort((a, b) => (b.reservation_count || 0) - (a.reservation_count || 0));
    }

    // Store for rendering after spend section
    if (expAgg.length > 0) {
      expSectionData = { expAgg, cols: buildExpCols() };
    }
  }

  function buildExpCols() {
    const cols = [
      { key: "reservation_count", label: "Reservations", fmt: fmtNum },
      { key: "total_visitors",    label: "Visitors",     fmt: fmtNum },
    ];
    if (hasAge)     cols.push({ key: "avg_age",              label: "Avg Age",          fmt: v => fmtNum(v, 1) });
    if (hasVdTotal) cols.push({ key: "visit_day_total",      label: "Visit Day Total",  fmt: fmtCurrencyShort });
    cols.push({ key: "_pre_spend",  label: "Pre-Visit Spend",  fmt: fmtCurrencyShort });
    cols.push({ key: "_post_spend", label: "Post-Visit Spend", fmt: fmtCurrencyShort });
    if (hasWcVisit) cols.push({ key: "wc_visit_day_count",  label: "Visit-Day WC",     fmt: fmtNum });
    if (hasWcPost)  cols.push({ key: "wc_post_visit_count", label: "Post-Visit WC",    fmt: fmtNum });
    return cols;
  }

  /* ── Spend Breakdown (pre / post side-by-side) ───────── */
  if (preFiltered.length > 0 || postFiltered.length > 0) {
    // Spend toggle bar
    const spendToggle = document.createElement("div");
    spendToggle.className = "period-selector spend-toggle-bar";
    spendToggle.innerHTML =
      `<span class="period-selector-label">Spend View</span>` +
      `<button class="period-btn ${state.spendTime === "all" ? "active" : ""}"
         onclick="setSpendToggle('time','all')">All Time</button>` +
      `<button class="period-btn ${state.spendTime === "12m" ? "active-12m active" : ""}"
         onclick="setSpendToggle('time','12m')">12 Months</button>` +
      `<span class="period-divider"></span>` +
      `<button class="period-btn ${state.spendBrand === "brand" ? "active" : ""}"
         onclick="setSpendToggle('brand','brand')">Brand</button>` +
      `<button class="period-btn ${state.spendBrand === "allbrands" ? "active" : ""}"
         onclick="setSpendToggle('brand','allbrands')">All Brands</button>`;
    body.appendChild(spendToggle);

    const grid = document.createElement("div");
    grid.className = "spend-breakdown-grid";

    const renderSection = (meta, title, sectionCls) => {
      const total  = meta.reduce((s, m) => s + (parseFloat(row[m.alias]) || 0), 0);
      const maxAmt = Math.max(...meta.map(m => parseFloat(row[m.alias]) || 0), 1);
      return `
        <div class="spend-breakdown-section ${sectionCls}">
          <div class="spend-section-header">${escHtml(title)}</div>
          <div class="spend-section-total">${fmtCurrency(total)}</div>
          ${meta.map(m => {
            const amt  = parseFloat(row[m.alias]) || 0;
            const pct  = total > 0 ? ((amt / total) * 100).toFixed(1) : 0;
            const barW = Math.round((amt / maxAmt) * 100);
            return `
              <div class="spend-cat-row">
                <div class="spend-cat-name">${escHtml(cleanLabel(m.label))}</div>
                <div class="spend-cat-bar-wrap">
                  <div class="spend-cat-bar" style="width:${barW}%"></div>
                </div>
                <div class="spend-cat-amt">${fmtCurrencyShort(amt)}</div>
                <div class="spend-cat-pct">${pct}%</div>
              </div>`;
          }).join("")}
        </div>`;
    };

    grid.innerHTML =
      (preFiltered.length  ? renderSection(preFiltered,  "Pre-Visit Spend",  "pre-section")  : "") +
      (postFiltered.length ? renderSection(postFiltered, "Post-Visit Spend", "post-section") : "");
    body.appendChild(grid);
  }

  /* ── Experience section rendered after spend ─────────── */
  if (expSectionData) {
    const { expAgg, cols } = expSectionData;
    const expSection = document.createElement("div");
    expSection.className = "exp-breakdown-section";
    expSection.innerHTML = `
      <div class="exp-toggle" onclick="this.parentElement.classList.toggle('expanded')">
        <span class="exp-toggle-arrow">&#9654;</span>
        <span class="exp-section-title">Experience Breakdown</span>
        <span class="exp-toggle-count">${expAgg.length} experience${expAgg.length !== 1 ? "s" : ""}</span>
      </div>
      <div class="exp-detail">
        <div class="data-table-wrap">
          <table class="data-table exp-table">
            <thead><tr>
              <th>Experience</th>
              ${cols.map(c => `<th class="num-cell">${escHtml(c.label)}</th>`).join("")}
            </tr></thead>
            <tbody>
              ${expAgg.map(e => `<tr>
                <td>${escHtml(e.experience_name || "—")}</td>
                ${cols.map(c => `<td class="num-cell">${c.fmt(e[c.key])}</td>`).join("")}
              </tr>`).join("")}
            </tbody>
          </table>
        </div>
      </div>`;
    body.appendChild(expSection);
  }
}

function setReservationFY(fy) {
  state.reservationFY = fy;
  if (state.lastReservationData) renderReservation(state.lastReservationData);
}

function setSpendToggle(axis, value) {
  if (axis === "time") {
    state.spendTime = value;
    // allbrands has no 12m variant — reset to brand if switching to 12m
    if (value === "12m" && state.spendBrand === "allbrands") {
      state.spendBrand = "brand";
    }
  } else {
    state.spendBrand = value;
    // allbrands has no 12m variant — reset to all-time
    if (value === "allbrands" && state.spendTime === "12m") {
      state.spendTime = "all";
    }
  }
  if (state.lastReservationData) renderReservation(state.lastReservationData);
}

function cleanLabel(label) {
  // Remove common redundant prefixes/suffixes from auto-generated column labels
  return label
    .replace(/^(pre visit |post visit |pre |post )/i, "")
    .replace(/ spend$/i, "")
    .replace(/^spend /i, "")
    .replace(/^reservation /i, "")
    .replace(/ (brand|allbrands|12m)$/i, "")
    .trim();
}

/* ═══════════════════════════════════════════════════════════
   WINE CLUB TAB
═══════════════════════════════════════════════════════════ */
async function loadWineClub() {
  try {
    const res = await fetch(`${UI_SERVER}/api/wine-club`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filters: buildFilters() }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    renderWineClub(data);
  } catch (err) {
    console.error("[loadWineClub]", err);
    const content = document.getElementById("wineClubContent");
    if (content) content.innerHTML = `<div class="error-state" style="margin:20px">⚠️ ${escHtml(err.message)}</div>`;
  }
}

function renderWineClub(data) {
  const container = document.getElementById("wineClubContent");
  if (!container || !data) return;
  container.innerHTML = "";

  const wrap = document.createElement("div");
  wrap.className = "wineclub-container";
  container.appendChild(wrap);

  const totals   = data.totals   || {};
  const fyRows   = data.fy_rows  || [];
  const bizRows  = data.biz_rows || [];

  const totalRes      = totals.reservation_count      || 0;
  const activeAtVisit = totals.active_at_visit        || 0;
  const visitDay      = totals.visit_day_signups      || 0;
  const postVisit     = totals.post_visit_signups     || 0;
  const totalSignups  = visitDay + postVisit;
  const visitDayRate  = totalRes > 0 ? fmtPct(totals.reservations_with_signup, totalRes) : "—";
  const postRate      = totalRes > 0 ? fmtPct(totals.reservations_with_post_signup, totalRes) : "—";

  /* ── KPI Cards ────────────────────────────────────── */
  const kpiGrid = document.createElement("div");
  kpiGrid.className = "kpi-grid";
  [
    { label: "Active Members at Visit",   value: fmtNum(activeAtVisit), cls: "wine",
      sub: "Wine club members at reservation time" },
    { label: "Visit-Day Signups",         value: fmtNum(visitDay),      cls: "wine",
      sub: `${visitDayRate} of reservations` },
    { label: "Post-Visit Signups",        value: fmtNum(postVisit),     cls: "wine",
      sub: `${postRate} of reservations` },
    { label: "Total New Members",         value: fmtNum(totalSignups),  cls: "",
      sub: "Visit-day + post-visit combined" },
  ].forEach(k => {
    kpiGrid.innerHTML += `
      <div class="kpi-card ${k.cls}">
        <div class="kpi-label">${escHtml(k.label)}</div>
        <div class="kpi-value">${escHtml(k.value)}</div>
        <div class="kpi-sub">${escHtml(k.sub)}</div>
      </div>`;
  });
  wrap.appendChild(kpiGrid);

  /* ── Fiscal Year Table ───────────────────────────── */
  if (fyRows.length > 0) {
    const fySection = document.createElement("div");
    fySection.className = "wineclub-section";

    const maxSignup = Math.max(...fyRows.map(r => (r.visit_day_signups || 0) + (r.post_visit_signups || 0)), 1);

    let tbl = `
      <div class="section-header">
        <div class="section-title">Wine Club by Fiscal Year</div>
        <div class="section-count">${fyRows.length} fiscal years</div>
      </div>
      <div class="data-table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th class="col-group-header base-group" colspan="2"> </th>
            <th class="col-group-header wc-group" colspan="2">Members at Visit</th>
            <th class="col-group-header wc-group" colspan="2">Visit-Day Signups</th>
            <th class="col-group-header wc-group" colspan="2">Post-Visit Signups</th>
            <th class="col-group-header base-group" colspan="1">Total New</th>
          </tr>
          <tr>
            <th class="fy-cell">Fiscal Year</th>
            <th class="num-cell">Reservations</th>
            <th class="num-cell wc-col">Count</th>
            <th class="num-cell wc-col">Per Res</th>
            <th class="num-cell wc-col">Count</th>
            <th class="num-cell wc-col">Conv %</th>
            <th class="num-cell wc-col">Count</th>
            <th class="num-cell wc-col">Conv %</th>
            <th class="num-cell wc-col">Signups</th>
          </tr>
        </thead>
        <tbody>`;

    fyRows.forEach(row => {
      const res     = row.reservation_count    || 0;
      const active  = row.active_at_visit      || 0;
      const vd      = row.visit_day_signups    || 0;
      const pv      = row.post_visit_signups   || 0;
      const total   = vd + pv;
      const barW    = Math.round((total / maxSignup) * 80);
      const perRes  = res > 0 ? (active / res).toFixed(2) : "—";
      const vdRate  = res > 0 ? fmtPct(row.reservations_with_signup, res) : "—";
      const pvRate  = res > 0 ? fmtPct(row.reservations_with_post_signup, res) : "—";

      tbl += `<tr>
        <td class="fy-cell">${escHtml(String(row.fiscal_year || "—"))}</td>
        <td class="num-cell">${fmtNum(res)}</td>
        <td class="num-cell wc-col">${fmtNum(active)}</td>
        <td class="num-cell wc-col">${perRes}</td>
        <td class="num-cell wc-col">${fmtNum(vd)}</td>
        <td class="num-cell wc-col">${vdRate}</td>
        <td class="num-cell wc-col">${fmtNum(pv)}</td>
        <td class="num-cell wc-col">${pvRate}</td>
        <td class="num-cell wc-col">
          <div class="inline-bar-wrap">
            <span>${fmtNum(total)}</span>
            <div class="inline-bar wine-bar" style="width:${barW}px"></div>
          </div>
        </td>
      </tr>`;
    });

    // Totals row
    if (fyRows.length > 1) {
      const tRes    = totals.reservation_count      || 0;
      const tActive = totals.active_at_visit        || 0;
      const tVd     = totals.visit_day_signups      || 0;
      const tPv     = totals.post_visit_signups     || 0;
      const tTotal  = tVd + tPv;
      const tPerRes = tRes > 0 ? (tActive / tRes).toFixed(2) : "—";
      const tVdRate = tRes > 0 ? fmtPct(totals.reservations_with_signup, tRes) : "—";
      const tPvRate = tRes > 0 ? fmtPct(totals.reservations_with_post_signup, tRes) : "—";

      tbl += `<tr class="total-row">
        <td class="fy-cell"><strong>Total</strong></td>
        <td class="num-cell"><strong>${fmtNum(tRes)}</strong></td>
        <td class="num-cell wc-col"><strong>${fmtNum(tActive)}</strong></td>
        <td class="num-cell wc-col"><strong>${tPerRes}</strong></td>
        <td class="num-cell wc-col"><strong>${fmtNum(tVd)}</strong></td>
        <td class="num-cell wc-col"><strong>${tVdRate}</strong></td>
        <td class="num-cell wc-col"><strong>${fmtNum(tPv)}</strong></td>
        <td class="num-cell wc-col"><strong>${tPvRate}</strong></td>
        <td class="num-cell wc-col"><strong>${fmtNum(tTotal)}</strong></td>
      </tr>`;
    }

    tbl += `</tbody></table></div>`;
    fySection.innerHTML = tbl;
    wrap.appendChild(fySection);
  }

  /* ── Individual Wine Clubs ─────────────────────────── */
  const clubRows = data.club_rows || [];
  if (clubRows.length > 0) {
    const clubSection = document.createElement("div");
    clubSection.className = "wineclub-section";

    // Group clubs by shop_name
    const byShop = {};
    clubRows.forEach(r => {
      const shop = r.shop_name || "Unknown";
      if (!byShop[shop]) byShop[shop] = [];
      byShop[shop].push(r);
    });
    const shopNames = Object.keys(byShop).sort();

    let html = `
      <div class="section-header">
        <div class="section-title">Wine Clubs</div>
        <div class="section-count">${clubRows.length} club${clubRows.length !== 1 ? "s" : ""} across ${shopNames.length} business${shopNames.length !== 1 ? "es" : ""}</div>
      </div>
      <div class="club-cards-grid">`;

    shopNames.forEach(shop => {
      const clubs = byShop[shop];
      clubs.forEach(c => {
        const total    = c.member_count    || 0;
        const active   = c.active_count    || 0;
        const inactive = c.inactive_count  || 0;
        const activePct  = total > 0 ? ((active / total) * 100).toFixed(0) : 0;
        const avgDuring  = (c.avg_during_ecommerce || 0) + (c.avg_during_club || 0) +
                           (c.avg_during_hospitality || 0) + (c.avg_during_corporate || 0);
        const visitsPre  = c.avg_visits_pre    != null ? fmtNum(c.avg_visits_pre, 1) : "—";
        const visitsDur  = c.avg_visits_during != null ? fmtNum(c.avg_visits_during, 1) : "—";

        html += `
          <div class="club-card">
            <div class="club-card-header">
              <div class="club-card-name">${escHtml(c.club_name || "—")}</div>
              <div class="club-card-shop">${escHtml(shop)}</div>
            </div>
            <div class="club-card-metrics">
              <div class="club-metric active-metric">
                <div class="club-metric-value">${fmtNum(active)}</div>
                <div class="club-metric-label">Active</div>
              </div>
              <div class="club-metric inactive-metric">
                <div class="club-metric-value">${fmtNum(inactive)}</div>
                <div class="club-metric-label">Non-Active</div>
              </div>
              <div class="club-metric">
                <div class="club-metric-value">${fmtNum(total)}</div>
                <div class="club-metric-label">Total</div>
              </div>
              <div class="club-metric">
                <div class="club-metric-value">${activePct}%</div>
                <div class="club-metric-label">Active Rate</div>
              </div>
            </div>
            <div class="club-card-detail">
              <div class="club-detail-row">
                <span>Avg Visits Before Joining</span><span>${visitsPre}</span>
              </div>
              <div class="club-detail-row">
                <span>Avg Visits During Membership</span><span>${visitsDur}</span>
              </div>
              <div class="club-detail-row">
                <span>Avg Spend During Membership</span><span>${fmtCurrency(avgDuring, 0)}</span>
              </div>
            </div>
          </div>`;
      });
    });

    html += `</div>`;
    clubSection.innerHTML = html;
    wrap.appendChild(clubSection);
  }

  /* ── Business Breakdown (reservation-based) ──────── */
  if (bizRows.length > 0) {
    const bizSection = document.createElement("div");
    bizSection.className = "wineclub-section";

    const maxBizSignup = Math.max(...bizRows.map(r => r.visit_day_signups || 0), 1);

    let tbl = `
      <div class="section-header">
        <div class="section-title">Wine Club by Business</div>
        <div class="section-count">${bizRows.length} businesses</div>
      </div>
      <div class="data-table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>Business</th>
            <th class="num-cell">Reservations</th>
            <th class="num-cell wc-col">Active Members at Visit</th>
            <th class="num-cell wc-col">Visit-Day Signups</th>
            <th class="num-cell wc-col">Conv %</th>
            <th class="num-cell wc-col">Post-Visit Signups</th>
            <th class="num-cell wc-col">Conv %</th>
          </tr>
        </thead>
        <tbody>
          ${bizRows.map(row => {
            const res    = row.reservation_count   || 0;
            const active = row.active_at_visit     || 0;
            const vd     = row.visit_day_signups   || 0;
            const pv     = row.post_visit_signups  || 0;
            const barW   = Math.round((vd / maxBizSignup) * 80);
            const vdRate = res > 0 ? fmtPct(row.reservations_with_signup, res) : "—";
            const pvRate = res > 0 ? fmtPct(row.reservations_with_post_signup, res) : "—";
            return `<tr>
              <td style="font-weight:500">${escHtml(row.business_name || "—")}</td>
              <td class="num-cell">${fmtNum(res)}</td>
              <td class="num-cell wc-col">${fmtNum(active)}</td>
              <td class="num-cell wc-col">
                <div class="inline-bar-wrap">
                  <span>${fmtNum(vd)}</span>
                  <div class="inline-bar wine-bar" style="width:${barW}px"></div>
                </div>
              </td>
              <td class="num-cell wc-col">${vdRate}</td>
              <td class="num-cell wc-col">${fmtNum(pv)}</td>
              <td class="num-cell wc-col">${pvRate}</td>
            </tr>`;
          }).join("")}
        </tbody>
      </table></div>`;
    bizSection.innerHTML = tbl;
    wrap.appendChild(bizSection);
  }
}

/* ═══════════════════════════════════════════════════════════
   CUSTOMER LIFETIME VALUE TAB
═══════════════════════════════════════════════════════════ */
async function loadClv() {
  try {
    const res = await fetch(`${UI_SERVER}/api/clv`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filters: buildFilters() }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.lastClvData = data;
    renderClv(data);
  } catch (err) {
    console.error("[loadClv]", err);
    const content = document.getElementById("clvContent");
    if (content) content.innerHTML = `<div class="error-state" style="margin:20px">⚠️ ${escHtml(err.message)}</div>`;
  }
}

function renderClv(data) {
  const container = document.getElementById("clvContent");
  if (!container || !data) return;
  container.innerHTML = "";

  const wrap = document.createElement("div");
  wrap.className = "clv-container";
  container.appendChild(wrap);

  const totals    = data.totals     || {};
  const shopRows  = data.shop_rows  || [];
  const prePeriods = data.pre_periods || {};

  const custCount     = totals.customer_count   || 0;
  const avgLtv        = totals.avg_ltv          || 0;
  const totalLtv      = totals.total_ltv        || 0;
  const avgVisits     = totals.avg_visits       || 0;
  const avgWc         = totals.avg_wc_count     || 0;
  const avgPreVisits  = totals.avg_pre_membership_visits || 0;

  /* ── KPI Cards ────────────────────────────────────── */
  const kpiGrid = document.createElement("div");
  kpiGrid.className = "kpi-grid";
  [
    { label: "Customers",                value: fmtNum(custCount)                              },
    { label: "Avg Lifetime Value",       value: fmtCurrency(avgLtv),          cls: "spend"     },
    { label: "Total Lifetime Value",     value: fmtCurrency(totalLtv),        cls: "spend"     },
    { label: "Avg Hospitality Visits",   value: fmtNum(avgVisits, 1)                           },
    { label: "Avg Wine Club Memberships",value: fmtNum(avgWc, 1),             cls: "wine"      },
    { label: "Avg Pre-Membership Visits",value: fmtNum(avgPreVisits, 1),      cls: ""          },
  ].forEach(k => {
    kpiGrid.innerHTML += `
      <div class="kpi-card ${k.cls || ""}">
        <div class="kpi-label">${escHtml(k.label)}</div>
        <div class="kpi-value">${escHtml(k.value)}</div>
      </div>`;
  });
  wrap.appendChild(kpiGrid);

  /* ── Channel Breakdown ────────────────────────────── */
  const channels = [
    { key: "ecommerce",  label: "E-Commerce",       avgKey: "avg_ecommerce",    totalKey: "total_ecommerce" },
    { key: "club",       label: "Club",              avgKey: "avg_club",         totalKey: "total_club" },
    { key: "hospitality",label: "Hospitality",       avgKey: "avg_hospitality",  totalKey: "total_hospitality" },
    { key: "corporate",  label: "Corporate Sales",   avgKey: "avg_corporate",    totalKey: "total_corporate" },
  ];

  const channelSection = document.createElement("div");
  channelSection.className = "clv-section";
  const maxChannel = Math.max(...channels.map(c => totals[c.totalKey] || 0), 1);

  let channelHtml = `
    <div class="section-header">
      <div class="section-title">Lifetime Value by Channel</div>
      <div class="section-count">All-time brand totals</div>
    </div>
    <div class="data-table-wrap">
    <table class="data-table">
      <thead><tr>
        <th>Channel</th>
        <th class="num-cell">Avg per Customer</th>
        <th class="num-cell">Total</th>
        <th class="num-cell">% of Total</th>
        <th style="width:120px"></th>
      </tr></thead>
      <tbody>`;

  channels.forEach(c => {
    const avg   = totals[c.avgKey]   || 0;
    const total = totals[c.totalKey] || 0;
    const pct   = totalLtv > 0 ? ((total / totalLtv) * 100).toFixed(1) : "0";
    const barW  = Math.round((total / maxChannel) * 100);
    channelHtml += `<tr>
      <td style="font-weight:600">${escHtml(c.label)}</td>
      <td class="num-cell">${fmtCurrency(avg)}</td>
      <td class="num-cell"><strong>${fmtCurrencyShort(total)}</strong></td>
      <td class="num-cell">${pct}%</td>
      <td><div class="spend-cat-bar-wrap"><div class="spend-cat-bar" style="width:${barW}%"></div></div></td>
    </tr>`;
  });

  channelHtml += `<tr class="total-row">
    <td><strong>Total</strong></td>
    <td class="num-cell"><strong>${fmtCurrency(avgLtv)}</strong></td>
    <td class="num-cell"><strong>${fmtCurrencyShort(totalLtv)}</strong></td>
    <td class="num-cell"><strong>100%</strong></td>
    <td></td>
  </tr></tbody></table></div>`;

  channelSection.innerHTML = channelHtml;
  wrap.appendChild(channelSection);

  /* ── During Membership Avg Spend ──────────────────── */
  const duringChannels = [
    { key: "avg_during_ecommerce",   label: "E-Commerce" },
    { key: "avg_during_club",        label: "Club" },
    { key: "avg_during_hospitality", label: "Hospitality" },
    { key: "avg_during_corporate",   label: "Corporate Sales" },
  ];
  const duringTotal = duringChannels.reduce((s, c) => s + (totals[c.key] || 0), 0);

  if (duringTotal > 0) {
    const duringSection = document.createElement("div");
    duringSection.className = "clv-section";
    const maxDuring = Math.max(...duringChannels.map(c => totals[c.key] || 0), 1);

    let dHtml = `
      <div class="section-header">
        <div class="section-title">Avg Spend During Membership</div>
        <div class="section-count">Per customer, while club member</div>
      </div>
      <div class="data-table-wrap">
      <table class="data-table">
        <thead><tr>
          <th>Channel</th>
          <th class="num-cell">Avg per Customer</th>
          <th class="num-cell">% of Total</th>
          <th style="width:120px"></th>
        </tr></thead>
        <tbody>`;

    duringChannels.forEach(c => {
      const val = totals[c.key] || 0;
      const pct = duringTotal > 0 ? ((val / duringTotal) * 100).toFixed(1) : "0";
      const barW = Math.round((val / maxDuring) * 100);
      dHtml += `<tr>
        <td style="font-weight:600">${escHtml(c.label)}</td>
        <td class="num-cell">${fmtCurrency(val)}</td>
        <td class="num-cell">${pct}%</td>
        <td><div class="spend-cat-bar-wrap"><div class="spend-cat-bar" style="width:${barW}%"></div></div></td>
      </tr>`;
    });

    dHtml += `<tr class="total-row">
      <td><strong>Total</strong></td>
      <td class="num-cell"><strong>${fmtCurrency(duringTotal)}</strong></td>
      <td class="num-cell"><strong>100%</strong></td>
      <td></td>
    </tr></tbody></table></div>`;

    duringSection.innerHTML = dHtml;
    wrap.appendChild(duringSection);
  }

  /* ── Pre-Period Comparison (6m / 12m / 24m) ────────── */
  const pre6m  = prePeriods.avg_pre_6m  || 0;
  const pre12m = prePeriods.avg_pre_12m || 0;
  const pre24m = prePeriods.avg_pre_24m || 0;

  if (pre6m > 0 || pre12m > 0 || pre24m > 0) {
    const preSection = document.createElement("div");
    preSection.className = "clv-section";

    const preChannels = ["ecomm", "club", "hosp", "corp"];
    const preLabels   = { ecomm: "E-Commerce", club: "Club", hosp: "Hospitality", corp: "Corporate" };

    let pHtml = `
      <div class="section-header">
        <div class="section-title">Pre-Membership Avg Spend</div>
        <div class="section-count">Avg customer spend before joining club</div>
      </div>
      <div class="data-table-wrap">
      <table class="data-table">
        <thead><tr>
          <th>Channel</th>
          <th class="num-cell">6 Month</th>
          <th class="num-cell">12 Month</th>
          <th class="num-cell">24 Month</th>
        </tr></thead>
        <tbody>`;

    preChannels.forEach(ch => {
      const v6  = prePeriods[`avg_pre_${ch}_6m`]  || 0;
      const v12 = prePeriods[`avg_pre_${ch}_12m`] || 0;
      const v24 = prePeriods[`avg_pre_${ch}_24m`] || 0;
      pHtml += `<tr>
        <td style="font-weight:600">${escHtml(preLabels[ch])}</td>
        <td class="num-cell">${fmtCurrency(v6)}</td>
        <td class="num-cell">${fmtCurrency(v12)}</td>
        <td class="num-cell">${fmtCurrency(v24)}</td>
      </tr>`;
    });

    pHtml += `<tr class="total-row">
      <td><strong>Total</strong></td>
      <td class="num-cell"><strong>${fmtCurrency(pre6m)}</strong></td>
      <td class="num-cell"><strong>${fmtCurrency(pre12m)}</strong></td>
      <td class="num-cell"><strong>${fmtCurrency(pre24m)}</strong></td>
    </tr></tbody></table></div>`;

    preSection.innerHTML = pHtml;
    wrap.appendChild(preSection);
  }

  /* ── Shop/Brand Breakdown ─────────────────────────── */
  if (shopRows.length > 1) {
    const shopSection = document.createElement("div");
    shopSection.className = "clv-section";
    const maxShopLtv = Math.max(...shopRows.map(r => r.total_ltv || 0), 1);

    let sHtml = `
      <div class="section-header">
        <div class="section-title">Lifetime Value by Brand</div>
        <div class="section-count">${shopRows.length} brands</div>
      </div>
      <div class="data-table-wrap">
      <table class="data-table">
        <thead><tr>
          <th>Brand</th>
          <th class="num-cell">Customers</th>
          <th class="num-cell">Avg LTV</th>
          <th class="num-cell">Total LTV</th>
          <th class="num-cell">Avg Visits</th>
          <th class="num-cell">Avg WC</th>
          <th style="width:100px"></th>
        </tr></thead>
        <tbody>`;

    shopRows.forEach(r => {
      const barW = Math.round(((r.total_ltv || 0) / maxShopLtv) * 100);
      sHtml += `<tr>
        <td style="font-weight:500">${escHtml(r.shop_name || "—")}</td>
        <td class="num-cell">${fmtNum(r.customer_count)}</td>
        <td class="num-cell">${fmtCurrency(r.avg_ltv)}</td>
        <td class="num-cell"><strong>${fmtCurrencyShort(r.total_ltv)}</strong></td>
        <td class="num-cell">${fmtNum(r.avg_visits, 1)}</td>
        <td class="num-cell">${fmtNum(r.avg_wc_count, 1)}</td>
        <td><div class="spend-cat-bar-wrap"><div class="spend-cat-bar" style="width:${barW}%"></div></div></td>
      </tr>`;
    });

    sHtml += `</tbody></table></div>`;
    shopSection.innerHTML = sHtml;
    wrap.appendChild(shopSection);
  }
}

/* ═══════════════════════════════════════════════════════════
   VERIFICATION LOG
═══════════════════════════════════════════════════════════ */
let _verificationAutoRefresh = null;

async function loadVerificationLog() {
  try {
    const res  = await fetch("/api/verification-log");
    const data = await res.json();
    renderVerificationLog(data);
  } catch (err) {
    console.error("[verification]", err);
    const el = document.getElementById("verificationContent");
    if (el) el.innerHTML = `<div class="tab-loading"><span>Error loading log: ${escHtml(err.message)}</span></div>`;
  }
}

function renderVerificationLog(data) {
  const wrap = document.getElementById("verificationContent");
  if (!wrap) return;
  wrap.innerHTML = "";

  const { summary, entries } = data;

  /* ── Toolbar ──────────────────────────────────────────── */
  const toolbar = document.createElement("div");
  toolbar.className = "verify-toolbar";
  toolbar.innerHTML = `
    <button class="verify-btn" onclick="loadVerificationLog()" title="Refresh log">↻ Refresh</button>
    <button class="verify-btn verify-btn-danger" onclick="clearVerificationLog()" title="Clear all log entries">✕ Clear Log</button>
    <label class="verify-auto-label">
      <input type="checkbox" id="verifyAutoRefresh" onchange="toggleVerifyAutoRefresh(this.checked)"
        ${_verificationAutoRefresh ? "checked" : ""}>
      Auto-refresh (5s)
    </label>
  `;
  wrap.appendChild(toolbar);

  /* ── Summary KPI Cards ───────────────────────────────── */
  const s = summary;
  const summaryEl = document.createElement("div");
  summaryEl.className = "verify-summary";
  const cards = [
    { label: "Total Calls",  value: s.total_calls,   cls: "" },
    { label: "Succeeded",    value: s.ok,             cls: "verify-ok" },
    { label: "Errors",       value: s.errors,         cls: s.errors > 0 ? "verify-err" : "" },
    { label: "Timeouts",     value: s.timeouts,       cls: s.timeouts > 0 ? "verify-err" : "" },
    { label: "Running",      value: s.running,        cls: s.running > 0 ? "verify-run" : "" },
    { label: "Total Time",   value: fmtDuration(s.total_time_ms), cls: "" },
    { label: "Total Rows",   value: fmtNum(s.total_rows), cls: "" },
  ];
  summaryEl.innerHTML = cards.map(c => `
    <div class="verify-kpi ${c.cls}">
      <div class="verify-kpi-value">${c.value}</div>
      <div class="verify-kpi-label">${c.label}</div>
    </div>`).join("");
  wrap.appendChild(summaryEl);

  /* ── No entries ──────────────────────────────────────── */
  if (!entries || entries.length === 0) {
    const empty = document.createElement("div");
    empty.className = "verify-section";
    empty.innerHTML = `<div class="verify-empty">No queries logged yet — run an analysis to populate the log</div>`;
    wrap.appendChild(empty);
    return;
  }

  /* ── Log Entries ─────────────────────────────────────── */
  const tableSection = document.createElement("div");
  tableSection.className = "verify-section";

  let html = `
    <div class="section-header">
      <div class="section-title">Query Log</div>
      <div class="section-count">${entries.length} entries (newest first)</div>
    </div>
    <div class="verify-entries">`;

  entries.forEach((e, idx) => {
    const statusCls = e.status === "ok" ? "verify-status-ok"
                    : e.status === "error" ? "verify-status-err"
                    : e.status === "timeout" ? "verify-status-timeout"
                    : "verify-status-running";
    const statusIcon = e.status === "ok" ? "✓"
                     : e.status === "error" ? "✗"
                     : e.status === "timeout" ? "⏱"
                     : "⟳";
    const elapsed = e.elapsed_ms != null ? fmtDuration(e.elapsed_ms) : "…";
    const kindLabel = e.kind === "query" ? "SQL Query"
                    : e.kind === "schema" ? "Schema Fetch"
                    : e.kind === "list_tables" ? "List Tables"
                    : e.kind === "discover" ? "Discover Tables"
                    : e.kind;

    html += `
      <div class="verify-entry ${statusCls}" onclick="toggleVerifyDetail(this)">
        <div class="verify-entry-header">
          <span class="verify-seq">#${e.seq}</span>
          <span class="verify-status-badge ${statusCls}">${statusIcon} ${e.status}</span>
          <span class="verify-kind">${kindLabel}</span>
          ${e.table ? `<span class="verify-table">⊞ ${escHtml(e.table)}</span>` : ""}
          ${e.job_id ? `<span class="verify-job">Job: ${escHtml(e.job_id)}</span>` : ""}
          <span class="verify-elapsed">${elapsed}</span>
          ${e.row_count != null ? `<span class="verify-rows">${fmtNum(e.row_count)} rows</span>` : ""}
          <span class="verify-toggle">▸</span>
        </div>
        <div class="verify-detail" style="display:none">
          <table class="verify-detail-table">
            <tr><th>Started</th><td>${escHtml(e.started_at || "")}</td></tr>
            <tr><th>Finished</th><td>${escHtml(e.finished_at || "—")}</td></tr>
            <tr><th>Elapsed</th><td>${elapsed}</td></tr>
            <tr><th>Database</th><td>${escHtml(e.database || "")}</td></tr>
            ${e.table ? `<tr><th>Table</th><td>${escHtml(e.table)}</td></tr>` : ""}
            ${e.job_id ? `<tr><th>Job ID</th><td><code>${escHtml(e.job_id)}</code></td></tr>` : ""}
            <tr><th>Caller</th><td><code>${escHtml(e.caller || "")}</code></td></tr>
            ${e.row_count != null ? `<tr><th>Row Count</th><td>${fmtNum(e.row_count)}</td></tr>` : ""}
            ${e.col_count != null ? `<tr><th>Column Count</th><td>${e.col_count}</td></tr>` : ""}
            ${e.columns ? `<tr><th>Columns</th><td class="verify-cols"><code>${escHtml(e.columns.join(", "))}</code></td></tr>` : ""}
            ${e.sql ? `<tr><th>SQL</th><td><pre class="verify-sql">${escHtml(e.sql)}</pre></td></tr>` : ""}
            ${e.error ? `<tr><th>Error</th><td class="verify-error-text">${escHtml(e.error)}</td></tr>` : ""}
            ${e.traceback ? `<tr><th>Traceback</th><td><pre class="verify-traceback">${escHtml(e.traceback)}</pre></td></tr>` : ""}
          </table>
        </div>
      </div>`;
  });

  html += `</div>`;
  tableSection.innerHTML = html;
  wrap.appendChild(tableSection);
}

function toggleVerifyDetail(entryEl) {
  const detail = entryEl.querySelector(".verify-detail");
  const toggle = entryEl.querySelector(".verify-toggle");
  if (!detail) return;
  const open = detail.style.display !== "none";
  detail.style.display = open ? "none" : "block";
  if (toggle) toggle.textContent = open ? "▸" : "▾";
}

async function clearVerificationLog() {
  try {
    await fetch("/api/verification-log?clear=1");
    await loadVerificationLog();
  } catch (err) {
    console.error("[verification] clear error:", err);
  }
}

function toggleVerifyAutoRefresh(on) {
  if (_verificationAutoRefresh) {
    clearInterval(_verificationAutoRefresh);
    _verificationAutoRefresh = null;
  }
  if (on) {
    _verificationAutoRefresh = setInterval(() => {
      if (state.activeTab === "verification") loadVerificationLog();
    }, 5000);
  }
}

function fmtDuration(ms) {
  if (ms == null) return "—";
  if (ms < 1000) return `${ms}ms`;
  const secs = (ms / 1000).toFixed(1);
  if (ms < 60000) return `${secs}s`;
  const mins = Math.floor(ms / 60000);
  const remSecs = ((ms % 60000) / 1000).toFixed(0);
  return `${mins}m ${remSecs}s`;
}

/* ═══════════════════════════════════════════════════════════
   BOOT
═══════════════════════════════════════════════════════════ */
document.addEventListener("DOMContentLoaded", () => {
  init().catch(err => console.error("[init]", err));
});
