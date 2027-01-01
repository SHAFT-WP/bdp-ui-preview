import {
  DELIVERY_MODE_LABELS,
  DELIVERY_MODES,
} from "../../../AG/bombing/bomb-delivery-planner/bomb-delivery-planner-v1.1.mjs";
import { WEAPON_DATABASE_V0_1 } from "../../../AG/bombing/bomb-delivery-planner/weapon-data-v1.1.mjs";
import {
  bdpDiagramsMarkup,
  clearBdpDiagrams,
  renderBdpDiagrams,
} from "../../../AG/bombing/bomb-delivery-planner/view/bdp-diagrams-panel-v1.1.mjs?v=1.1";
import { renderBdpProfileViewV1_1b } from "../../../AG/bombing/bomb-delivery-planner/view/bdp-profile-view-v1.1b.mjs";
import { renderBdpZDiagramV1_1b } from "../../../AG/bombing/bomb-delivery-planner/view/bdp-z-diagram-v1.1b.mjs";
import { formatFt, formatNm } from "../../../common/ui/display-precision-v1.1.mjs?v=1.1";
import { createShownAircraft, installShownAircraftClicks } from "../shared/flight-ui-v1.1.mjs?v=1.1";
import {
  buildFlightHtml,
  FLIGHT_FILE_FORMAT,
  FLIGHT_FILE_SCHEMA_VERSION,
  openHtmlFile,
  readFlightHtml,
  saveHtmlFile,
} from "../shared/flight-html-file-v1.1.mjs?v=1.1";
import {
  applyDeliveryModeSwitch,
  buildResultRowsForCondition,
  CONDITION_NUMBERS,
  defaultConditionInput,
  solveCondition,
} from "./bdp-condition-adapter-v1.1b.mjs";
import { buildBdpBetaSnapshot, createBdpBetaSaveStore } from "./work-save-v1.1b.mjs";

// BDP Beta (v1.1.b) Controller:
// Manages Conditions #1..#4, renewed 4-mode BDP form (Level / Dive / Loft / DTOS),
// 2-LOCK (Angle / Hold Time) + Loft/Toss Distance, Release Speed UNLOCK/LOCK,
// SEM (Slice default / Level / CSEM), Result, Z-Diagram (Dive & DTOS only),
// Centre BDP views, and atomic Save / Save As / Load / Load Default.

const WEAPONS = WEAPON_DATABASE_V0_1;
const flightSizeSelect = document.getElementById("flight-size");
const followersRoot = document.getElementById("flight-followers");
const saveStatusEl = document.getElementById("save-status");
const fileCurrentEl = document.getElementById("file-current");
const saveStore = createBdpBetaSaveStore();

// Default Conditions #1..#4: identical starting baseline (#1 Loft 30° 4G; #2-#4 start identical to #1,
// except on fresh 2-condition load we give #2 a helpful DTOS or identical copy — owner said:
// "모두 동일 위치에 있는 것으로 하자. 종축, 횡축, 초기고도, 초기속도 모두 동일")
function createInitialConditions() {
  const base = defaultConditionInput();
  return {
    1: { number: 1, input: { ...base }, solved: null },
    2: { number: 2, input: { ...base }, solved: null },
    3: { number: 3, input: { ...base }, solved: null },
    4: { number: 4, input: { ...base }, solved: null },
  };
}

const appState = {
  count: Number(flightSizeSelect?.value ?? 2),
  editCondition: 1,
  conditions: createInitialConditions(),
  activeBdpCenterVisible: [],
  designTab: null,
  savedEditCondition: null,
  currentFileName: null,
};

const shownStore = createShownAircraft({
  available: () => CONDITION_NUMBERS.filter((n) => n <= appState.count),
});

let editRegistration = null;
const changeListeners = new Set();

function esc(text) {
  return String(text ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
}

function bdpFormMarkup(number) {
  const weaponOptions = WEAPONS.map((w) => `<option value="${esc(w.id)}">${esc(w.name)}</option>`).join("");
  const copyBar = number > 1
    ? `<div class="bdp-copy-bar"><button type="button" class="btn" data-copy-from-1="${number}">Copy from Condition #1</button><button type="button" class="btn" data-cond-default="${number}">Tab Default</button></div>`
    : `<div class="bdp-copy-bar"><button type="button" class="btn" data-cond-default="1">Tab Default</button></div>`;

  return `
    <div class="section-head">
      <div class="bdp-tab-head">
        <h2 id="bdp-title-${number}">BDP · Condition #${number}</h2>
        <p class="bdp-tab-note">BDP Beta (v1.1b) · Level / Dive / Loft / DTOS</p>
      </div>
    </div>
    ${copyBar}

    <div class="mode-switch delivery-mode-switch" role="group" aria-label="Delivery Mode">
      ${DELIVERY_MODES.map((m) => `<button type="button" class="mode-button" data-cond="${number}" data-delivery-mode="${m}" aria-pressed="false">${DELIVERY_MODE_LABELS[m]}</button>`).join("")}
    </div>

    <details class="input-group-panel" open>
      <summary class="input-group-title">Target Elevation / Bomb Type</summary>
      <div class="input-grid">
        <label class="field">
          <span>Target Elevation (ft MSL)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="targetElevationMslFt">
          <span class="unit">Target MSL</span>
        </label>
        <label class="field">
          <span>Bomb</span>
          <select data-cond="${number}" data-field="weaponId">${weaponOptions}</select>
          <span class="unit">BDP weapon database</span>
        </label>
      </div>
    </details>

    <details class="input-group-panel" open>
      <summary class="input-group-title">BDP Profile</summary>
      <div class="input-grid">
        <label class="field speed-field">
          <span>Initial Speed</span>
          <span class="compound">
            <input type="text" inputmode="decimal" data-cond="${number}" data-field="initialSpeedValue">
            <select data-cond="${number}" data-field="initialSpeedMode">
              <option value="CAS">kcas</option>
              <option value="MACH">Mach</option>
            </select>
          </span>
          <span class="unit">Entry speed</span>
        </label>
        <label class="field">
          <span class="lock-title">
            <span>Initial Altitude (ft MSL)</span>
            <button type="button" class="lock-button" data-cond="${number}" data-toggle="rollInAltitudeLinked" aria-pressed="true">LINKED</button>
          </span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="initialAltitudeMslFt">
          <span class="unit">Linked to entry / Roll-in altitude</span>
        </label>
        <label class="field" data-mode-show="DIVE DTOS">
          <span>Roll-in Altitude (ft MSL)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="rollInAltitudeMslFt">
          <span class="unit">Entry altitude (unlinked override)</span>
        </label>

        <label class="field" data-mode-show="DIVE DTOS">
          <span>Dive Angle (deg)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="diveAngleDeg">
          <span class="unit">Positive only (&gt; 0°)</span>
        </label>
        <label class="field" data-mode-show="DIVE">
          <span>IAA (deg)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="iaaDeg" placeholder="Auto">
          <span class="unit">Aim-off Angle (optional)</span>
        </label>
        <label class="field" data-mode-show="DIVE DTOS LEVEL">
          <span>Tracking Time (s)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="trackingTimeSec">
          <span class="unit" data-track-note="${number}">Track Point → Release / Toss Point</span>
        </label>

        <!-- Loft / DTOS 2-LOCK + Distance + G -->
        <label class="field" data-mode-show="LOFT DTOS">
          <span class="lock-title">
            <span data-label-loft-angle="${number}">Loft Angle (deg)</span>
            <button type="button" class="lock-button" data-cond="${number}" data-toggle="loftAngleLocked" aria-pressed="true">LOCKED</button>
          </span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="loftAngleDeg">
          <span class="unit">Positive upward FPA (1°–45°)</span>
        </label>
        <label class="field" data-mode-show="LOFT DTOS">
          <span class="lock-title">
            <span data-label-hold-time="${number}">Loft Hold Time (s)</span>
            <button type="button" class="lock-button" data-cond="${number}" data-toggle="loftHoldTimeLocked" aria-pressed="false">LOCK</button>
          </span>
          <input type="text" inputmode="numeric" data-cond="${number}" data-field="loftHoldTimeSec">
          <span class="unit">1 s integer · &lt; 0 shown as −xx s</span>
        </label>
        <label class="field" data-mode-show="LOFT DTOS">
          <span data-label-loft-dist="${number}">Loft Distance (NM)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="loftDistanceNm" placeholder="Auto">
          <span class="unit" data-note-loft-dist="${number}">Loft Point → Target horizontal</span>
        </label>
        <label class="field" data-mode-show="LOFT DTOS">
          <span data-label-loft-g="${number}">Loft G (G)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="loftG">
          <span class="unit">Pull-up G (default 4.0 G)</span>
        </label>

        <label class="field" data-mode-show="DIVE">
          <span>Release Altitude (ft MSL)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="releaseAltitudeMslFt">
          <span class="unit">Dive release altitude</span>
        </label>
        <label class="field" data-mode-show="DIVE">
          <span>NLT Release (ft MSL)</span>
          <output class="readout" data-out-nlt="${number}">-</output>
          <span class="unit">Result · minimum safe release</span>
        </label>
        <label class="field" data-mode-show="LOFT DTOS">
          <span>Pull-up Power</span>
          <select data-cond="${number}" data-field="pullUpSpeedModel">
            <option value="MIL">MIL (HFFM PW-229)</option>
            <option value="MAX_AB">MAX AB (BMS 1.5 s ramp)</option>
          </select>
          <span class="unit">Unlocked pull-up thrust (LOCK overrides)</span>
        </label>
        <label class="field">
          <span class="lock-title">
            <span>Release Speed (kcas) <span class="bdp-power-tag" data-power-tag="${number}" hidden>MIL</span></span>
            <button type="button" class="lock-button" data-mode-show="LOFT DTOS" data-cond="${number}" data-toggle="releaseSpeedLocked" aria-pressed="false">LOCK</button>
          </span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="releaseSpeedKcas">
          <span class="unit" data-note-rel-spd="${number}">UNLOCK: Pull-up Power · LOCK: AB/Throttle</span>
        </label>

        <label class="field">
          <span>Angle-Off (deg)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="angleOffDeg">
          <span class="unit">Level/Loft default 0° · Dive/DTOS default 90°</span>
        </label>
        <label class="field">
          <span>Roll Direction</span>
          <select data-cond="${number}" data-field="rollDirection">
            <option value="RIGHT">Right</option>
            <option value="LEFT">Left</option>
          </select>
          <span class="unit">Roll-in turn side (when Angle-Off &gt; 0°)</span>
        </label>
      </div>
    </details>

    <details class="input-group-panel">
      <summary class="input-group-title">Roll-in &amp; Turn Onset</summary>
      <div class="input-grid">
        <label class="field">
          <span>Roll-in Bank (deg)</span>
          <output class="readout" data-out-roll-bank="${number}">-</output>
          <span class="unit">Solved by BDP</span>
        </label>
        <label class="field">
          <span>Roll-in G (G)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="rollInG">
        </label>
        <label class="field">
          <span>Roll-in Rate (deg/s)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="rollInRollRateDegSec">
        </label>
        <label class="field">
          <span>Roll-out Rate (deg/s)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="rollOutRollRateDegSec">
        </label>
        <label class="field">
          <span>G Onset Rate (G/s)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="gOnsetRateGSec">
        </label>
      </div>
    </details>

    <details class="input-group-panel" open data-mode-show="DIVE LOFT DTOS">
      <summary class="input-group-title">SEM / Recovery (Concept +3 s)</summary>
      <div class="input-grid">
        <label class="field">
          <span>SEM End</span>
          <select data-cond="${number}" data-field="semEnd">
            <option value="LEVEL">Level / Slice SEM (turn + 3 s)</option>
            <option value="CLIMB">CSEM (climb FPA + 3 s)</option>
          </select>
        </label>
        <label class="field" data-sem-level="${number}">
          <span>SEM Turn Type</span>
          <select data-cond="${number}" data-field="semTurnType">
            <option value="SLICE">Slice Turn (default Loft/DTOS)</option>
            <option value="LEVEL">Level Turn (bank AUTO)</option>
          </select>
        </label>
        <label class="field" data-sem-level="${number}">
          <span>Turn Direction</span>
          <select data-cond="${number}" data-field="semTurnDirection">
            <option value="LEFT">Left</option>
            <option value="RIGHT">Right</option>
          </select>
        </label>
        <label class="field" data-sem-level="${number}">
          <span>Turn Amount (deg)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="semTurnDeg">
          <span class="unit">Concept default 180°</span>
        </label>
        <label class="field" data-sem-level="${number}">
          <span>Turn G (G)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="semTurnG">
        </label>
        <label class="field" data-sem-slice="${number}">
          <span>Slice Bank (deg)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="semTurnBankDeg" placeholder="Auto (→ Init Alt)">
          <span class="unit">Blank: Auto → Init Alt · or 60°–150°</span>
        </label>
        <label class="field" data-sem-csem="${number}" hidden>
          <span>CSEM Target FPA (deg)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="csemTargetFpaDeg">
          <span class="unit">&gt; 20° and &lt; 90°</span>
        </label>
        <label class="field" data-mode-show="DIVE">
          <span>Recovery G (G)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="recoveryG">
        </label>
        <label class="field" data-mode-show="DIVE">
          <span>G Onset Time (s)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="gOnsetTimeSec">
        </label>
        <label class="field" data-mode-show="DIVE">
          <span>Speed Overshoot (kcas)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="speedOvershootKcas">
        </label>
        <label class="field">
          <span>Fragment Margin (%)</span>
          <input type="text" inputmode="decimal" data-cond="${number}" data-field="fragmentHeightMarginPercent">
        </label>
      </div>
    </details>

    <div data-cond-banner="${number}"></div>
  `;
}

function buildFollowerSlots() {
  followersRoot.replaceChildren();
  for (const n of [2, 3, 4]) {
    const slot = document.createElement("div");
    slot.className = "flight-slot";
    slot.dataset.aircraft = String(n);
    slot.hidden = n > appState.count;
    slot.innerHTML = `
      <section class="section bdp-tab-section" data-tab="bdp" data-bdp-cond="${n}" aria-labelledby="bdp-title-${n}">
        ${bdpFormMarkup(n)}
      </section>
      <div class="bdp-views" data-bdp-views="${n}" data-output-aircraft="${n}" data-aircraft-output="bdp">
        <div data-bdp-diagrams-host="${n}"></div>
      </div>
      <section class="section compact-results" id="result-section-${n}" data-result-panel data-output-aircraft="${n}" data-aircraft-output="result">
        <div class="result-panel-head">
          <h2>Result · Condition #${n}</h2>
          <span id="flight-state-pill-${n}" class="status ok">VALID</span>
        </div>
        <div class="result-panel-body">
          <div data-result-group>
            <h3>Bomb Delivery Profile</h3>
            <table><tbody class="result-rows" id="result-body-${n}"></tbody></table>
          </div>
          <div id="flight-status-${n}" class="status-message valid">-</div>
        </div>
      </section>
      <section class="section z-diagram-section" data-output-aircraft="${n}" data-aircraft-output="z" aria-labelledby="z-title-${n}">
        <div class="section-head">
          <h2 id="z-title-${n}">Z-Diagram · Condition #${n}</h2>
        </div>
        <div class="z-diagram-shell">
          <svg id="z-svg-${n}" viewBox="0 0 650 770" role="img" aria-label="Condition #${n} Z-Diagram"><g data-z-root></g></svg>
        </div>
      </section>
    `;
    followersRoot.append(slot);
  }
}

function getFormSection(number) {
  return document.querySelector(`[data-bdp-cond="${number}"]`);
}

function syncFormFromModel(number) {
  const sec = getFormSection(number);
  if (!sec) return;
  const entry = appState.conditions[number];
  const inp = entry.input;
  const mode = inp.deliveryMode;
  const solved = entry.solved;
  const pub = solved?.ok ? solved.result.public : null;

  // Delivery mode pills
  sec.querySelectorAll(`[data-delivery-mode]`).forEach((btn) => {
    const active = btn.dataset.deliveryMode === mode;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });

  // Dynamic mode-specific visibility
  sec.querySelectorAll("[data-mode-show]").forEach((el) => {
    const allowed = el.dataset.modeShow.split(/\s+/);
    el.hidden = !allowed.includes(mode);
  });

  // Mode-specific Loft vs Toss labels
  const isDtoss = mode === "DTOS";
  const lblAngle = sec.querySelector(`[data-label-loft-angle="${number}"]`);
  const lblHold = sec.querySelector(`[data-label-hold-time="${number}"]`);
  const lblDist = sec.querySelector(`[data-label-loft-dist="${number}"]`);
  const noteDist = sec.querySelector(`[data-note-loft-dist="${number}"]`);
  const lblG = sec.querySelector(`[data-label-loft-g="${number}"]`);
  if (lblAngle) lblAngle.textContent = isDtoss ? "Toss Angle (deg)" : "Loft Angle (deg)";
  if (lblHold) lblHold.textContent = isDtoss ? "Toss Hold Time (s)" : "Loft Hold Time (s)";
  if (lblDist) lblDist.textContent = isDtoss ? "Toss Distance (NM)" : "Loft Distance (NM)";
  if (noteDist) noteDist.textContent = isDtoss ? "Toss Point → Target (pushes Track Point when both LOCK)" : "Loft Point → Target horizontal";
  if (lblG) lblG.textContent = isDtoss ? "Toss G (G)" : "Loft G (G)";

  // SEM sub-field visibility
  const isCsem = inp.semEnd === "CLIMB";
  const isSlice = !isCsem && inp.semTurnType === "SLICE";
  sec.querySelectorAll(`[data-sem-level="${number}"]`).forEach((el) => { el.hidden = isCsem; });
  sec.querySelectorAll(`[data-sem-slice="${number}"]`).forEach((el) => { el.hidden = !isSlice; });
  sec.querySelectorAll(`[data-sem-csem="${number}"]`).forEach((el) => { el.hidden = !isCsem; });

  // Toggle buttons (LINKED / LOCK)
  sec.querySelectorAll(`[data-toggle]`).forEach((btn) => {
    const key = btn.dataset.toggle;
    const on = Boolean(inp[key]);
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", String(on));
    if (key === "rollInAltitudeLinked") btn.textContent = on ? "LINKED" : "UNLINK";
    else btn.textContent = on ? "LOCKED" : "LOCK";
  });

  // Sync field inputs (avoid overwriting an actively focused input while user types)
  const activeEl = document.activeElement;
  sec.querySelectorAll(`[data-field]`).forEach((el) => {
    if (el === activeEl) return;
    const key = el.dataset.field;
    let val = inp[key];

    // Solved readback for unlocked / coupled fields in Loft/DTOS
    if (pub && (mode === "LOFT" || mode === "DTOS")) {
      if (key === "loftAngleDeg" && !inp.loftAngleLocked) val = Math.round(pub.targetLoftAngleDeg);
      if (key === "loftHoldTimeSec" && !inp.loftHoldTimeLocked) val = Math.round(pub.loftHoldTimeSec);
      if (key === "loftDistanceNm" && (inp.loftDistanceNm === null || (inp.loftAngleLocked && inp.loftHoldTimeLocked))) {
        val = pub.loftDistanceNm.toFixed(1);
      }
      if (key === "releaseSpeedKcas" && !inp.releaseSpeedLocked) {
        val = Math.round(pub.releaseSpeedKcas);
      }
    }
    if (key === "rollInAltitudeMslFt") {
      el.readOnly = Boolean(inp.rollInAltitudeLinked);
      if (inp.rollInAltitudeLinked) val = inp.initialAltitudeMslFt;
    }
    if (key === "releaseSpeedKcas") {
      el.readOnly = (mode === "LOFT" || mode === "DTOS") && !inp.releaseSpeedLocked;
    }
    if (key === "loftDistanceNm") {
      el.readOnly = (mode === "LOFT" || mode === "DTOS") && inp.loftAngleLocked && inp.loftHoldTimeLocked;
    }

    el.value = val === null || val === undefined ? "" : String(val);
  });

  // Power regime badge for Loft/DTOS
  const pTag = sec.querySelector(`[data-power-tag="${number}"]`);
  if (pTag) {
    if (pub && (mode === "LOFT" || mode === "DTOS")) {
      pTag.hidden = false;
      if (!pub.releaseSpeedLocked) {
        const isMaxAb = pub.powerRegime === "MAX_AB";
        pTag.textContent = isMaxAb ? "MAX AB" : "MIL";
        pTag.classList.toggle("ab", isMaxAb);
      } else if (pub.powerRegime === "AB") {
        pTag.textContent = `AB ${Math.round((pub.requiredAbFraction ?? 0) * 100)}%`;
        pTag.classList.add("ab");
      } else {
        pTag.textContent = pub.powerRegime ?? "LOCK";
        pTag.classList.toggle("ab", pub.powerRegime === "MAX_AB_CLAMPED");
      }
    } else {
      pTag.hidden = true;
    }
  }

  // Readouts
  const nltEl = sec.querySelector(`[data-out-nlt="${number}"]`);
  if (nltEl) nltEl.textContent = pub?.nltReleaseMslFt != null ? `${formatFt(pub.nltReleaseMslFt)} ft` : "N/A";
  const bankEl = sec.querySelector(`[data-out-roll-bank="${number}"]`);
  if (bankEl) bankEl.textContent = pub?.rollInBankAngleDeg != null ? `${Math.round(pub.rollInBankAngleDeg)}°` : "-";

  // Banner for warnings / errors
  const banner = sec.querySelector(`[data-cond-banner="${number}"]`);
  if (banner) {
    if (!solved) banner.innerHTML = "";
    else if (!solved.ok) banner.innerHTML = `<div class="status-message invalid">${esc(solved.error)}</div>`;
    else if (solved.warnings.length) banner.innerHTML = `<div class="status-message warning">Warnings: ${esc(solved.warnings.join(", "))}</div>`;
    else banner.innerHTML = "";
  }
}

function renderResultAndZ(number) {
  const entry = appState.conditions[number];
  const solved = entry.solved;
  const pill = document.getElementById(number === 1 ? "state-pill" : `flight-state-pill-${number}`);
  const msg = document.getElementById(number === 1 ? "constraint-message" : `flight-status-${number}`);
  const tbody = document.getElementById(`result-body-${number}`);
  const zSvg = document.getElementById(`z-svg-${number}`);

  if (pill) {
    pill.textContent = solved?.status ?? "INVALID";
    pill.className = `status ${solved?.ok ? (solved.status === "WARNING" ? "warn" : "ok") : "bad"}`;
  }
  if (msg) {
    msg.textContent = solved?.ok
      ? (solved.warnings.length ? solved.warnings.join(" · ") : `${DELIVERY_MODE_LABELS[entry.input.deliveryMode]} · Valid`)
      : (solved?.error ?? "Invalid inputs");
    msg.className = `status-message ${solved?.ok ? (solved.warnings.length ? "warning" : "valid") : "invalid"}`;
  }

  if (tbody) {
    if (!solved?.ok) {
      tbody.innerHTML = `<tr><td colspan="2">${esc(solved?.error ?? "No valid result")}</td></tr>`;
    } else {
      const rows = buildResultRowsForCondition(entry);
      tbody.innerHTML = rows.map((r) => `<tr class="result-row" data-result-row data-summary="${r.summary}"><td>${esc(r.label)}</td><td data-result-value>${esc(r.value)}</td></tr>`).join("");
    }
  }

  if (zSvg) {
    if (!solved?.ok) {
      const g = zSvg.querySelector("g") ?? zSvg;
      g.replaceChildren();
    } else {
      renderBdpZDiagramV1_1b(zSvg, solved.result);
    }
  }
}

function renderCentreBdpViews(visibleNumbers) {
  appState.activeBdpCenterVisible = visibleNumbers;
  for (const n of CONDITION_NUMBERS) {
    const host = document.querySelector(`[data-bdp-diagrams-host="${n}"]`);
    if (!host) continue;
    const entry = appState.conditions[n];
    if (!visibleNumbers.includes(n) || n > appState.count || !entry?.solved?.ok) {
      host.replaceChildren();
      continue;
    }
    const mode = entry.input.deliveryMode;
    if (mode === "DIVE") {
      if (!host.dataset.bdpPanelMounted) {
        host.innerHTML = bdpDiagramsMarkup({
          aircraftNumber: n,
          topAdvanced: true,
          profileAdvanced: true,
          flightViews: true,
        });
        host.dataset.bdpPanelMounted = "1";
      }
      const wrapper = host.closest(".bdp-views");
      if (wrapper) wrapper.classList.add("show-full-bdp");
      try {
        renderBdpDiagrams(host, entry.solved.result, {
          layout: "OFFSET",
          viewportWidth: window.innerWidth,
          flightView: { rollDirection: entry.input.rollDirection ?? "RIGHT", timeSec: null },
        });
      } catch {
        clearBdpDiagrams(host);
      }
    } else {
      delete host.dataset.bdpPanelMounted;
      const showSem = host.dataset.bdpFallbackSem === "1";
      host.innerHTML = `<div class="design-card">
        <div class="design-profile-head">
          <h3 style="margin:0">Condition #${n} · ${esc(DELIVERY_MODE_LABELS[mode])} Detail</h3>
          <label class="design-sem-check"><input type="checkbox" data-bdp-fallback-sem="${n}"${showSem ? " checked" : ""}> SEM</label>
        </div>
        <p style="font-size:12px;color:#64748b;margin:0 0 8px">3D Slant/Top/Side 오버랩 및 비교 테이블은 <b>Design</b> 탭에서 확인할 수 있습니다.</p>
        <div class="design-profile-canvas"><svg data-bdp-fallback-profile="${n}" style="width:100%;height:auto"></svg></div>
      </div>`;
      const svg = host.querySelector(`[data-bdp-fallback-profile="${n}"]`);
      const cb = host.querySelector(`[data-bdp-fallback-sem="${n}"]`);
      const drawFallback = () => {
        if (svg) renderBdpProfileViewV1_1b(svg, entry.solved.result, { aircraftNumber: n, showSem: Boolean(cb?.checked) });
      };
      drawFallback();
      cb?.addEventListener("change", () => {
        host.dataset.bdpFallbackSem = cb.checked ? "1" : "0";
        drawFallback();
      });
    }
  }
}

function solveAndSync(number) {
  const entry = appState.conditions[number];
  entry.solved = solveCondition(entry.input);
  syncFormFromModel(number);
  renderResultAndZ(number);
}

function solveAllAndRefresh() {
  for (const n of CONDITION_NUMBERS) {
    if (n <= appState.count) solveAndSync(n);
  }
  appState.designTab?.refresh();
  if (appState.activeBdpCenterVisible.length) {
    renderCentreBdpViews(appState.activeBdpCenterVisible);
  }
  changeListeners.forEach((fn) => fn());
}

function wireFormEvents(root) {
  root.addEventListener("click", (ev) => {
    const modeBtn = ev.target.closest("[data-delivery-mode]");
    if (modeBtn) {
      const n = Number(modeBtn.dataset.cond);
      const nextMode = modeBtn.dataset.deliveryMode;
      appState.conditions[n].input = applyDeliveryModeSwitch(appState.conditions[n].input, nextMode);
      solveAndSync(n);
      appState.designTab?.refresh();
      if (appState.activeBdpCenterVisible.length) renderCentreBdpViews(appState.activeBdpCenterVisible);
      return;
    }

    const toggleBtn = ev.target.closest("[data-toggle]");
    if (toggleBtn) {
      const n = Number(toggleBtn.dataset.cond);
      const key = toggleBtn.dataset.toggle;
      const entry = appState.conditions[n];
      const nextVal = !entry.input[key];
      entry.input[key] = nextVal;

      // Sync solved values before toggling lock so numbers don't jump unexpectedly
      const pub = entry.solved?.ok ? entry.solved.result.public : null;
      if (pub) {
        if (key === "loftAngleLocked" && nextVal) {
          entry.input.loftAngleDeg = Math.round(pub.targetLoftAngleDeg);
        }
        if (key === "loftHoldTimeLocked" && nextVal) {
          entry.input.loftHoldTimeSec = Math.round(pub.loftHoldTimeSec);
        }
        if (key === "loftAngleLocked" || key === "loftHoldTimeLocked") {
          if (entry.input.loftAngleLocked && entry.input.loftHoldTimeLocked) {
            entry.input.loftDistanceNm = null; // Both locked -> Distance becomes solved!
          } else if (entry.input.loftDistanceNm === null) {
            entry.input.loftDistanceNm = Number(pub.loftDistanceNm.toFixed(2));
          }
        }
        if (key === "releaseSpeedLocked" && nextVal) {
          entry.input.releaseSpeedKcas = Math.round(pub.releaseSpeedKcas);
        }
      }
      if (key === "rollInAltitudeLinked" && nextVal) {
        entry.input.rollInAltitudeMslFt = entry.input.initialAltitudeMslFt;
      }

      solveAndSync(n);
      appState.designTab?.refresh();
      if (appState.activeBdpCenterVisible.length) renderCentreBdpViews(appState.activeBdpCenterVisible);
      return;
    }

    const copyBtn = ev.target.closest("[data-copy-from-1]");
    if (copyBtn) {
      const n = Number(copyBtn.dataset.copyFrom1);
      appState.conditions[n].input = { ...appState.conditions[1].input };
      solveAndSync(n);
      appState.designTab?.refresh();
      if (appState.activeBdpCenterVisible.length) renderCentreBdpViews(appState.activeBdpCenterVisible);
      return;
    }

    const defBtn = ev.target.closest("[data-cond-default]");
    if (defBtn) {
      const n = Number(defBtn.dataset.condDefault);
      appState.conditions[n].input = defaultConditionInput();
      solveAndSync(n);
      appState.designTab?.refresh();
      if (appState.activeBdpCenterVisible.length) renderCentreBdpViews(appState.activeBdpCenterVisible);
    }
  });

  let debounceTimer = null;
  const applyFieldEdit = (target) => {
    const field = target.dataset?.field;
    const n = Number(target.dataset?.cond);
    if (!field || !n) return;
    const entry = appState.conditions[n];
    const raw = target.value.trim();

    if (target.tagName === "SELECT") {
      entry.input[field] = raw;
    } else if (raw === "") {
      entry.input[field] = null;
    } else {
      const num = Number(raw);
      if (!Number.isFinite(num)) return;
      // Enforce positive-only angles on Dive / Loft / Toss Angle
      if ((field === "diveAngleDeg" || field === "loftAngleDeg") && num <= 0) return;
      if (field === "loftHoldTimeSec") entry.input[field] = Math.round(num);
      else entry.input[field] = num;

      if (field === "initialAltitudeMslFt" && entry.input.rollInAltitudeLinked) {
        entry.input.rollInAltitudeMslFt = num;
      }
      if (field === "loftAngleDeg" && (entry.input.deliveryMode === "LOFT" || entry.input.deliveryMode === "DTOS")) {
        // Editing Angle directly when only Hold Time is unlocked resets manual Distance override unless Hold is unlocked
        if (!entry.input.loftHoldTimeLocked && entry.input.loftDistanceNm === null) {
          entry.input.loftDistanceNm = null;
        }
      }
    }

    solveAndSync(n);
    appState.designTab?.refresh();
    if (appState.activeBdpCenterVisible.length) renderCentreBdpViews(appState.activeBdpCenterVisible);
  };

  root.addEventListener("change", (ev) => {
    if (ev.target.dataset?.field) applyFieldEdit(ev.target);
  });
  root.addEventListener("input", (ev) => {
    if (ev.target.tagName === "INPUT" && ev.target.dataset?.field) {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => applyFieldEdit(ev.target), 180);
    }
  });
}

// ---- Save / Save As / Load / Load Default --------------------------------------------------------------------

function setSaveStatus(text, ok = true) {
  if (!saveStatusEl) return;
  saveStatusEl.textContent = text;
  saveStatusEl.className = `status-message ${ok ? "valid" : "invalid"}`;
}

function captureSnapshot() {
  return buildBdpBetaSnapshot({
    count: appState.count,
    editCondition: appState.editCondition,
    shownConditions: shownStore.visible(),
    conditions: {
      1: appState.conditions[1].input,
      2: appState.conditions[2].input,
      3: appState.conditions[3].input,
      4: appState.conditions[4].input,
    },
    designState: appState.designTab?.captureState?.() ?? null,
  });
}

function restoreSnapshot(snap) {
  if (!snap?.conditions) return;
  appState.count = Math.min(4, Math.max(1, Number(snap.count) || 1));
  flightSizeSelect.value = String(appState.count);
  for (const n of CONDITION_NUMBERS) {
    appState.conditions[n].input = defaultConditionInput(snap.conditions[n] ?? snap.conditions[1]);
    const slot = followersRoot.querySelector(`.flight-slot[data-aircraft="${n}"]`);
    if (slot) slot.hidden = n > appState.count;
  }
  shownStore.replace(snap.shownConditions ?? [1]);
  shownStore.sync();
  appState.savedEditCondition = snap.editCondition ?? 1;
  solveAllAndRefresh();
  if (snap.designState) appState.designTab?.restoreState?.(snap.designState);
  editRegistration?.select?.(appState.savedEditCondition);
}

function wireSaveLoad() {
  document.getElementById("work-save")?.addEventListener("click", () => {
    try {
      const snap = captureSnapshot();
      saveStore.write(snap);
      setSaveStatus(`Saved to browser · ${new Date().toLocaleTimeString()}`, true);
    } catch (err) {
      setSaveStatus(`Save failed: ${err?.message ?? err}`, false);
    }
  });

  document.getElementById("file-save-as")?.addEventListener("click", async () => {
    try {
      const snap = captureSnapshot();
      saveStore.write(snap);
      const rows = CONDITION_NUMBERS.filter((n) => n <= appState.count).map((n) => {
        const c = appState.conditions[n];
        const p = c.solved?.ok ? c.solved.result.public : null;
        return `<tr><td>#${n}</td><td>${esc(DELIVERY_MODE_LABELS[c.input.deliveryMode])}</td><td>${p ? `${formatFt(p.effectiveReleaseAltitudeMslFt)} ft` : "-"}</td><td>${p ? `${formatNm(p.bombRangeNm)} NM` : "-"}</td></tr>`;
      }).join("");
      const html = buildFlightHtml({
        title: "BDP Beta (v1.1b) Conditions",
        facts: [["Conditions", String(appState.count)], ["Saved", snap.savedAt]],
        sections: [{
          heading: "Conditions Summary",
          cards: [`<div class="card"><div class="result"><table><thead><tr><th>#</th><th>Mode</th><th>Release Alt</th><th>Bomb Range</th></tr></thead><tbody>${rows}</tbody></table></div></div>`],
        }],
        envelope: {
          format: FLIGHT_FILE_FORMAT,
          schemaVersion: FLIGHT_FILE_SCHEMA_VERSION,
          tool: "bdp-beta-v1.1b",
          scope: "flight",
          record: snap,
        },
      });
      const fileName = appState.currentFileName ?? `BDP_Beta_${new Date().toISOString().slice(0, 10)}.html`;
      const saved = await saveHtmlFile(html, fileName);
      if (saved?.status === "error") throw new Error(saved.error);
      if (saved?.status === "cancelled") return;
      if (saved?.name) {
        appState.currentFileName = saved.name;
        if (fileCurrentEl) fileCurrentEl.textContent = `현재 파일: ${saved.name}`;
      }
      setSaveStatus("Saved HTML snapshot", true);
    } catch (err) {
      if (err?.name !== "AbortError") setSaveStatus(`Save As failed: ${err?.message ?? err}`, false);
    }
  });

  document.getElementById("file-load")?.addEventListener("click", async () => {
    try {
      const file = await openHtmlFile();
      if (!file || file.status === "cancelled") return;
      if (file.status === "error") throw new Error(file.error);
      const parsed = readFlightHtml(file.text, { tool: "bdp-beta-v1.1b", scopes: ["flight"] });
      if (!parsed.ok) throw new Error(parsed.error);
      restoreSnapshot(parsed.envelope.record);
      appState.currentFileName = file.name;
      if (fileCurrentEl) fileCurrentEl.textContent = `현재 파일: ${file.name}`;
      setSaveStatus(`Loaded ${file.name}`, true);
    } catch (err) {
      if (err?.name !== "AbortError") setSaveStatus(`Load failed: ${err?.message ?? err}`, false);
    }
  });

  document.getElementById("work-default")?.addEventListener("click", () => {
    appState.count = 2;
    flightSizeSelect.value = "2";
    appState.conditions = createInitialConditions();
    for (const n of [2, 3, 4]) {
      const slot = followersRoot.querySelector(`.flight-slot[data-aircraft="${n}"]`);
      if (slot) slot.hidden = n > appState.count;
    }
    shownStore.replace([1, 2]);
    shownStore.sync();
    solveAllAndRefresh();
    setSaveStatus("Loaded Default conditions", true);
  });
}

// ---- Boot controller -----------------------------------------------------------------------------------------

const leadSection = document.querySelector(`[data-bdp-cond="1"]`);
if (leadSection) leadSection.innerHTML = bdpFormMarkup(1);
buildFollowerSlots();
wireFormEvents(document.getElementById("bdp-beta-calculator"));
wireSaveLoad();
installShownAircraftClicks((n) => {
  shownStore.toggle(n);
  shownStore.sync();
});

flightSizeSelect?.addEventListener("change", () => {
  const prevCount = appState.count;
  appState.count = Math.min(4, Math.max(1, Number(flightSizeSelect.value) || 1));
  for (const n of [2, 3, 4]) {
    const slot = followersRoot.querySelector(`.flight-slot[data-aircraft="${n}"]`);
    if (slot) slot.hidden = n > appState.count;
    // Newly enabled condition clones Condition #1 baseline so initial altitude/speed/position match identically
    if (n > prevCount && n <= appState.count) {
      appState.conditions[n].input = { ...appState.conditions[1].input };
    }
  }
  shownStore.prune(appState.count);
  shownStore.sync();
  solveAllAndRefresh();
});

// Load saved snapshot from browser storage if present
try {
  const loaded = saveStore.read();
  if (loaded?.ok && loaded.record) {
    restoreSnapshot(loaded.record);
    setSaveStatus("Loaded previous browser Save", true);
  } else {
    shownStore.replace([1, 2]);
    shownStore.sync();
    solveAllAndRefresh();
  }
} catch {
  shownStore.replace([1, 2]);
  shownStore.sync();
  solveAllAndRefresh();
}

export const bdpBetaUi = {
  getState: () => appState,
  setDesignTab(tab) {
    appState.designTab = tab;
  },
  applyRecommendedAngle(conditionNumber, angleDeg) {
    const entry = appState.conditions[conditionNumber];
    if (!entry) return;
    entry.input.loftAngleDeg = angleDeg;
    entry.input.loftAngleLocked = true;
    entry.input.loftDistanceNm = null;
    solveAndSync(conditionNumber);
    appState.designTab?.refresh();
    if (appState.activeBdpCenterVisible.length) renderCentreBdpViews(appState.activeBdpCenterVisible);
  },
  showBdpViews(visible) {
    renderCentreBdpViews(visible);
  },
  // wide-workspace-v1.1.mjs hooks
  visibleAircraft: () => shownStore.visible(),
  onVisibleAircraftChange: (fn) => shownStore.onChange(fn),
  syncShowAircraftButtons: () => shownStore.sync(),
  registerEditAircraft: (reg) => { editRegistration = reg; },
  savedEditAircraft: () => appState.savedEditCondition,
  syncDedPngButtons: () => {},
  installSectionDisclosure: () => {},
};
