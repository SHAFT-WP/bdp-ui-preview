import {
  DELIVERY_MODE_LABELS,
  designLoftOrDtosProfile,
} from "../../../AG/bombing/bomb-delivery-planner/bomb-delivery-planner-v1.1.mjs";
import {
  BDP_DESIGN_3D_V1_1B,
  computeDesignPlaybackState,
  CONDITION_COLORS,
  renderBdpDesign3dView,
} from "../../../AG/bombing/bomb-delivery-planner/view/bdp-design-3d-view-v1.1b.mjs";
import {
  BDP_DESIGN_EVENT_LABELS,
  BDP_DESIGN_EVENTS,
  buildBdpFlightPathV1_1b,
} from "../../../AG/bombing/bomb-delivery-planner/view/bdp-flight-path-v1.1b.mjs";
import { renderBdpProfileViewV1_1b } from "../../../AG/bombing/bomb-delivery-planner/view/bdp-profile-view-v1.1b.mjs";
import { formatDeg, formatFt, formatNm, formatSec } from "../../../common/ui/display-precision-v1.1.mjs?v=1.1";
import { buildComparisonTableModel, CONDITION_NUMBERS } from "./bdp-condition-adapter-v1.1b.mjs";

// BDP Beta (v1.1.b) Design Tab (owner 2026-12-29):
// 1) BDP 3D View (Slant / Top / Side, #1-#4 overlap, Start/End point selection, Simultaneous/Sequential Play)
// 2) Designer Angle Recommendation Panel (Option B: Max Range / Min Exposure + Apply to Condition #n)
// 3) 2D Profile Variables Comparison Table (#1-#4 highlight toggles, conditional Mode col, mobile sticky through #)
// 4) 2D Profiles (#1-#4) with bottom summary metrics box

const START_CHOICES = [
  BDP_DESIGN_EVENTS.ROLL_IN_MINUS_3,
  BDP_DESIGN_EVENTS.BOMB_RELEASE,
  BDP_DESIGN_EVENTS.BOMB_IMPACT,
];

const END_CHOICES = [
  BDP_DESIGN_EVENTS.BOMB_RELEASE,
  BDP_DESIGN_EVENTS.BOMB_IMPACT,
  BDP_DESIGN_EVENTS.SEM,
];

const EVENT_ORDER = {
  [BDP_DESIGN_EVENTS.ROLL_IN_MINUS_3]: 0,
  [BDP_DESIGN_EVENTS.BOMB_RELEASE]: 1,
  [BDP_DESIGN_EVENTS.BOMB_IMPACT]: 2,
  [BDP_DESIGN_EVENTS.SEM]: 3,
};

function esc(text) {
  return String(text ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
}

export function mountBdpDesignTab({ host, getState, onApplyRecommendedAngle }) {
  const state = {
    active: false,
    viewMode: "SLANT",
    orbit: { ...BDP_DESIGN_3D_V1_1B.defaultOrbit },
    zoom: 1,
    pan: { x: 0, y: 0 },
    overlapSelected: new Set([1, 2, 3, 4]),
    tableSelected: new Set([1, 2, 3, 4]),
    startEvent: BDP_DESIGN_EVENTS.ROLL_IN_MINUS_3,
    endEvent: BDP_DESIGN_EVENTS.SEM,
    playMode: "SIMULTANEOUS",
    playSpeed: 1,
    playing: false,
    clockSec: null,
    totalDurationSec: 1,
    rafId: null,
    lastFrameMs: 0,
    // Designer recommendation state (Option B)
    designerCondition: 1,
    designerPriority: "MAX_RANGE",
    designerTargetRangeNm: "",
    designerOutput: null,
    designerError: null,
  };

  host.innerHTML = `
    <div class="design-stack">
      <section class="design-card" aria-label="BDP 3D View">
        <div class="design-card-head">
          <h3>BDP 3D View</h3>
          <div class="design-pill-group" role="group" aria-label="3D Camera View">
            <button type="button" class="design-btn active" data-3d-view="SLANT">Slant</button>
            <button type="button" class="design-btn" data-3d-view="TOP">Top</button>
            <button type="button" class="design-btn" data-3d-view="SIDE">Side</button>
            <button type="button" class="design-btn" data-3d-zoom="out" aria-label="Zoom out">−</button>
            <button type="button" class="design-btn" data-3d-zoom="in" aria-label="Zoom in">+</button>
            <button type="button" class="design-btn" data-3d-reset>Reset</button>
          </div>
        </div>

        <div class="design-toolbar">
          <div class="design-pill-group" role="group" aria-label="Overlap conditions">
            <span class="design-label">Overlap</span>
            ${CONDITION_NUMBERS.map((n) => `<button type="button" class="design-cond-btn active" style="--cond-color:${CONDITION_COLORS[n]}" data-3d-cond="${n}" aria-pressed="true">#${n}</button>`).join("")}
          </div>
          <div class="design-pill-group">
            <span class="design-label">Start</span>
            <select class="design-select" data-3d-start aria-label="Drawing start point">
              ${START_CHOICES.map((ev) => `<option value="${ev}">${BDP_DESIGN_EVENT_LABELS[ev]}</option>`).join("")}
            </select>
            <span class="design-label">End</span>
            <select class="design-select" data-3d-end aria-label="Drawing end point">
              ${END_CHOICES.map((ev) => `<option value="${ev}"${ev === BDP_DESIGN_EVENTS.SEM ? " selected" : ""}>${BDP_DESIGN_EVENT_LABELS[ev]}</option>`).join("")}
            </select>
          </div>
          <div class="design-pill-group" role="group" aria-label="Play mode">
            <span class="design-label">Play Mode</span>
            <button type="button" class="design-btn active" data-play-mode="SIMULTANEOUS">Simultaneous</button>
            <button type="button" class="design-btn" data-play-mode="SEQUENTIAL">Sequential</button>
          </div>
        </div>

        <div class="design-3d-shell" data-3d-shell>
          <svg data-3d-svg viewBox="0 0 920 520" role="img" aria-label="BDP Design 3D View"></svg>
        </div>

        <div class="design-play-bar">
          <button type="button" class="design-btn" data-play-toggle>Play</button>
          <button type="button" class="design-btn" data-play-speed>1×</button>
          <input type="range" min="0" max="10" step="0.05" value="0" data-play-slider aria-label="3D playback time">
          <button type="button" class="design-btn" data-play-off title="Return to static full view">Static</button>
          <span class="design-time-readout" data-play-readout>Static</span>
        </div>
      </section>

      <section class="design-card" aria-label="2D Profile Variables Comparison Table">
        <div class="design-card-head">
          <h3>2D Profile Variables</h3>
          <div class="design-pill-group" role="group" aria-label="Highlight conditions in table">
            <span class="design-label">Conditions</span>
            ${CONDITION_NUMBERS.map((n) => `<button type="button" class="design-cond-btn active" style="--cond-color:${CONDITION_COLORS[n]}" data-table-cond="${n}" aria-pressed="true">#${n}</button>`).join("")}
          </div>
        </div>
        <div class="compare-table-scroll" data-compare-table-host></div>
      </section>

      <section class="design-card" aria-label="2D Profiles">
        <div class="design-card-head">
          <h3>2D Profiles</h3>
          <span class="design-label" data-profiles-hint>Highlighted conditions</span>
        </div>
        <div class="design-profiles-grid" data-profiles-host></div>
      </section>

      <details class="design-card" open>
        <summary class="design-card-head" style="cursor:pointer;list-style:none">
          <h3>Loft / DTOS Angle Designer (Max Range · Min Exposure)</h3>
          <span class="design-label">Auto-sweep 1°–45°</span>
        </summary>
        <div class="designer-rec-bar">
          <span class="design-label">Condition</span>
          <select class="design-select" data-designer-cond aria-label="Target condition for recommendation">
            ${CONDITION_NUMBERS.map((n) => `<option value="${n}">Condition #${n}</option>`).join("")}
          </select>
          <div class="design-pill-group" role="group" aria-label="Designer priority">
            <button type="button" class="design-btn active" data-designer-priority="MAX_RANGE">Max Range</button>
            <button type="button" class="design-btn" data-designer-priority="MIN_EXPOSURE">Min Exposure</button>
          </div>
          <label class="design-pill-group" data-designer-target-wrap hidden>
            <span class="design-label">Target Min Range (S)</span>
            <input type="text" inputmode="decimal" class="design-select" style="width:68px" placeholder="95% auto" data-designer-target>
            <span class="design-label">NM</span>
          </label>
          <button type="button" class="design-btn active" data-designer-run>Calculate</button>
          <button type="button" class="design-btn" data-designer-apply hidden>Apply Angle</button>
        </div>
        <div data-designer-body></div>
      </details>
    </div>
  `;

  const svg3d = host.querySelector("[data-3d-svg]");
  const shell3d = host.querySelector("[data-3d-shell]");
  const startSel = host.querySelector("[data-3d-start]");
  const endSel = host.querySelector("[data-3d-end]");
  const playToggle = host.querySelector("[data-play-toggle]");
  const playSpeedBtn = host.querySelector("[data-play-speed]");
  const playSlider = host.querySelector("[data-play-slider]");
  const playReadout = host.querySelector("[data-play-readout]");
  const tableHost = host.querySelector("[data-compare-table-host]");
  const profilesHost = host.querySelector("[data-profiles-host]");
  const designerCondSel = host.querySelector("[data-designer-cond]");
  const designerTargetWrap = host.querySelector("[data-designer-target-wrap]");
  const designerTargetInput = host.querySelector("[data-designer-target]");
  const designerApplyBtn = host.querySelector("[data-designer-apply]");
  const designerBody = host.querySelector("[data-designer-body]");

  function activeNumbers(set) {
    const appState = getState();
    const count = appState.count;
    return CONDITION_NUMBERS.filter((n) => n <= count && set.has(n));
  }

  function build3dEntries() {
    const appState = getState();
    const nums = activeNumbers(state.overlapSelected);
    const out = [];
    for (const n of nums) {
      const cond = appState.conditions[n];
      if (!cond?.solved?.ok) continue;
      try {
        const path = buildBdpFlightPathV1_1b(cond.solved.result, { rollDirection: cond.input.rollDirection ?? "RIGHT" });
        const modeLabel = DELIVERY_MODE_LABELS[cond.input.deliveryMode] ?? cond.input.deliveryMode;
        out.push({
          number: n,
          color: CONDITION_COLORS[n],
          deliveryMode: cond.input.deliveryMode,
          label: `#${n} ${modeLabel}`,
          path,
        });
      } catch {
        // Skip unrenderable condition
      }
    }
    return out;
  }

  function render3dOnly() {
    const entries = build3dEntries();
    const { playback } = renderBdpDesign3dView(svg3d, entries, {
      viewMode: state.viewMode,
      orbit: state.orbit,
      zoom: state.zoom,
      pan: state.pan,
      startEvent: state.startEvent,
      endEvent: state.endEvent,
      playMode: state.playMode,
      clockSec: state.clockSec,
    });
    state.totalDurationSec = playback.totalDurationSec;
    playSlider.max = String(playback.totalDurationSec.toFixed(2));
    if (state.clockSec === null) {
      playSlider.value = "0";
      playReadout.textContent = "Static";
    } else {
      playSlider.value = String(Math.min(playback.totalDurationSec, state.clockSec).toFixed(2));
      playReadout.textContent = `${state.clockSec.toFixed(1)} / ${playback.totalDurationSec.toFixed(1)} s`;
    }
  }

  function stopPlay() {
    state.playing = false;
    if (state.rafId !== null) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    playToggle.textContent = "Play";
    playToggle.classList.remove("active");
  }

  function stepPlay(nowMs) {
    if (!state.playing) return;
    const dt = state.lastFrameMs ? Math.min(0.1, (nowMs - state.lastFrameMs) / 1000) : 0;
    state.lastFrameMs = nowMs;
    state.clockSec = (state.clockSec ?? 0) + dt * state.playSpeed;
    if (state.clockSec >= state.totalDurationSec) {
      state.clockSec = state.totalDurationSec;
      render3dOnly();
      stopPlay();
      return;
    }
    render3dOnly();
    state.rafId = requestAnimationFrame(stepPlay);
  }

  function startPlay() {
    if (state.clockSec === null || state.clockSec >= state.totalDurationSec - 0.05) {
      state.clockSec = 0;
    }
    state.playing = true;
    state.lastFrameMs = 0;
    playToggle.textContent = "Pause";
    playToggle.classList.add("active");
    state.rafId = requestAnimationFrame(stepPlay);
  }

  function renderComparisonTable() {
    const appState = getState();
    const nums = activeNumbers(state.tableSelected);
    if (!nums.length) {
      tableHost.innerHTML = `<p style="padding:12px;margin:0;color:#64748b;font-size:12px">하이라이트된 조건(#1–#4)을 선택하세요.</p>`;
      return;
    }
    const model = buildComparisonTableModel(appState.conditions, nums);
    const stickyClass = (col) => {
      if (!col.sticky) return "";
      const edge = col.stickyIndex === model.stickyCount - 1 ? " sticky-edge" : "";
      return `sticky-col-${col.stickyIndex}${edge}`;
    };
    const thead = `<thead><tr>${model.columns.map((c) => `<th class="${stickyClass(c)}">${esc(c.label)}</th>`).join("")}</tr></thead>`;
    const tbody = `<tbody>${model.rows.map((row) => `<tr>${model.columns.map((c) => {
      const val = c.key === "number"
        ? `<span class="cond-chip" style="background:${row.color}">${esc(row.cells[c.key])}</span>`
        : esc(row.cells[c.key]);
      return `<td class="${stickyClass(c)}">${val}</td>`;
    }).join("")}</tr>`).join("")}</tbody>`;
    tableHost.innerHTML = `<table class="compare-table" data-sticky-cols="${model.stickyCount}">${thead}${tbody}</table>`;
  }

  function renderProfiles() {
    const appState = getState();
    const nums = activeNumbers(state.tableSelected);
    profilesHost.replaceChildren();
    if (!nums.length) {
      profilesHost.innerHTML = `<p style="margin:0;color:#64748b;font-size:12px">표시할 조건을 선택하세요.</p>`;
      return;
    }
    for (const n of nums) {
      const cond = appState.conditions[n];
      const card = document.createElement("div");
      card.className = "profile-item-card";
      const modeLabel = DELIVERY_MODE_LABELS[cond.input.deliveryMode] ?? cond.input.deliveryMode;
      const head = document.createElement("div");
      head.className = "profile-item-head";
      head.innerHTML = `<span><span class="cond-chip" style="background:${CONDITION_COLORS[n]};margin-right:6px">#${n}</span>${esc(modeLabel)} Profile</span><span class="status ${cond.solved?.ok ? (cond.solved.status === "WARNING" ? "warn" : "ok") : "bad"}">${esc(cond.solved?.status ?? "INVALID")}</span>`;
      card.append(head);

      if (!cond.solved?.ok) {
        const err = document.createElement("p");
        err.className = "bdp-warning-banner error";
        err.textContent = cond.solved?.error ?? "Calculation invalid";
        card.append(err);
      } else {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        const rendered = renderBdpProfileViewV1_1b(svg, cond.solved.result, {
          aircraftNumber: n,
          color: CONDITION_COLORS[n],
        });
        card.append(svg);

        if (rendered?.metrics) {
          const box = document.createElement("div");
          box.className = "profile-metrics-box";
          const colHtml = (items) => `<div class="profile-metrics-col">${items.map((it) => `<div class="profile-metric-row"><span>${esc(it.label)}</span><strong>${esc(it.value)}</strong></div>`).join("")}</div>`;
          box.innerHTML = colHtml(rendered.metrics.left) + colHtml(rendered.metrics.right);
          card.append(box);
        }
      }
      profilesHost.append(card);
    }
  }

  function runDesignerRecommendation() {
    const appState = getState();
    const n = Math.min(appState.count, Math.max(1, Number(designerCondSel.value) || 1));
    state.designerCondition = n;
    const cond = appState.conditions[n];
    if (!cond || (cond.input.deliveryMode !== "LOFT" && cond.input.deliveryMode !== "DTOS")) {
      state.designerOutput = null;
      state.designerError = `Condition #${n}은 ${DELIVERY_MODE_LABELS[cond?.input?.deliveryMode] ?? "Dive/Level"} 모드입니다. Loft 또는 DTOS 조건을 선택하세요.`;
      renderDesignerBody();
      return;
    }
    try {
      const targetVal = designerTargetInput.value.trim();
      const targetMinRangeSlantNm = state.designerPriority === "MIN_EXPOSURE" && targetVal !== "" ? Number(targetVal) : null;
      const req = {
        ...cond.solved?.request,
        deliveryMode: cond.input.deliveryMode,
        priority: state.designerPriority,
        ...(Number.isFinite(targetMinRangeSlantNm) && targetMinRangeSlantNm > 0 ? { targetMinRangeSlantNm } : {}),
        weaponId: cond.input.weaponId,
        targetElevationMslFt: Number(cond.input.targetElevationMslFt) || 0,
        initialAltitudeMslFt: Number(cond.input.rollInAltitudeLinked ? cond.input.initialAltitudeMslFt : cond.input.rollInAltitudeMslFt),
        initialSpeedMode: cond.input.initialSpeedMode || "CAS",
        initialSpeedValue: Number(cond.input.initialSpeedValue),
        angleOffDeg: Number(cond.input.angleOffDeg) || 0,
        loftG: Number(cond.input.loftG) || 4,
        loftHoldTimeSec: Math.round(Number(cond.input.loftHoldTimeSec) || 0),
        semEnd: cond.input.semEnd || "LEVEL",
        semTurnType: cond.input.semTurnType || "SLICE",
        semTurnDirection: cond.input.semTurnDirection || "LEFT",
        semTurnDeg: Number(cond.input.semTurnDeg ?? 180),
        semTurnG: Number(cond.input.semTurnG) || 4,
        semTurnBankDeg: Number(cond.input.semTurnBankDeg) || 120,
        csemTargetFpaDeg: Number(cond.input.csemTargetFpaDeg) || 30,
        ...(cond.input.deliveryMode === "DTOS" ? { diveAngleDeg: Number(cond.input.diveAngleDeg) || 20, trackingTimeSec: Number(cond.input.trackingTimeSec ?? 5) } : {}),
      };
      state.designerOutput = designLoftOrDtosProfile(req);
      state.designerError = null;
    } catch (err) {
      state.designerOutput = null;
      state.designerError = err?.message ?? String(err);
    }
    renderDesignerBody();
  }

  function renderDesignerBody() {
    if (state.designerError) {
      designerApplyBtn.hidden = true;
      designerBody.innerHTML = `<p class="bdp-warning-banner">${esc(state.designerError)}</p>`;
      return;
    }
    const out = state.designerOutput;
    if (!out) {
      designerApplyBtn.hidden = true;
      designerBody.innerHTML = `<p style="margin:0;color:#64748b;font-size:12px">Loft/DTOS 조건을 고른 뒤 <b>Calculate</b>를 누르면 1°–45° 스윕 후 최적 각도를 추천합니다.</p>`;
      return;
    }
    const p = out.result.public;
    const isDtoss = out.deliveryMode === "DTOS";
    const prefix = isDtoss ? "Toss" : "Loft";
    designerApplyBtn.hidden = false;
    designerApplyBtn.textContent = `Apply ${Math.round(out.recommendedAngleDeg)}° to #${state.designerCondition}`;

    const keyAngles = new Set([10, 15, 20, 25, 30, 35, 40, 45, Math.round(out.recommendedAngleDeg)]);
    const sweepRows = out.sweep.filter((pt) => keyAngles.has(pt.angleDeg));

    designerBody.innerHTML = `
      <div class="designer-rec-summary">
        <div class="designer-kpi"><span>Recommended ${prefix} Angle</span><strong>${formatDeg(out.recommendedAngleDeg)}°</strong></div>
        <div class="designer-kpi"><span>Min Target Range (S)</span><strong>${formatNm(p.minTargetRangeSlantNm)} NM</strong></div>
        <div class="designer-kpi"><span>${prefix} Apex</span><strong>${formatFt(p.aircraftApexAltitudeMslFt)} ft MSL</strong></div>
        <div class="designer-kpi"><span>Bomb Range / TOF</span><strong>${formatNm(p.bombRangeNm)} NM · ${formatSec(p.bombTofSec)} s</strong></div>
      </div>
      <div class="compare-table-scroll">
        <table class="designer-sweep-table">
          <thead><tr><th>${prefix} Angle</th><th>Min Target Range (S)</th><th>Bomb Range</th><th>${prefix} Distance</th><th>${prefix} Apex</th><th>Exposure</th></tr></thead>
          <tbody>
            ${sweepRows.map((pt) => `<tr class="${pt.angleDeg === Math.round(out.recommendedAngleDeg) ? "recommended" : ""}">
              <td>${pt.angleDeg}°${pt.angleDeg === Math.round(out.recommendedAngleDeg) ? " ★" : ""}</td>
              <td>${formatNm(pt.minTargetRangeSlantNm)} NM</td>
              <td>${formatNm(pt.bombRangeNm)} NM</td>
              <td>${formatNm(pt.loftDistanceNm)} NM</td>
              <td>${formatFt(pt.apexAltitudeMslFt)} ft</td>
              <td>${pt.exposureTimeSec.toFixed(1)} s</td>
            </tr>`).join("")}
          </tbody>
        </table>
      </div>
    `;
  }

  function syncConditionButtons() {
    const { count } = getState();
    host.querySelectorAll("[data-3d-cond]").forEach((btn) => {
      const n = Number(btn.dataset["3dCond"]);
      btn.hidden = n > count;
      const on = state.overlapSelected.has(n);
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-pressed", String(on));
    });
    host.querySelectorAll("[data-table-cond]").forEach((btn) => {
      const n = Number(btn.dataset.tableCond);
      btn.hidden = n > count;
      const on = state.tableSelected.has(n);
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-pressed", String(on));
    });
    [...designerCondSel.options].forEach((opt) => {
      opt.hidden = Number(opt.value) > count;
    });
    if (Number(designerCondSel.value) > count) designerCondSel.value = "1";
  }

  function refresh() {
    syncConditionButtons();
    render3dOnly();
    renderComparisonTable();
    renderProfiles();
    renderDesignerBody();
  }

  // ---- UI event wiring -----------------------------------------------------------------------------------------
  host.querySelectorAll("[data-3d-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.viewMode = btn.dataset["3dView"];
      host.querySelectorAll("[data-3d-view]").forEach((b) => b.classList.toggle("active", b === btn));
      state.pan = { x: 0, y: 0 };
      render3dOnly();
    });
  });

  host.querySelectorAll("[data-3d-zoom]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const factor = btn.dataset["3dZoom"] === "in" ? 1.25 : 1 / 1.25;
      state.zoom = Math.max(0.5, Math.min(8, state.zoom * factor));
      render3dOnly();
    });
  });

  host.querySelector("[data-3d-reset]").addEventListener("click", () => {
    state.orbit = { ...BDP_DESIGN_3D_V1_1B.defaultOrbit };
    state.zoom = 1;
    state.pan = { x: 0, y: 0 };
    render3dOnly();
  });

  host.querySelectorAll("[data-3d-cond]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const n = Number(btn.dataset["3dCond"]);
      if (state.overlapSelected.has(n)) state.overlapSelected.delete(n);
      else state.overlapSelected.add(n);
      syncConditionButtons();
      render3dOnly();
    });
  });

  host.querySelectorAll("[data-table-cond]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const n = Number(btn.dataset.tableCond);
      if (state.tableSelected.has(n)) state.tableSelected.delete(n);
      else state.tableSelected.add(n);
      syncConditionButtons();
      renderComparisonTable();
      renderProfiles();
    });
  });

  function enforceEventOrder(changed) {
    if (EVENT_ORDER[state.startEvent] >= EVENT_ORDER[state.endEvent]) {
      if (changed === "start") {
        const nextEnd = END_CHOICES.find((ev) => EVENT_ORDER[ev] > EVENT_ORDER[state.startEvent]) ?? BDP_DESIGN_EVENTS.SEM;
        state.endEvent = nextEnd;
        endSel.value = nextEnd;
      } else {
        const nextStart = [...START_CHOICES].reverse().find((ev) => EVENT_ORDER[ev] < EVENT_ORDER[state.endEvent]) ?? BDP_DESIGN_EVENTS.ROLL_IN_MINUS_3;
        state.startEvent = nextStart;
        startSel.value = nextStart;
      }
    }
  }

  startSel.addEventListener("change", () => {
    state.startEvent = startSel.value;
    enforceEventOrder("start");
    stopPlay();
    state.clockSec = null;
    render3dOnly();
  });

  endSel.addEventListener("change", () => {
    state.endEvent = endSel.value;
    enforceEventOrder("end");
    stopPlay();
    state.clockSec = null;
    render3dOnly();
  });

  host.querySelectorAll("[data-play-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.playMode = btn.dataset.playMode;
      host.querySelectorAll("[data-play-mode]").forEach((b) => b.classList.toggle("active", b === btn));
      stopPlay();
      state.clockSec = null;
      render3dOnly();
    });
  });

  playToggle.addEventListener("click", () => {
    if (state.playing) stopPlay();
    else startPlay();
  });

  playSpeedBtn.addEventListener("click", () => {
    state.playSpeed = state.playSpeed === 1 ? 2 : 1;
    playSpeedBtn.textContent = `${state.playSpeed}×`;
  });

  playSlider.addEventListener("input", () => {
    stopPlay();
    state.clockSec = Number(playSlider.value);
    render3dOnly();
  });

  host.querySelector("[data-play-off]").addEventListener("click", () => {
    stopPlay();
    state.clockSec = null;
    render3dOnly();
  });

  // Pointer orbit (SLANT) / pan (TOP & SIDE or Shift+drag) & wheel zoom
  let dragging = false;
  let lastPt = null;
  shell3d.addEventListener("pointerdown", (ev) => {
    dragging = true;
    lastPt = { x: ev.clientX, y: ev.clientY, shift: ev.shiftKey };
    shell3d.setPointerCapture(ev.pointerId);
  });
  shell3d.addEventListener("pointermove", (ev) => {
    if (!dragging || !lastPt) return;
    const dx = ev.clientX - lastPt.x;
    const dy = ev.clientY - lastPt.y;
    lastPt = { x: ev.clientX, y: ev.clientY, shift: ev.shiftKey };
    if (state.viewMode === "SLANT" && !ev.shiftKey) {
      state.orbit = {
        azimuthDeg: (state.orbit.azimuthDeg - dx * 0.45 + 360) % 360,
        elevationDeg: Math.max(0, Math.min(90, state.orbit.elevationDeg + dy * 0.35)),
      };
    } else {
      state.pan = { x: state.pan.x + dx, y: state.pan.y + dy };
    }
    render3dOnly();
  });
  shell3d.addEventListener("pointerup", () => { dragging = false; lastPt = null; });
  shell3d.addEventListener("pointercancel", () => { dragging = false; lastPt = null; });
  shell3d.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
    state.zoom = Math.max(0.5, Math.min(8, state.zoom * factor));
    render3dOnly();
  }, { passive: false });

  // Designer recommendation controls (Option B)
  host.querySelectorAll("[data-designer-priority]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.designerPriority = btn.dataset.designerPriority;
      host.querySelectorAll("[data-designer-priority]").forEach((b) => b.classList.toggle("active", b === btn));
      designerTargetWrap.hidden = state.designerPriority !== "MIN_EXPOSURE";
    });
  });

  host.querySelector("[data-designer-run]").addEventListener("click", runDesignerRecommendation);
  designerApplyBtn.addEventListener("click", () => {
    if (!state.designerOutput) return;
    onApplyRecommendedAngle?.(state.designerCondition, Math.round(state.designerOutput.recommendedAngleDeg));
  });

  return {
    activate() {
      state.active = true;
      refresh();
    },
    deactivate() {
      state.active = false;
      stopPlay();
    },
    refresh,
    captureState() {
      return {
        viewMode: state.viewMode,
        startEvent: state.startEvent,
        endEvent: state.endEvent,
        playMode: state.playMode,
        overlapSelected: [...state.overlapSelected],
        tableSelected: [...state.tableSelected],
      };
    },
    restoreState(saved) {
      if (!saved) return;
      if (BDP_DESIGN_3D_V1_1B.views.includes(saved.viewMode)) state.viewMode = saved.viewMode;
      if (START_CHOICES.includes(saved.startEvent)) state.startEvent = saved.startEvent;
      if (END_CHOICES.includes(saved.endEvent)) state.endEvent = saved.endEvent;
      if (BDP_DESIGN_3D_V1_1B.playModes.includes(saved.playMode)) state.playMode = saved.playMode;
      if (Array.isArray(saved.overlapSelected)) state.overlapSelected = new Set(saved.overlapSelected);
      if (Array.isArray(saved.tableSelected)) state.tableSelected = new Set(saved.tableSelected);
      startSel.value = state.startEvent;
      endSel.value = state.endEvent;
      host.querySelectorAll("[data-3d-view]").forEach((b) => b.classList.toggle("active", b.dataset["3dView"] === state.viewMode));
      host.querySelectorAll("[data-play-mode]").forEach((b) => b.classList.toggle("active", b.dataset.playMode === state.playMode));
      refresh();
    },
  };
}
