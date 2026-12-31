import {
  DELIVERY_MODE_LABELS,
  designLoftOrDtosProfile,
} from "../../../AG/bombing/bomb-delivery-planner/bomb-delivery-planner-v1.1.mjs";
import {
  BDP_3D_VIEW_V0_1,
  bdp3dGestureInit,
  bdp3dGestureStep,
  renderBdp3dView,
  zoomAbout,
} from "../../../AG/bombing/bomb-delivery-planner/view/bdp-3d-view-v1.1.mjs?v=1.1";
import { flightStateAt } from "../../../AG/bombing/bomb-delivery-planner/view/bdp-flight-path-v1.1.mjs?v=1.1";
import {
  BDP_DESIGN_EVENT_LABELS,
  BDP_DESIGN_EVENTS,
  buildBdpFlightPathV1_1b,
  toOffset3dPathV1_1b,
} from "../../../AG/bombing/bomb-delivery-planner/view/bdp-flight-path-v1.1b.mjs";
import {
  renderBdpOverlapProfileViewV1_1b,
  renderBdpProfileViewV1_1b,
} from "../../../AG/bombing/bomb-delivery-planner/view/bdp-profile-view-v1.1b.mjs";
import { installSvgLegend } from "../../../common/diagram/svg-legend-v1.1.mjs?v=1.1";
import { formatDeg, formatFt, formatNm, formatSec } from "../../../common/ui/display-precision-v1.1.mjs?v=1.1";
import { AIRCRAFT_COLORS } from "../shared/flight-ui-v1.1.mjs?v=1.1";
import { buildComparisonTableModel, CONDITION_NUMBERS } from "./bdp-condition-adapter-v1.1b.mjs";

// BDP Beta (v1.1.b) Design Tab — built directly on Offset FE's real bdp-3d-view-v1.1,
// bdp3dGestureStep, installSvgLegend, .bdp-flight-layout, .time-dial, and .input-panel styling.
//
// 1) BDP 3D View: real F-16 3D shaded mesh, bomb outline, 1 s bank lines, fragment dome, double-click focus,
//    0.5 s hold-pan, pinch/wheel zoom, Aircraft size, Bank line, Offset legend box + Design presets
//    (Slant / Top / Side, #1-#4 Overlap, Start/End point clip, Simultaneous / Sequential Play)
//    + thin vertical dashed key-point reference drop lines.
// 2) 2D Profile Variables Comparison Table (#1-#4 highlight toggles, conditional Mode col, mobile sticky through #).
// 3) 2D Profiles: SEM checkbox (default Off; SEM + halved F-16 when checked), Overlap 2D Profile first (synced with 3D #1-#4),
//    followed by individual #1-#4 2D Profiles with Offset .diagram-legend-box under every drawing.
// 4) Loft / DTOS Angle Designer (Option B: Max Range / Min Exposure + Apply to #n).

const ALL_START_CHOICES = [
  BDP_DESIGN_EVENTS.ROLL_IN_MINUS_3,
  BDP_DESIGN_EVENTS.BOMB_RELEASE,
  BDP_DESIGN_EVENTS.BOMB_IMPACT,
  BDP_DESIGN_EVENTS.SEM,
];

const ALL_END_CHOICES = [
  BDP_DESIGN_EVENTS.BOMB_RELEASE,
  BDP_DESIGN_EVENTS.BOMB_IMPACT,
  BDP_DESIGN_EVENTS.SEM,
  BDP_DESIGN_EVENTS.LATEST,
];

const CAMERA_PRESETS = Object.freeze({
  SLANT: Object.freeze({ azimuthDeg: 60, elevationDeg: 15 }),
  TOP: Object.freeze({ azimuthDeg: 180, elevationDeg: 89 }),
  SIDE: Object.freeze({ azimuthDeg: 90, elevationDeg: 1 }),
});

// Key point colors matching bdp-diagrams-panel-v1.1.mjs (Offset / POP-UP / BOX / Wheel FEs).
const KEY_POINT_COLORS = Object.freeze({
  start: "#7d8b99",
  rollIn: "#c247c2",
  track: "#176dac",
  loft: "#c9a227",
  toss: "#c9a227",
  release: "#087b4c",
  impact: "#d64545",
  semEnd: "#7048b6",
});

function esc(text) {
  return String(text ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
}

export function mountBdpDesignTab({ host, getState, onApplyRecommendedAngle }) {
  const { width: w3, height: h3 } = BDP_3D_VIEW_V0_1.canvas;
  const aircraftScales = BDP_3D_VIEW_V0_1.aircraftScaleOptions
    .map((v) => `<option value="${v}">${v}×</option>`)
    .join("");

  const state = {
    active: false,
    viewMode: "SLANT",
    orbit: { ...CAMERA_PRESETS.SLANT },
    zoom: 1,
    pan: { x: 0, y: 0 },
    focus: null,
    aircraftScale: null,
    bankLineScale: 0.25,
    gesture: bdp3dGestureInit(),
    panHint: false,
    holdTimer: null,
    lastRendered3d: null,
    refEventTimes: null,
    overlapSelected: new Set([1, 2, 3, 4]),
    tableSelected: new Set([1, 2, 3, 4]),
    showProfileSem: false,
    startEvent: BDP_DESIGN_EVENTS.ROLL_IN_MINUS_3,
    endEvent: BDP_DESIGN_EVENTS.LATEST,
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
    designerOutput: null,
    designerError: null,
  };

  host.innerHTML = `
    <div class="design-stack">
      <details class="input-panel bdp-diagram" open data-design-panel="3d">
        <summary>
          BDP 3D Profile
          <span class="bdp-view-tools design-summary-tools">
            <button class="capture-button view-toggle" type="button" data-3d-view="SLANT" aria-pressed="true">Slant</button>
            <button class="capture-button view-toggle" type="button" data-3d-view="TOP" aria-pressed="false">Top</button>
            <button class="capture-button view-toggle" type="button" data-3d-view="SIDE" aria-pressed="false">Side</button>
            <button class="capture-button" type="button" data-3d-reset title="Back to default view (camera, zoom, pan, focus)">Reset View</button>
            <button class="capture-button" type="button" data-3d-zoom="out" aria-label="Zoom out">−</button>
            <button class="capture-button diagram-scale-output" type="button" data-3d-zoom="reset" aria-label="Zoom 100%">100%</button>
            <button class="capture-button" type="button" data-3d-zoom="in" aria-label="Zoom in">+</button>
          </span>
        </summary>

        <div class="bdp-flight-layout" style="--bdp-aspect:${w3}/${h3}">
          <div class="diagram-actions bdp-flight-menus">
            <div class="diagram-action-row">
              <span class="diagram-control-label">Overlap</span>
              ${CONDITION_NUMBERS.map((n) => `<button class="capture-button view-toggle design-cond-pill" type="button" style="--aircraft-color:${AIRCRAFT_COLORS[n]}" data-3d-cond="${n}" aria-pressed="true">#${n}</button>`).join("")}
              <label class="diagram-control-label" style="display:inline-flex;align-items:center;gap:4px">Start
                <select class="design-inline-select" data-3d-start aria-label="Drawing start point">
                  <option value="${BDP_DESIGN_EVENTS.ROLL_IN_MINUS_3}" selected>${BDP_DESIGN_EVENT_LABELS[BDP_DESIGN_EVENTS.ROLL_IN_MINUS_3]}</option>
                  <option value="${BDP_DESIGN_EVENTS.BOMB_RELEASE}">${BDP_DESIGN_EVENT_LABELS[BDP_DESIGN_EVENTS.BOMB_RELEASE]}</option>
                  <option value="${BDP_DESIGN_EVENTS.SEM}">${BDP_DESIGN_EVENT_LABELS[BDP_DESIGN_EVENTS.SEM]}</option>
                  <option value="${BDP_DESIGN_EVENTS.BOMB_IMPACT}">${BDP_DESIGN_EVENT_LABELS[BDP_DESIGN_EVENTS.BOMB_IMPACT]}</option>
                </select>
              </label>
              <label class="diagram-control-label" style="display:inline-flex;align-items:center;gap:4px">End
                <select class="design-inline-select" data-3d-end aria-label="Drawing end point">
                  <option value="${BDP_DESIGN_EVENTS.BOMB_RELEASE}">${BDP_DESIGN_EVENT_LABELS[BDP_DESIGN_EVENTS.BOMB_RELEASE]}</option>
                  <option value="${BDP_DESIGN_EVENTS.SEM}">${BDP_DESIGN_EVENT_LABELS[BDP_DESIGN_EVENTS.SEM]}</option>
                  <option value="${BDP_DESIGN_EVENTS.BOMB_IMPACT}">${BDP_DESIGN_EVENT_LABELS[BDP_DESIGN_EVENTS.BOMB_IMPACT]}</option>
                  <option value="${BDP_DESIGN_EVENTS.LATEST}" selected>${BDP_DESIGN_EVENT_LABELS[BDP_DESIGN_EVENTS.LATEST]}</option>
                </select>
              </label>
              <span class="diagram-control-label">Play</span>
              <button class="capture-button view-toggle" type="button" data-play-mode="SIMULTANEOUS" aria-pressed="true">Simultaneous</button>
              <button class="capture-button view-toggle" type="button" data-play-mode="SEQUENTIAL" aria-pressed="false">Sequential</button>
            </div>
            <div class="diagram-action-row">
              <label class="diagram-control-label" style="display:inline-flex;align-items:center;gap:5px">Aircraft
                <select class="design-inline-select" data-3d-aircraft-scale aria-label="Aircraft size (times actual)">
                  <option value="auto" selected>Auto</option>${aircraftScales}
                </select>
              </label>
              <label class="diagram-control-label" style="display:inline-flex;align-items:center;gap:5px">Bank line
                <select class="design-inline-select" data-3d-bank-line aria-label="Bank line length">
                  <option value="1">1×</option>
                  <option value="0.5">0.5×</option>
                  <option value="0.25" selected>0.25×</option>
                  <option value="0.2">0.2×</option>
                  <option value="0">Off</option>
                </select>
              </label>
              <span class="diagram-control-label" data-3d-focus-hint>Drag: turn · Hold 0.5 s, then drag: pan · Pinch / wheel: zoom · Double-click: centre on it</span>
            </div>
          </div>

          <div class="bdp-diagram-canvas bdp-flight-canvas">
            <svg class="bdp-3d-svg" data-3d-svg viewBox="0 0 ${w3} ${h3}" role="img" aria-label="BDP Design 3D Profile" style="touch-action:none;cursor:grab;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none"></svg>
          </div>

          <div class="bdp-flight-time">
            <div class="diagram-action-row time-dial" data-time-dial="design-3d" role="group" aria-label="3D playback time">
              <span class="diagram-control-label">Time</span>
              <button class="capture-button time-dial-play" type="button" data-play-toggle aria-pressed="false">Play</button>
              <button class="capture-button time-dial-speed" type="button" data-play-speed title="Play speed: 1× / 2×">1×</button>
              <span class="time-dial-track" style="position:relative;display:inline-flex;align-items:center;align-self:center;height:24px">
                <input class="time-dial-range" type="range" min="0" max="10" step="0.05" value="0" data-play-slider aria-label="3D playback time">
                <span data-time-marks style="position:absolute;left:0;right:0;top:0;bottom:0;pointer-events:none"></span>
              </span>
              <button class="capture-button diagram-scale-output time-dial-output" type="button" data-play-output aria-pressed="false" title="Press to reset to static">Off</button>
            </div>
            <div class="diagram-action-row time-dial-points" data-time-points data-3d-keypoints role="group" aria-label="Key points: move the time there" style="display:flex;flex-wrap:wrap;width:auto;max-width:100%;gap:4px;margin-top:4px"></div>
          </div>
        </div>

        <svg class="diagram-legend-box" data-3d-legend role="img" aria-label="BDP 3D Profile legend" hidden></svg>
      </details>

      <details class="input-panel" open data-design-panel="table">
        <summary>
          2D Profile Variables
          <span class="design-summary-tools">
            <span class="diagram-control-label">Conditions</span>
            ${CONDITION_NUMBERS.map((n) => `<button class="capture-button view-toggle design-cond-pill" type="button" style="--aircraft-color:${AIRCRAFT_COLORS[n]}" data-table-cond="${n}" aria-pressed="true">#${n}</button>`).join("")}
          </span>
        </summary>
        <div class="input-panel-body">
          <div class="compare-table-scroll" data-compare-table-host></div>
        </div>
      </details>

      <details class="input-panel" open data-design-panel="profiles">
        <summary>2D Profiles (Overlap · #1–#4)</summary>
        <div class="input-panel-body">
          <div class="design-profiles-toolbar">
            <label class="design-sem-check" title="체크 시 2D 프로파일에 SEM 기동과 끝단 F-16 표시">
              <input type="checkbox" data-2d-sem> SEM
            </label>
            <span class="diagram-control-label">Overlap</span>
            ${CONDITION_NUMBERS.map((n) => `<button class="capture-button view-toggle design-cond-pill" type="button" style="--aircraft-color:${AIRCRAFT_COLORS[n]}" data-2d-overlap-cond="${n}" aria-pressed="true">#${n}</button>`).join("")}
          </div>
          <div class="design-profiles-grid" data-profiles-host></div>
        </div>
      </details>

      <details class="input-panel" open data-design-panel="designer">
        <summary>Loft / DTOS Angle Designer (Max Range · Min Exposure)</summary>
        <div class="input-panel-body">
          <div class="diagram-action-row" style="margin-bottom:8px">
            <label class="diagram-control-label" style="display:inline-flex;align-items:center;gap:5px">Condition
              <select class="design-inline-select" data-designer-cond aria-label="Target condition">
                ${CONDITION_NUMBERS.map((n) => `<option value="${n}">Condition #${n}</option>`).join("")}
              </select>
            </label>
            <button class="capture-button view-toggle" type="button" data-designer-priority="MAX_RANGE" aria-pressed="true">Max Range</button>
            <button class="capture-button view-toggle" type="button" data-designer-priority="MIN_EXPOSURE" aria-pressed="false">Min Exposure</button>
            <label class="diagram-control-label" data-designer-target-wrap hidden style="display:inline-flex;align-items:center;gap:4px">Target Min Range (S)
              <input type="text" inputmode="decimal" class="design-inline-select" style="width:68px" placeholder="95% auto" data-designer-target> NM
            </label>
            <button class="btn" type="button" data-designer-run>Calculate</button>
            <button class="btn" type="button" data-designer-apply hidden>Apply Angle</button>
          </div>
          <div data-designer-body></div>
        </div>
      </details>
    </div>
  `;

  const svg3d = host.querySelector("[data-3d-svg]");
  const legend3d = host.querySelector("[data-3d-legend]");
  const zoomOutLabel = host.querySelector('[data-3d-zoom="reset"]');
  const focusHint = host.querySelector("[data-3d-focus-hint]");
  const startSel = host.querySelector("[data-3d-start]");
  const endSel = host.querySelector("[data-3d-end]");
  const aircraftScaleSel = host.querySelector("[data-3d-aircraft-scale]");
  const bankLineSel = host.querySelector("[data-3d-bank-line]");
  const playToggle = host.querySelector("[data-play-toggle]");
  const playSpeedBtn = host.querySelector("[data-play-speed]");
  const playSlider = host.querySelector("[data-play-slider]");
  const timeMarksHost = host.querySelector("[data-time-marks]");
  const playOutput = host.querySelector("[data-play-output]");
  const keypointsHost = host.querySelector("[data-3d-keypoints]");
  const tableHost = host.querySelector("[data-compare-table-host]");
  const sem2dCheckbox = host.querySelector("[data-2d-sem]");
  const profilesHost = host.querySelector("[data-profiles-host]");
  const designerCondSel = host.querySelector("[data-designer-cond]");
  const designerTargetWrap = host.querySelector("[data-designer-target-wrap]");
  const designerTargetInput = host.querySelector("[data-designer-target]");
  const designerApplyBtn = host.querySelector("[data-designer-apply]");
  const designerBody = host.querySelector("[data-designer-body]");

  let legend3dHandle = null;
  const profileLegends = new WeakMap();

  function setLegend(box, items, notes = [], columns = 0) {
    if (!box) return;
    const key = JSON.stringify([items ?? [], notes ?? [], columns ?? 0]);
    if (box.dataset.legendKey === key) return;
    if (box === legend3d) {
      legend3dHandle?.destroy();
      legend3dHandle = null;
    } else {
      profileLegends.get(box)?.destroy();
      profileLegends.delete(box);
    }
    box.dataset.legendKey = key;
    box.toggleAttribute("hidden", !items?.length);
    if (items?.length) {
      const handle = installSvgLegend(box, items, notes ?? [], { columns });
      if (box === legend3d) legend3dHandle = handle;
      else profileLegends.set(box, handle);
    }
  }

  function activeNumbers(set) {
    const appState = getState();
    return CONDITION_NUMBERS.filter((n) => n <= appState.count && set.has(n));
  }

  function chronologicalTailOrder(evTimes) {
    const tImp = evTimes?.[BDP_DESIGN_EVENTS.BOMB_IMPACT];
    const tSem = evTimes?.[BDP_DESIGN_EVENTS.SEM];
    if (Number.isFinite(tImp) && Number.isFinite(tSem) && tSem < tImp - 1e-3) {
      return [BDP_DESIGN_EVENTS.SEM, BDP_DESIGN_EVENTS.BOMB_IMPACT];
    }
    return [BDP_DESIGN_EVENTS.BOMB_IMPACT, BDP_DESIGN_EVENTS.SEM];
  }

  function syncEventSelectOrder(evTimes) {
    state.refEventTimes = evTimes ?? null;
    const [earlier, later] = chronologicalTailOrder(evTimes);
    const startOpts = [
      BDP_DESIGN_EVENTS.ROLL_IN_MINUS_3,
      BDP_DESIGN_EVENTS.BOMB_RELEASE,
      earlier,
    ];
    const endOpts = [
      BDP_DESIGN_EVENTS.BOMB_RELEASE,
      earlier,
      later,
      BDP_DESIGN_EVENTS.LATEST,
    ];
    const startKey = startOpts.join("|");
    if (startSel.dataset.optKey !== startKey) {
      startSel.dataset.optKey = startKey;
      startSel.innerHTML = startOpts
        .map((ev) => `<option value="${ev}">${BDP_DESIGN_EVENT_LABELS[ev]}</option>`)
        .join("");
    }
    if (!startOpts.includes(state.startEvent)) state.startEvent = BDP_DESIGN_EVENTS.ROLL_IN_MINUS_3;
    startSel.value = state.startEvent;

    const endKey = endOpts.join("|");
    if (endSel.dataset.optKey !== endKey) {
      endSel.dataset.optKey = endKey;
      endSel.innerHTML = endOpts
        .map((ev) => `<option value="${ev}">${BDP_DESIGN_EVENT_LABELS[ev]}</option>`)
        .join("");
    }
    if (!endOpts.includes(state.endEvent)) state.endEvent = BDP_DESIGN_EVENTS.LATEST;
    endSel.value = state.endEvent;
  }

  function build3dSceneData() {
    const appState = getState();
    const nums = activeNumbers(state.overlapSelected);
    const items = [];
    let cursor = 0;
    let maxSpan = 0;
    let refEventTimes = null;
    for (const n of nums) {
      const cond = appState.conditions[n];
      if (!cond?.solved?.ok) continue;
      try {
        const rawPath = buildBdpFlightPathV1_1b(cond.solved.result, { rollDirection: cond.input.rollDirection ?? "RIGHT" });
        if (!refEventTimes) refEventTimes = rawPath.events;
        const timeOffset = state.playMode === "SEQUENTIAL" ? cursor : 0;
        const offsetPath = toOffset3dPathV1_1b(rawPath, {
          result: cond.solved.result,
          startEvent: state.startEvent,
          endEvent: state.endEvent,
          timeOffsetSec: timeOffset,
        });
        if (state.playMode === "SEQUENTIAL") cursor += offsetPath.window.spanSec;
        else maxSpan = Math.max(maxSpan, offsetPath.window.spanSec);

        const modeLabel = DELIVERY_MODE_LABELS[cond.input.deliveryMode] ?? cond.input.deliveryMode;
        items.push({
          number: n,
          modeLabel,
          path: offsetPath,
          at: (tt) => {
            if (tt === null || !Number.isFinite(tt)) return null;
            if (state.playMode === "SEQUENTIAL" && tt < offsetPath.startT - 1e-6) return null;
            return flightStateAt(offsetPath, Math.min(offsetPath.endT, Math.max(offsetPath.startT, tt)));
          },
        });
      } catch {
        // Skip invalid path
      }
    }
    const totalDurationSec = Math.max(0.5, state.playMode === "SEQUENTIAL" ? cursor : maxSpan);
    return { items, totalDurationSec, refEventTimes };
  }

  function collectKeyPointsForItem(item, totalDurationSec, prefix = "") {
    const path = item.path;
    const ev = path.events;
    const mode = path.deliveryMode;
    const startLabel = state.startEvent === BDP_DESIGN_EVENTS.ROLL_IN_MINUS_3
      ? "Roll-in −3 s"
      : (BDP_DESIGN_EVENT_LABELS[state.startEvent] ?? "Start");
    const hasRollInPhase = path.samples?.some((s) => s.phase === "roll-in");
    const raw = [];
    if (state.startEvent === BDP_DESIGN_EVENTS.ROLL_IN_MINUS_3) {
      raw.push({ key: `${prefix}start`, label: `${prefix}${startLabel}`, t: ev.start, color: KEY_POINT_COLORS.start });
    }
    if (hasRollInPhase && Number.isFinite(ev.rollIn) && ev.rollIn >= ev.start - 0.01) {
      if (!raw.some((p) => Math.abs(p.t - ev.rollIn) <= 0.05)) {
        raw.push({ key: `${prefix}rollIn`, label: `${prefix}Roll-in`, t: ev.rollIn, color: KEY_POINT_COLORS.rollIn });
      }
    }
    if ((mode === "DIVE" || mode === "DTOS") && Number.isFinite(ev.track) && ev.track >= ev.start - 0.01) {
      if (!raw.some((p) => Math.abs(p.t - ev.track) <= 0.05)) {
        raw.push({ key: `${prefix}track`, label: `${prefix}Track`, t: ev.track, color: KEY_POINT_COLORS.track });
      }
    }
    if ((mode === "LOFT" || mode === "DTOS") && Number.isFinite(ev.loftOrToss) && ev.loftOrToss >= ev.start - 0.01) {
      if (!raw.some((p) => Math.abs(p.t - ev.loftOrToss) <= 0.05)) {
        raw.push({
          key: `${prefix}${mode === "DTOS" ? "toss" : "loft"}`,
          label: `${prefix}${mode === "DTOS" ? "Toss Pt" : "Loft Pt"}`,
          t: ev.loftOrToss,
          color: mode === "DTOS" ? KEY_POINT_COLORS.toss : KEY_POINT_COLORS.loft,
        });
      }
    }
    raw.push(
      { key: `${prefix}release`, label: `${prefix}Release`, t: ev.release, color: KEY_POINT_COLORS.release },
      { key: `${prefix}impact`, label: `${prefix}Impact`, t: ev.impact, color: KEY_POINT_COLORS.impact },
    );
    if (mode !== "LEVEL" && Number.isFinite(ev.sem) && ev.sem > ev.release + 0.05) {
      raw.push({ key: `${prefix}semEnd`, label: `${prefix}SEM End`, t: ev.sem, color: KEY_POINT_COLORS.semEnd });
    }
    return raw
      .filter((p) => Number.isFinite(p.t) && p.t >= -0.01 && p.t <= totalDurationSec + 0.05)
      .sort((a, b) => a.t - b.t);
  }

  function renderKeypoints(sceneData) {
    if (!sceneData.items.length) {
      timeMarksHost?.replaceChildren();
      keypointsHost.replaceChildren();
      keypointsHost.dataset.kpKey = "";
      return;
    }
    const total = sceneData.totalDurationSec;
    const pts = state.playMode === "SEQUENTIAL" && sceneData.items.length > 1
      ? sceneData.items.flatMap((it) => collectKeyPointsForItem(it, total, `#${it.number} `))
      : collectKeyPointsForItem(sceneData.items[0], total, "");

    const key = `${total.toFixed(2)}|` + pts.map((p) => `${p.key}:${p.label}:${p.t.toFixed(2)}:${p.color}`).join("|");
    if (keypointsHost.dataset.kpKey === key) return;
    keypointsHost.dataset.kpKey = key;

    // Vertical bars on the play slider track — exact same format as bdp-diagrams-panel-v1.1.mjs (other FEs).
    if (timeMarksHost) {
      const ticks = total > 0 ? pts.map((p) => {
        const frac = Math.min(1, Math.max(0, p.t / total));
        const tick = document.createElement("span");
        tick.dataset.timeMark = p.key;
        tick.title = p.label;
        tick.setAttribute(
          "style",
          `position:absolute;top:0;bottom:0;width:3px;margin-left:-1.5px;border-radius:2px;left:calc(8px + ${(frac * 100).toFixed(2)}% - ${(frac * 16).toFixed(2)}px);background:${p.color};opacity:.9`,
        );
        return tick;
      }) : [];
      timeMarksHost.replaceChildren(...ticks);
    }

    // Matching key-point buttons with 4px color-coded left border — exact same format as other FEs.
    keypointsHost.replaceChildren(...pts.map((p) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "capture-button";
      btn.dataset.timePoint = p.key;
      btn.dataset.kpTime = Math.min(total, Math.max(0, p.t)).toFixed(2);
      btn.title = `Move the time to ${p.label}`;
      btn.setAttribute("style", `min-height:26px;padding:2px 8px;font-size:11px;border-left:4px solid ${p.color}`);
      btn.textContent = p.label;
      return btn;
    }));
  }

  function render3dOnly() {
    const sceneData = build3dSceneData();
    syncEventSelectOrder(sceneData.refEventTimes);
    state.totalDurationSec = sceneData.totalDurationSec;
    playSlider.max = String(sceneData.totalDurationSec.toFixed(2));
    renderKeypoints(sceneData);

    if (!sceneData.items.length) {
      svg3d.replaceChildren();
      setLegend(legend3d, [], []);
      playOutput.textContent = "Off";
      playOutput.setAttribute("aria-pressed", "false");
      return;
    }

    const ref = sceneData.items[0];
    const fleet = sceneData.items.map(({ number, path, at }) => ({ number, path, at }));
    const panHint = state.panHint;

    const rendered = renderBdp3dView(svg3d, ref.path, {
      orbit: state.orbit,
      zoom: state.zoom,
      pan: state.pan,
      focus: state.focus,
      panHint,
      aircraftScale: state.aircraftScale,
      bankLineScale: state.bankLineScale,
      bombDashed: true,
      timeSec: state.clockSec,
      aircraft: { number: ref.number },
      fleet,
      title: "BDP 3D Profile",
    });
    state.lastRendered3d = rendered;
    zoomOutLabel.textContent = `${Math.round((rendered.zoom ?? state.zoom) * 100)}%`;

    // Replace "Aircraft #n" legend labels with "Condition #n (Mode)" while keeping Offset legend grammar
    const modeByNum = new Map(sceneData.items.map((it) => [it.number, it.modeLabel]));
    const legendItems = (rendered.legend ?? []).map((item) => {
      const m = /^Aircraft #(\d+)$/.exec(item.label);
      if (m) {
        const num = Number(m[1]);
        return { ...item, label: `Condition #${num} (${modeByNum.get(num) ?? ""})` };
      }
      return item;
    });
    const notes = [
      `Window: ${BDP_DESIGN_EVENT_LABELS[state.startEvent]} → ${BDP_DESIGN_EVENT_LABELS[state.endEvent]} · Play: ${state.playMode === "SEQUENTIAL" ? "Sequential" : "Simultaneous"}`,
      ...(rendered.legendNotes ?? []),
    ];
    setLegend(legend3d, legendItems, notes, 0);

    if (state.focus) {
      focusHint.textContent = `Centred on ${state.focus.label} · Double-click empty space or Reset View to release`;
    } else {
      focusHint.textContent = "Drag: turn · Hold 0.5 s, then drag: pan · Pinch / wheel: zoom · Double-click: centre on it";
    }

    if (state.clockSec === null) {
      playSlider.value = "0";
      playOutput.textContent = "Off";
      playOutput.setAttribute("aria-pressed", "false");
    } else {
      const clamped = Math.min(sceneData.totalDurationSec, Math.max(0, state.clockSec));
      playSlider.value = clamped.toFixed(2);
      playOutput.textContent = `${clamped.toFixed(1)} s`;
      playOutput.setAttribute("aria-pressed", "true");
    }
  }

  function stopPlay() {
    state.playing = false;
    if (state.rafId !== null) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    playToggle.textContent = "Play";
    playToggle.setAttribute("aria-pressed", "false");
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
    playToggle.setAttribute("aria-pressed", "true");
    state.rafId = requestAnimationFrame(stepPlay);
  }

  function renderComparisonTable() {
    const appState = getState();
    const nums = activeNumbers(state.tableSelected);
    if (!nums.length) {
      tableHost.innerHTML = `<p class="flight-draft-note" style="padding:10px">하이라이트된 조건(#1–#4)을 선택하세요.</p>`;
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
        ? `<span class="cond-chip" style="--aircraft-color:${row.color}">${esc(row.cells[c.key])}</span>`
        : esc(row.cells[c.key]);
      return `<td class="${stickyClass(c)}">${val}</td>`;
    }).join("")}</tr>`).join("")}</tbody>`;
    tableHost.innerHTML = `<table class="compare-table" data-sticky-cols="${model.stickyCount}">${thead}${tbody}</table>`;
  }

  function renderProfiles() {
    const appState = getState();
    const overlapNums = activeNumbers(state.overlapSelected);
    const nums = activeNumbers(state.tableSelected);
    profilesHost.replaceChildren();

    // 1) Overlap 2D Profile — always first in the 2D profile series, synced with 3D #1-#4 selection.
    const overlapCard = document.createElement("div");
    overlapCard.className = "design-profile-item design-profile-overlap";
    overlapCard.dataset.designProfile = "overlap";
    const overlapEntries = [];
    for (const n of overlapNums) {
      const cond = appState.conditions[n];
      if (!cond?.solved?.ok) continue;
      const mode = cond.input.deliveryMode;
      overlapEntries.push({
        number: n,
        mode,
        modeLabel: DELIVERY_MODE_LABELS[mode] ?? mode,
        color: AIRCRAFT_COLORS[n],
        result: cond.solved.result,
      });
    }
    const chipsHtml = overlapNums.length
      ? overlapNums.map((n) => `<span class="cond-chip" style="--aircraft-color:${AIRCRAFT_COLORS[n]};margin-right:4px">#${n}</span>`).join("")
      : `<span class="flight-draft-note" style="margin-left:4px">선택 없음</span>`;
    overlapCard.innerHTML = `
      <div class="design-profile-head">
        <span><strong>2D Profile Overlap</strong> <span style="margin-left:6px">${chipsHtml}</span></span>
        <span class="status ${overlapEntries.length ? "ok" : "warn"}">${state.showProfileSem ? "SEM On" : "SEM Off"}</span>
      </div>
    `;
    const ovShell = document.createElement("div");
    ovShell.className = "design-profile-canvas";
    const ovSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const ovRendered = renderBdpOverlapProfileViewV1_1b(ovSvg, overlapEntries, {
      showSem: state.showProfileSem,
      viewportWidth: window.innerWidth,
    });
    ovShell.append(ovSvg);
    const ovLegSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    ovLegSvg.classList.add("diagram-legend-box");
    ovLegSvg.setAttribute("role", "img");
    ovLegSvg.setAttribute("aria-label", "2D Profile Overlap legend");
    overlapCard.append(ovShell, ovLegSvg);
    setLegend(ovLegSvg, ovRendered?.legend ?? [], ovRendered?.legendNotes ?? [], ovRendered?.legendColumns ?? 2);
    profilesHost.append(overlapCard);

    // 2) Individual #1-#4 2D Profiles (keep existing phase-color styling; honor SEM checkbox)
    if (!nums.length) {
      const note = document.createElement("p");
      note.className = "flight-draft-note";
      note.textContent = "개별 프로파일로 표시할 조건을 선택하세요.";
      profilesHost.append(note);
      return;
    }
    for (const n of nums) {
      const cond = appState.conditions[n];
      const color = AIRCRAFT_COLORS[n];
      const card = document.createElement("div");
      card.className = "design-profile-item";
      card.dataset.designProfile = String(n);
      card.style.setProperty("--aircraft-color", color);
      const modeLabel = DELIVERY_MODE_LABELS[cond.input.deliveryMode] ?? cond.input.deliveryMode;
      const statusClass = cond.solved?.ok ? (cond.solved.status === "WARNING" ? "warn" : "ok") : "bad";
      card.innerHTML = `
        <div class="design-profile-head">
          <span><span class="cond-chip" style="--aircraft-color:${color};margin-right:6px">#${n}</span><strong>${esc(modeLabel)} Profile</strong></span>
          <span class="status ${statusClass}">${esc(cond.solved?.status ?? "INVALID")}</span>
        </div>
      `;

      if (!cond.solved?.ok) {
        const err = document.createElement("p");
        err.className = "status-message invalid";
        err.textContent = cond.solved?.error ?? "Calculation invalid";
        card.append(err);
      } else {
        const shell = document.createElement("div");
        shell.className = "design-profile-canvas";
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        const rendered = renderBdpProfileViewV1_1b(svg, cond.solved.result, {
          aircraftNumber: n,
          showSem: state.showProfileSem,
          viewportWidth: window.innerWidth,
        });
        shell.append(svg);

        // Offset-identical SVG legend box under every 2D Profile!
        const legSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        legSvg.classList.add("diagram-legend-box");
        legSvg.setAttribute("role", "img");
        legSvg.setAttribute("aria-label", `Condition #${n} ${modeLabel} Profile legend`);
        card.append(shell, legSvg);

        const legItems = rendered?.legend ?? [];
        const legNotes = rendered?.legendNotes ?? [];
        setLegend(legSvg, legItems, legNotes, rendered?.legendColumns ?? 2);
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
        ...(cond.input.semTurnBankDeg !== "" && cond.input.semTurnBankDeg != null && Number.isFinite(Number(cond.input.semTurnBankDeg))
          ? { semTurnBankDeg: Number(cond.input.semTurnBankDeg) }
          : {}),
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
      designerBody.innerHTML = `<p class="status-message warning">${esc(state.designerError)}</p>`;
      return;
    }
    const out = state.designerOutput;
    if (!out) {
      designerApplyBtn.hidden = true;
      designerBody.innerHTML = `<p class="flight-draft-note">Loft/DTOS 조건을 고른 뒤 <b>Calculate</b>를 누르면 1°–45° 스윕 후 최적 각도를 추천합니다.</p>`;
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
        <table class="compare-table designer-sweep-table">
          <thead><tr><th style="text-align:left">${prefix} Angle</th><th>Min Target Range (S)</th><th>Bomb Range</th><th>${prefix} Distance</th><th>${prefix} Apex</th><th>Exposure</th></tr></thead>
          <tbody>
            ${sweepRows.map((pt) => `<tr class="${pt.angleDeg === Math.round(out.recommendedAngleDeg) ? "recommended" : ""}">
              <td style="text-align:left">${pt.angleDeg}°${pt.angleDeg === Math.round(out.recommendedAngleDeg) ? " ★" : ""}</td>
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
      btn.setAttribute("aria-pressed", String(state.overlapSelected.has(n)));
    });
    host.querySelectorAll("[data-2d-overlap-cond]").forEach((btn) => {
      const n = Number(btn.dataset["2dOverlapCond"]);
      btn.hidden = n > count;
      btn.setAttribute("aria-pressed", String(state.overlapSelected.has(n)));
    });
    if (sem2dCheckbox) sem2dCheckbox.checked = Boolean(state.showProfileSem);
    host.querySelectorAll("[data-table-cond]").forEach((btn) => {
      const n = Number(btn.dataset.tableCond);
      btn.hidden = n > count;
      btn.setAttribute("aria-pressed", String(state.tableSelected.has(n)));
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

  // ---- Offset-identical 3D pointer gestures (bdp3dGestureStep + pointerdown doubleTap focus + wheel zoomAbout) --
  function canvasPoint(ev) {
    const ctm = svg3d.getScreenCTM?.();
    if (ctm && typeof DOMPoint === "function") {
      const pt = new DOMPoint(ev.clientX, ev.clientY).matrixTransform(ctm.inverse());
      return { x: ev.clientX, y: ev.clientY, cx: pt.x, cy: pt.y };
    }
    const rect = svg3d.getBoundingClientRect();
    const scale = Math.min(rect.width / w3, rect.height / h3) || 1;
    const ox = (rect.width - w3 * scale) / 2;
    const oy = (rect.height - h3 * scale) / 2;
    return {
      x: ev.clientX,
      y: ev.clientY,
      cx: (ev.clientX - rect.left - ox) / scale,
      cy: (ev.clientY - rect.top - oy) / scale,
    };
  }

  function clearHoldTimer() {
    if (state.holdTimer !== null) {
      clearTimeout(state.holdTimer);
      state.holdTimer = null;
    }
  }

  function resetGesture() {
    clearHoldTimer();
    const before = { orbit: state.orbit, zoom: state.zoom, pan: state.pan };
    state.gesture = bdp3dGestureStep(state.gesture, { type: "reset" }, before).gesture;
    if (state.panHint) {
      state.panHint = false;
      render3dOnly();
    }
    svg3d.style.cursor = "grab";
  }

  function applyGesture(event) {
    const beforePan = state.focus ? (state.lastRendered3d?.pan ?? state.pan) : state.pan;
    const before = { orbit: state.orbit, zoom: state.zoom, pan: beforePan };
    const step = bdp3dGestureStep(state.gesture, event, before);
    state.gesture = step.gesture;
    const moved = step.view.orbit !== before.orbit || step.view.zoom !== before.zoom || step.view.pan !== before.pan;
    if (state.gesture.mode === "pan" && state.focus) {
      state.focus = null;
    }
    if (step.view.orbit !== before.orbit) state.orbit = step.view.orbit;
    state.zoom = step.view.zoom;
    if (!state.focus) state.pan = step.view.pan;
    if (step.armTimer) {
      clearHoldTimer();
      const seq = state.gesture.seq;
      state.holdTimer = setTimeout(() => {
        state.holdTimer = null;
        applyGesture({ type: "timer", seq, t: performance.now() });
      }, BDP_3D_VIEW_V0_1.gesture.holdMs);
    }
    if (state.gesture.mode === "idle" || state.gesture.mode === "pinch") clearHoldTimer();
    const hint = Boolean(step.panHint);
    const hintChanged = hint !== state.panHint;
    state.panHint = hint;
    svg3d.style.cursor = state.gesture.mode === "idle" ? "grab" : hint ? "move" : "grabbing";
    if (hintChanged || moved) render3dOnly();
  }

  // Offset-identical double-click / double-tap detector inside pointerdown so SVG re-renders
  // during playback or pointer capture never swallow the second click on a moving aircraft.
  let lastTap = null;
  function handleDoubleTap(ev) {
    const now = performance.now();
    const p = canvasPoint(ev);
    const second = lastTap && now - lastTap.t < 400 && Math.hypot(ev.clientX - lastTap.x, ev.clientY - lastTap.y) < 28;
    lastTap = second ? null : { t: now, x: ev.clientX, y: ev.clientY };
    if (!second) return false;
    const rendered = state.lastRendered3d;
    const hit = rendered?.pick?.(p.cx, p.cy, state.clockSec) ?? null;
    if (hit) {
      state.focus = hit;
    } else if (state.focus) {
      state.pan = rendered?.pan ?? state.pan;
      state.focus = null;
    } else {
      return true;
    }
    resetGesture();
    render3dOnly();
    return true;
  }

  svg3d.addEventListener("pointerdown", (ev) => {
    if (ev.isPrimary !== false && ev.button === 0 && handleDoubleTap(ev)) {
      ev.preventDefault();
      return;
    }
    try { svg3d.setPointerCapture(ev.pointerId); } catch { /* synthetic or ended pointer */ }
    ev.preventDefault();
    const p = canvasPoint(ev);
    applyGesture({ type: "down", id: ev.pointerId, button: ev.button, shiftKey: ev.shiftKey, t: performance.now(), ...p });
  });
  svg3d.addEventListener("pointermove", (ev) => {
    const p = canvasPoint(ev);
    applyGesture({ type: "move", id: ev.pointerId, t: performance.now(), ...p });
  });
  svg3d.addEventListener("pointerup", (ev) => {
    applyGesture({ type: "up", id: ev.pointerId, t: performance.now() });
  });
  ["pointercancel", "lostpointercapture"].forEach((name) => {
    svg3d.addEventListener(name, (ev) => applyGesture({ type: "cancel", id: ev.pointerId, t: performance.now() }));
  });
  svg3d.addEventListener("contextmenu", (ev) => ev.preventDefault());
  svg3d.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    const p = canvasPoint(ev);
    const factor = Math.exp(-ev.deltaY * 0.0015);
    const next = zoomAbout({ zoom: state.zoom, pan: state.pan }, factor, p.cx, p.cy);
    state.zoom = next.zoom;
    state.pan = next.pan;
    render3dOnly();
  }, { passive: false });

  // ---- Controls wiring -----------------------------------------------------------------------------------------
  host.querySelectorAll("[data-3d-view]").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const mode = btn.dataset["3dView"];
      state.viewMode = mode;
      state.orbit = { ...(CAMERA_PRESETS[mode] ?? CAMERA_PRESETS.SLANT) };
      if (!state.focus) state.pan = { x: 0, y: 0 };
      host.querySelectorAll("[data-3d-view]").forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
      render3dOnly();
    });
  });

  host.querySelectorAll("[data-3d-zoom]").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const kind = btn.dataset["3dZoom"];
      if (kind === "reset") {
        state.zoom = 1;
        state.pan = { x: 0, y: 0 };
      } else {
        const factor = kind === "in" ? 1.25 : 1 / 1.25;
        const next = zoomAbout({ zoom: state.zoom, pan: state.pan }, factor, w3 / 2, h3 / 2);
        state.zoom = next.zoom;
        state.pan = next.pan;
      }
      render3dOnly();
    });
  });

  host.querySelector("[data-3d-reset]").addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    resetGesture();
    state.viewMode = "SLANT";
    state.orbit = { ...CAMERA_PRESETS.SLANT };
    state.zoom = 1;
    state.pan = { x: 0, y: 0 };
    state.focus = null;
    host.querySelectorAll("[data-3d-view]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset["3dView"] === "SLANT")));
    render3dOnly();
  });

  aircraftScaleSel.addEventListener("change", () => {
    state.aircraftScale = aircraftScaleSel.value === "auto" ? null : Number(aircraftScaleSel.value);
    render3dOnly();
  });

  bankLineSel.addEventListener("change", () => {
    state.bankLineScale = Number(bankLineSel.value);
    render3dOnly();
  });

  function toggleOverlapCondition(n) {
    if (state.overlapSelected.has(n)) state.overlapSelected.delete(n);
    else state.overlapSelected.add(n);
    syncConditionButtons();
    render3dOnly();
    renderProfiles();
  }

  host.querySelectorAll("[data-3d-cond]").forEach((btn) => {
    btn.addEventListener("click", () => {
      toggleOverlapCondition(Number(btn.dataset["3dCond"]));
    });
  });

  host.querySelectorAll("[data-2d-overlap-cond]").forEach((btn) => {
    btn.addEventListener("click", () => {
      toggleOverlapCondition(Number(btn.dataset["2dOverlapCond"]));
    });
  });

  sem2dCheckbox?.addEventListener("change", () => {
    state.showProfileSem = Boolean(sem2dCheckbox.checked);
    renderProfiles();
  });

  host.querySelectorAll("[data-table-cond]").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const n = Number(btn.dataset.tableCond);
      if (state.tableSelected.has(n)) state.tableSelected.delete(n);
      else state.tableSelected.add(n);
      syncConditionButtons();
      renderComparisonTable();
      renderProfiles();
    });
  });

  function eventRank(evName) {
    const t = state.refEventTimes?.[evName];
    if (Number.isFinite(t)) return t;
    const [earlier, later] = chronologicalTailOrder(state.refEventTimes);
    const fallback = {
      [BDP_DESIGN_EVENTS.ROLL_IN_MINUS_3]: 0,
      [BDP_DESIGN_EVENTS.BOMB_RELEASE]: 1,
      [earlier]: 2,
      [later]: 3,
      [BDP_DESIGN_EVENTS.LATEST]: 4,
    };
    return fallback[evName] ?? 0;
  }

  function enforceEventOrder(changed) {
    if (state.endEvent === BDP_DESIGN_EVENTS.LATEST) return;
    if (eventRank(state.startEvent) >= eventRank(state.endEvent) - 1e-6) {
      const [earlier, later] = chronologicalTailOrder(state.refEventTimes);
      const endOpts = [BDP_DESIGN_EVENTS.BOMB_RELEASE, earlier, later, BDP_DESIGN_EVENTS.LATEST];
      const startOpts = [BDP_DESIGN_EVENTS.ROLL_IN_MINUS_3, BDP_DESIGN_EVENTS.BOMB_RELEASE, earlier];
      if (changed === "start") {
        const nextEnd = endOpts.find((ev) => ev === BDP_DESIGN_EVENTS.LATEST || eventRank(ev) > eventRank(state.startEvent) + 1e-6)
          ?? BDP_DESIGN_EVENTS.LATEST;
        state.endEvent = nextEnd;
        endSel.value = nextEnd;
      } else {
        const nextStart = [...startOpts].reverse().find((ev) => eventRank(ev) < eventRank(state.endEvent) - 1e-6)
          ?? BDP_DESIGN_EVENTS.ROLL_IN_MINUS_3;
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
      host.querySelectorAll("[data-play-mode]").forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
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

  playOutput.addEventListener("click", () => {
    stopPlay();
    state.clockSec = null;
    render3dOnly();
  });

  keypointsHost.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-kp-time]");
    if (!btn) return;
    stopPlay();
    state.clockSec = Number(btn.dataset.kpTime);
    render3dOnly();
  });

  // Designer recommendation controls (Option B)
  host.querySelectorAll("[data-designer-priority]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.designerPriority = btn.dataset.designerPriority;
      host.querySelectorAll("[data-designer-priority]").forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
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
      resetGesture();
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
        showProfileSem: Boolean(state.showProfileSem),
      };
    },
    restoreState(saved) {
      if (!saved) return;
      if (CAMERA_PRESETS[saved.viewMode]) {
        state.viewMode = saved.viewMode;
        state.orbit = { ...CAMERA_PRESETS[saved.viewMode] };
      }
      if (ALL_START_CHOICES.includes(saved.startEvent)) state.startEvent = saved.startEvent;
      if (ALL_END_CHOICES.includes(saved.endEvent)) state.endEvent = saved.endEvent;
      if (saved.playMode === "SIMULTANEOUS" || saved.playMode === "SEQUENTIAL") state.playMode = saved.playMode;
      if (Array.isArray(saved.overlapSelected)) state.overlapSelected = new Set(saved.overlapSelected);
      if (Array.isArray(saved.tableSelected)) state.tableSelected = new Set(saved.tableSelected);
      if (typeof saved.showProfileSem === "boolean") state.showProfileSem = saved.showProfileSem;
      host.querySelectorAll("[data-3d-view]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset["3dView"] === state.viewMode)));
      host.querySelectorAll("[data-play-mode]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.playMode === state.playMode)));
      refresh();
    },
  };
}
