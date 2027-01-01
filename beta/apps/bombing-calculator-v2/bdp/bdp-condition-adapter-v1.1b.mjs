import {
  calculateBombDeliveryV0_4Full,
  DELIVERY_MODE_LABELS,
  DELIVERY_MODES,
} from "../../../AG/bombing/bomb-delivery-planner/bomb-delivery-planner-v1.1.mjs";
import { WEAPON_DATABASE_V0_1 } from "../../../AG/bombing/bomb-delivery-planner/weapon-data-v1.1.mjs";
import { formatDeg, formatFt, formatNm, formatSec } from "../../../common/ui/display-precision-v1.1.mjs?v=1.1";

// BDP Beta (v1.1.b) Condition Adapter (owner 2026-12-29):
// Adapts the shared Flight (#1..#4) workspace infrastructure to 4 independent BDP comparison
// Conditions (Condition #1..#4) sharing identical origin/initial defaults with zero Formation offset.

export const CONDITION_NUMBERS = Object.freeze([1, 2, 3, 4]);
export const CONDITION_COLORS = Object.freeze({
  1: "#4c5966",
  2: "#8a3ab9",
  3: "#2f9e6e",
  4: "#b5651d",
});

export function defaultConditionInput(overrides = {}) {
  return {
    deliveryMode: "LOFT",
    weaponId: "M82",
    targetElevationMslFt: 0,
    initialSpeedMode: "CAS",
    initialSpeedValue: 500,
    initialAltitudeMslFt: 1000,
    rollInAltitudeMslFt: 1000,
    rollInAltitudeLinked: true,
    diveAngleDeg: 30,
    iaaDeg: null,
    trackingTimeSec: 5,
    releaseAltitudeMslFt: 6800,
    releaseSpeedKcas: 450,
    releaseSpeedLocked: false,
    angleOffDeg: 0,
    rollDirection: "RIGHT",
    rollInG: 4,
    rollInRollRateDegSec: 60,
    rollOutRollRateDegSec: 55,
    gOnsetRateGSec: 2,
    // Loft / DTOS 2-LOCK + Distance + G + Pull-up Power
    loftAngleDeg: 30,
    loftAngleLocked: true,
    loftHoldTimeSec: 0,
    loftHoldTimeLocked: false,
    loftDistanceNm: null,
    loftG: 4,
    pullUpSpeedModel: "MIL",
    // SEM / Recovery (Concept defaults: Slice SEM default for Loft/DTOS, 180° turn; CSEM supported)
    semEnd: "LEVEL",
    semTurnType: "SLICE",
    semTurnDirection: "LEFT",
    semTurnDeg: 180,
    semTurnG: 4,
    semTurnBankDeg: "",
    semTurnSpeedKcas: null,
    csemTargetFpaDeg: 30,
    recoveryG: 4,
    gOnsetTimeSec: 1.5,
    speedOvershootKcas: 15,
    fragmentHeightMarginPercent: 10,
    ...overrides,
  };
}

/**
 * Mode-switch transition helper: applies owner-approved mode defaults cleanly
 * (e.g. Level/Loft -> Angle-Off 0°, Dive/DTOS -> Angle-Off 90°, positive angles, Slice SEM default for Loft/DTOS).
 */
export function applyDeliveryModeSwitch(cond, nextMode) {
  if (!DELIVERY_MODES.includes(nextMode)) return { ...cond };
  const next = { ...cond, deliveryMode: nextMode };
  if (nextMode === "LEVEL") {
    next.angleOffDeg = 0;
    next.loftDistanceNm = null;
  } else if (nextMode === "DIVE") {
    if (!(next.diveAngleDeg > 0)) next.diveAngleDeg = 30;
    if (next.angleOffDeg === 0) next.angleOffDeg = 90;
    if (next.initialAltitudeMslFt < 4000) {
      next.initialAltitudeMslFt = 15000;
      next.rollInAltitudeMslFt = 15000;
      next.releaseAltitudeMslFt = 6800;
    }
    if (next.semTurnType === "SLICE" && !(Number(next.semTurnBankDeg) >= 60)) next.semTurnBankDeg = 120;
    next.loftDistanceNm = null;
  } else if (nextMode === "LOFT") {
    next.angleOffDeg = 0;
    if (!(next.loftAngleDeg > 0 && next.loftAngleDeg <= 45)) next.loftAngleDeg = 30;
    if (!(next.loftG > 1)) next.loftG = 4;
    next.loftDistanceNm = null;
    next.loftAngleLocked = true;
    next.loftHoldTimeLocked = false;
    next.loftHoldTimeSec = 0;
    next.semEnd = next.semEnd ?? "LEVEL";
    next.semTurnType = "SLICE";
    next.semTurnBankDeg = "";
  } else if (nextMode === "DTOS") {
    if (!(next.diveAngleDeg > 0)) next.diveAngleDeg = 20;
    if (next.angleOffDeg === 0) next.angleOffDeg = 90;
    if (next.initialAltitudeMslFt < 4000) {
      next.initialAltitudeMslFt = 12000;
      next.rollInAltitudeMslFt = 12000;
    }
    if (!(next.loftAngleDeg > 0 && next.loftAngleDeg <= 45)) next.loftAngleDeg = 25;
    if (!(next.loftG > 1)) next.loftG = 4;
    if (!(next.trackingTimeSec >= 0)) next.trackingTimeSec = 5;
    next.loftDistanceNm = null;
    next.loftAngleLocked = true;
    next.loftHoldTimeLocked = false;
    next.loftHoldTimeSec = 0;
    next.semEnd = next.semEnd ?? "LEVEL";
    next.semTurnType = "SLICE";
    next.semTurnBankDeg = "";
  }
  return next;
}

/**
 * Convert a UI Condition record into a clean BE request for calculateBombDeliveryV0_4Full.
 */
export function buildBdpRequestFromCondition(cond) {
  const mode = cond.deliveryMode ?? "LOFT";
  const entryAlt = cond.rollInAltitudeLinked ? cond.initialAltitudeMslFt : cond.rollInAltitudeMslFt;

  if (mode === "LOFT" || mode === "DTOS") {
    const manualBank = cond.semTurnBankDeg !== "" && cond.semTurnBankDeg !== null && cond.semTurnBankDeg !== undefined
      ? Number(cond.semTurnBankDeg)
      : null;
    const req = {
      deliveryMode: mode,
      weaponId: cond.weaponId,
      targetElevationMslFt: Number(cond.targetElevationMslFt) || 0,
      initialAltitudeMslFt: Number(entryAlt),
      initialSpeedMode: cond.initialSpeedMode || "CAS",
      initialSpeedValue: Number(cond.initialSpeedValue),
      angleOffDeg: Number(cond.angleOffDeg) || 0,
      rollInG: Number(cond.rollInG) || 4,
      loftAngleDeg: Number(cond.loftAngleDeg),
      loftAngleLocked: Boolean(cond.loftAngleLocked),
      loftHoldTimeSec: Math.round(Number(cond.loftHoldTimeSec) || 0),
      loftHoldTimeLocked: Boolean(cond.loftHoldTimeLocked),
      loftG: Number(cond.loftG) || 4,
      pullUpSpeedModel: cond.pullUpSpeedModel === "MAX_AB" ? "MAX_AB" : "MIL",
      releaseSpeedLocked: Boolean(cond.releaseSpeedLocked),
      ...(cond.releaseSpeedLocked && Number.isFinite(Number(cond.releaseSpeedKcas))
        ? { releaseSpeedKcas: Number(cond.releaseSpeedKcas) }
        : {}),
      ...(cond.loftDistanceNm !== null && cond.loftDistanceNm !== "" && Number.isFinite(Number(cond.loftDistanceNm))
        ? { loftDistanceNm: Number(cond.loftDistanceNm) }
        : {}),
      rollInRollRateDegSec: Number(cond.rollInRollRateDegSec) || 60,
      rollOutRollRateDegSec: Number(cond.rollOutRollRateDegSec) || 55,
      gOnsetRateGSec: Number(cond.gOnsetRateGSec) || 2,
      windDirectionDeg: 0,
      windSpeedKt: 0,
      fragmentHeightMarginPercent: Number(cond.fragmentHeightMarginPercent) || 10,
      semEnd: cond.semEnd || "LEVEL",
      semTurnType: cond.semTurnType || "SLICE",
      csemTargetFpaDeg: Number(cond.csemTargetFpaDeg) || 30,
      semTurnDirection: cond.semTurnDirection || "LEFT",
      semTurnDeg: Number(cond.semTurnDeg ?? 180),
      semTurnG: Number(cond.semTurnG) || 4,
      ...(Number.isFinite(manualBank) && manualBank >= 60 && manualBank <= 150 ? { semTurnBankDeg: manualBank } : {}),
    };
    if (mode === "DTOS") {
      req.diveAngleDeg = Number(cond.diveAngleDeg) || 20;
      req.trackingTimeSec = Number(cond.trackingTimeSec ?? 5);
    }
    return req;
  }

  if (mode === "LEVEL") {
    return {
      deliveryMode: "LEVEL",
      weaponId: cond.weaponId,
      targetElevationMslFt: Number(cond.targetElevationMslFt) || 0,
      initialAltitudeMslFt: Number(entryAlt),
      initialSpeedMode: cond.initialSpeedMode || "CAS",
      initialSpeedValue: Number(cond.initialSpeedValue),
      releaseAltitudeMslFt: Number(entryAlt),
      releaseSpeedKcas: Number(cond.releaseSpeedKcas) || Number(cond.initialSpeedValue),
      angleOffDeg: Number(cond.angleOffDeg) || 0,
      rollInG: Number(cond.rollInG) || 4,
      trackingTimeSec: Math.max(1, Number(cond.trackingTimeSec) || 5),
      solveMode: "time",
      rollInRollRateDegSec: Number(cond.rollInRollRateDegSec) || 60,
      rollOutRollRateDegSec: Number(cond.rollOutRollRateDegSec) || 55,
      gOnsetRateGSec: Number(cond.gOnsetRateGSec) || 2,
      windDirectionDeg: 0,
      windSpeedKt: 0,
      fragmentHeightMarginPercent: Number(cond.fragmentHeightMarginPercent) || 10,
    };
  }

  // DIVE
  const semTurnBankDeg = cond.semTurnType === "SLICE"
    ? Math.max(Math.ceil((Math.acos(1 / Math.max(1.1, Number(cond.semTurnG) || 4)) * 180) / Math.PI) + 5, Number(cond.semTurnBankDeg) || 120)
    : null;
  return {
    deliveryMode: "DIVE",
    weaponId: cond.weaponId,
    targetElevationMslFt: Number(cond.targetElevationMslFt) || 0,
    initialAltitudeMslFt: Number(entryAlt),
    initialSpeedMode: cond.initialSpeedMode || "CAS",
    initialSpeedValue: Number(cond.initialSpeedValue),
    diveAngleDeg: Number(cond.diveAngleDeg) || 30,
    ...(cond.iaaDeg !== null && cond.iaaDeg !== "" && Number.isFinite(Number(cond.iaaDeg)) ? { iaaDeg: Number(cond.iaaDeg) } : {}),
    releaseAltitudeMslFt: Number(cond.releaseAltitudeMslFt) || 6800,
    releaseSpeedKcas: Number(cond.releaseSpeedKcas) || 450,
    angleOffDeg: Math.max(1, Number(cond.angleOffDeg) || 90),
    rollInG: Number(cond.rollInG) || 4,
    trackingTimeSec: Number(cond.trackingTimeSec) || 5,
    solveMode: "height",
    rollInRollRateDegSec: Number(cond.rollInRollRateDegSec) || 60,
    rollOutRollRateDegSec: Number(cond.rollOutRollRateDegSec) || 55,
    gOnsetRateGSec: Number(cond.gOnsetRateGSec) || 2,
    windDirectionDeg: 0,
    windSpeedKt: 0,
    semEnd: cond.semEnd || "LEVEL",
    semTurnType: cond.semTurnType || "LEVEL",
    semTurnDirection: cond.semTurnDirection || "RIGHT",
    semTurnDeg: Number(cond.semTurnDeg ?? 180),
    semTurnG: Number(cond.semTurnG) || Number(cond.recoveryG) || 4,
    ...(semTurnBankDeg !== null ? { semTurnBankDeg } : {}),
    ...(cond.semTurnSpeedKcas !== null && cond.semTurnSpeedKcas !== "" && Number.isFinite(Number(cond.semTurnSpeedKcas))
      ? { semTurnSpeedKcas: Number(cond.semTurnSpeedKcas) }
      : {}),
    csemTargetFpaDeg: Number(cond.csemTargetFpaDeg) || 30,
    recoveryG: Number(cond.recoveryG) || 4,
    gOnsetTimeSec: Number(cond.gOnsetTimeSec) || 1.5,
    speedOvershootKcas: Number(cond.speedOvershootKcas) || 15,
    fragmentHeightMarginPercent: Number(cond.fragmentHeightMarginPercent) || 10,
  };
}

export function solveCondition(cond) {
  try {
    const request = buildBdpRequestFromCondition(cond);
    const result = calculateBombDeliveryV0_4Full(request);
    const warnings = result.public?.warnings ?? [];
    return {
      ok: true,
      status: warnings.length > 0 ? "WARNING" : "VALID",
      warnings,
      error: null,
      request,
      result,
    };
  } catch (err) {
    return {
      ok: false,
      status: "INVALID",
      warnings: [],
      error: err?.message ?? String(err),
      request: null,
      result: null,
    };
  }
}

// ---- 2D Profile Comparison Table Model (owner 2026-12-29) ------------------------------------------------------

const WEAPON_NAME_MAP = new Map(WEAPON_DATABASE_V0_1.map((w) => [w.id, w.name]));

const ALL_TABLE_COLUMNS = Object.freeze({
  bomb: { key: "bomb", label: "Bomb", modes: ["LEVEL", "DIVE", "LOFT", "DTOS"], get: (c) => WEAPON_NAME_MAP.get(c.input.weaponId) ?? c.input.weaponId },
  initAlt: { key: "initAlt", label: "Init Alt (ft)", modes: ["LEVEL", "DIVE", "LOFT", "DTOS"], get: (c) => c.solved?.ok ? formatFt(c.solved.result.public.resolvedInitialAltitudeMslFt) : "-" },
  initSpd: { key: "initSpd", label: "Init Spd (KCAS)", modes: ["LEVEL", "DIVE", "LOFT", "DTOS"], get: (c) => c.solved?.ok ? String(Math.round(c.solved.result.public.resolvedInitialSpeedKcas)) : "-" },
  angleOff: { key: "angleOff", label: "Angle-Off (°)", modes: ["LEVEL", "DIVE", "LOFT", "DTOS"], get: (c) => c.solved?.ok ? `${formatDeg(c.solved.result.canonicalInputs.angleOffDeg ?? 0)}°` : "-" },
  diveAngle: { key: "diveAngle", label: "Dive Ang (°)", modes: ["DIVE", "DTOS"], get: (c) => {
    const m = c.input.deliveryMode;
    return (m === "DIVE" || m === "DTOS") && c.solved?.ok ? `${formatDeg(c.solved.result.canonicalInputs.diveAngleDeg)}°` : "-";
  } },
  iaa: { key: "iaa", label: "IAA (°)", modes: ["DIVE"], get: (c) => (c.input.deliveryMode === "DIVE" && c.solved?.ok && Number.isFinite(c.solved.result.local?.aimOffAngleDeg)) ? `${formatDeg(c.solved.result.local.aimOffAngleDeg)}°` : "-" },
  trackAlt: { key: "trackAlt", label: "Track Alt (ft)", modes: ["DIVE", "DTOS"], get: (c) => {
    const m = c.input.deliveryMode;
    return (m === "DIVE" || m === "DTOS") && c.solved?.ok ? formatFt(c.solved.result.public.trackPointAltitudeMslFt) : "-";
  } },
  trackTime: { key: "trackTime", label: "Track Time (s)", modes: ["DIVE", "DTOS"], get: (c) => {
    const m = c.input.deliveryMode;
    return (m === "DIVE" || m === "DTOS") && c.solved?.ok ? `${formatSec(c.solved.result.public.trackingTimeSec)} s` : "-";
  } },
  tossStartAlt: { key: "tossStartAlt", label: "Loft/Toss Pt Alt (ft)", modes: ["LOFT", "DTOS"], get: (c) => {
    const m = c.input.deliveryMode;
    return (m === "LOFT" || m === "DTOS") && c.solved?.ok ? formatFt(c.solved.result.public.pupAltitudeMslFt) : "-";
  } },
  pullUpBottom: { key: "pullUpBottom", label: "Pull-Up Bottom (ft)", modes: ["DTOS"], get: (c) => (c.input.deliveryMode === "DTOS" && c.solved?.ok && c.solved.result.public.pullUpBottomAltitudeMslFt != null) ? formatFt(c.solved.result.public.pullUpBottomAltitudeMslFt) : "-" },
  loftAngle: { key: "loftAngle", label: "Loft/Toss Ang (°)", modes: ["LOFT", "DTOS"], get: (c) => {
    const m = c.input.deliveryMode;
    if (!(m === "LOFT" || m === "DTOS") || !c.solved?.ok) return "-";
    const p = c.solved.result.public;
    return Math.abs(p.actualReleaseLoftAngleDeg - p.targetLoftAngleDeg) > 0.5
      ? `${formatDeg(p.actualReleaseLoftAngleDeg)}° (${formatDeg(p.targetLoftAngleDeg)}°)`
      : `${formatDeg(p.targetLoftAngleDeg)}°`;
  } },
  holdTime: { key: "holdTime", label: "Hold Time (s)", modes: ["LOFT", "DTOS"], get: (c) => {
    const m = c.input.deliveryMode;
    return (m === "LOFT" || m === "DTOS") && c.solved?.ok ? `${Math.round(c.solved.result.public.loftHoldTimeSec)} s` : "-";
  } },
  loftG: { key: "loftG", label: "Loft/Toss G", modes: ["LOFT", "DTOS"], get: (c) => {
    const m = c.input.deliveryMode;
    return (m === "LOFT" || m === "DTOS") && c.solved?.ok ? `${(c.solved.result.public.loftG ?? 4).toFixed(1)} G` : "-";
  } },
  loftDist: { key: "loftDist", label: "Loft/Toss Dist (NM)", modes: ["LOFT", "DTOS"], get: (c) => {
    const m = c.input.deliveryMode;
    return (m === "LOFT" || m === "DTOS") && c.solved?.ok ? formatNm(c.solved.result.public.loftDistanceNm) : "-";
  } },
  releaseAlt: { key: "releaseAlt", label: "Release Alt (ft)", modes: ["LEVEL", "DIVE", "LOFT", "DTOS"], get: (c) => c.solved?.ok ? formatFt(c.solved.result.public.effectiveReleaseAltitudeMslFt) : "-" },
  releaseSpd: { key: "releaseSpd", label: "Release Spd (KCAS)", modes: ["LEVEL", "DIVE", "LOFT", "DTOS"], get: (c) => {
    if (!c.solved?.ok) return "-";
    const p = c.solved.result.public;
    const spd = Math.round(p.releaseSpeedKcas ?? c.solved.result.canonicalInputs.releaseSpeedKcas);
    if (p.powerRegime === "MAX_AB") return `${spd} (MAX AB)`;
    if (p.releaseSpeedLocked && p.powerRegime === "AB") return `${spd} (AB ${Math.round((p.requiredAbFraction ?? 0) * 100)}%)`;
    return String(spd);
  } },
  nltRelease: { key: "nltRelease", label: "NLT Release (ft)", modes: ["DIVE"], get: (c) => (c.input.deliveryMode === "DIVE" && c.solved?.ok && c.solved.result.public.nltReleaseMslFt != null) ? formatFt(c.solved.result.public.nltReleaseMslFt) : "-" },
  mapRange: { key: "mapRange", label: "MAP (NM)", modes: ["LEVEL", "DIVE", "LOFT", "DTOS"], get: (c) => c.solved?.ok && c.solved.result.public.groundRangeNm != null ? formatNm(c.solved.result.public.groundRangeNm) : "-" },
  bombRange: { key: "bombRange", label: "Bomb Range (NM)", modes: ["LEVEL", "DIVE", "LOFT", "DTOS"], get: (c) => c.solved?.ok ? formatNm(c.solved.result.public.bombRangeNm) : "-" },
  bombTof: { key: "bombTof", label: "Bomb TOF (s)", modes: ["LEVEL", "DIVE", "LOFT", "DTOS"], get: (c) => c.solved?.ok ? `${formatSec(c.solved.result.public.bombTofSec)} s` : "-" },
  bombApex: { key: "bombApex", label: "Bomb Apex (ft)", modes: ["LOFT", "DTOS"], get: (c) => (c.input.deliveryMode === "LOFT" || c.input.deliveryMode === "DTOS") && c.solved?.ok ? formatFt(c.solved.result.public.bombApexAltitudeMslFt) : "-" },
  aircraftApex: { key: "aircraftApex", label: "Loft/Toss Apex (ft)", modes: ["LOFT", "DTOS"], get: (c) => (c.input.deliveryMode === "LOFT" || c.input.deliveryMode === "DTOS") && c.solved?.ok ? formatFt(c.solved.result.public.aircraftApexAltitudeMslFt) : "-" },
  minTargetRangeS: { key: "minTargetRangeS", label: "Min Target Range (S) (NM)", modes: ["LOFT", "DTOS"], get: (c) => (c.input.deliveryMode === "LOFT" || c.input.deliveryMode === "DTOS") && c.solved?.ok ? formatNm(c.solved.result.public.minTargetRangeSlantNm) : "-" },
  minAlt: { key: "minAlt", label: "MINALT (ft)", modes: ["LEVEL", "DIVE", "LOFT", "DTOS"], get: (c) => c.solved?.ok && c.solved.result.public.minAltMslFt != null ? formatFt(c.solved.result.public.minAltMslFt) : "-" },
  semMinAlt: { key: "semMinAlt", label: "SEM Min Alt (ft)", modes: ["DIVE", "LOFT", "DTOS"], get: (c) => c.solved?.ok && Number.isFinite(c.solved.result.public.semMinimumAltitudeMslFt) ? formatFt(c.solved.result.public.semMinimumAltitudeMslFt) : "-" },
});

const MODE_COLUMN_ORDER = Object.freeze({
  LOFT: ["bomb", "initAlt", "initSpd", "angleOff", "loftAngle", "holdTime", "loftG", "loftDist", "releaseAlt", "releaseSpd", "bombRange", "bombTof", "bombApex", "aircraftApex", "minTargetRangeS", "minAlt", "semMinAlt"],
  DTOS: ["bomb", "initAlt", "initSpd", "angleOff", "diveAngle", "trackAlt", "trackTime", "tossStartAlt", "pullUpBottom", "loftAngle", "holdTime", "loftG", "loftDist", "releaseAlt", "releaseSpd", "mapRange", "bombRange", "bombTof", "bombApex", "aircraftApex", "minTargetRangeS", "minAlt", "semMinAlt"],
  DIVE: ["bomb", "initAlt", "initSpd", "angleOff", "diveAngle", "iaa", "trackAlt", "trackTime", "releaseAlt", "releaseSpd", "nltRelease", "mapRange", "bombRange", "bombTof", "minAlt", "semMinAlt"],
  LEVEL: ["bomb", "initAlt", "initSpd", "angleOff", "releaseAlt", "releaseSpd", "mapRange", "bombRange", "bombTof", "minAlt"],
});

/**
 * Build comparison table columns & rows according to owner 2026-12-29 rules:
 * - Only highlighted conditions appear.
 * - If all highlighted conditions have the same Delivery Mode: omit Mode column (sticky count = 1, '#' only).
 * - If mixed Delivery Modes: prepend Mode as col 0, '#' as col 1 (sticky count = 2, frozen through '#' on mobile).
 * - Column order follows Condition #1's mode first, then includes any extra columns needed by other highlighted modes.
 */
export function buildComparisonTableModel(conditionsByNumber, highlightedNumbers = [1]) {
  const rowsData = highlightedNumbers
    .map((n) => conditionsByNumber[n])
    .filter(Boolean);
  const modeSet = new Set(rowsData.map((r) => r.input.deliveryMode));
  const isMixedMode = modeSet.size > 1;
  const leadMode = (conditionsByNumber[1]?.input?.deliveryMode) ?? rowsData[0]?.input?.deliveryMode ?? "LOFT";

  // Start with #1's mode order, then append any remaining columns used by other highlighted modes
  const orderedKeys = [];
  const seen = new Set();
  for (const key of MODE_COLUMN_ORDER[leadMode] ?? MODE_COLUMN_ORDER.LOFT) {
    if (!seen.has(key)) { orderedKeys.push(key); seen.add(key); }
  }
  for (const m of modeSet) {
    for (const key of MODE_COLUMN_ORDER[m] ?? []) {
      if (!seen.has(key)) { orderedKeys.push(key); seen.add(key); }
    }
  }

  // Refine labels when single-mode (e.g., pure LOFT says "Loft Angle" instead of "Loft/Toss Angle")
  const singleMode = !isMixedMode ? [...modeSet][0] : null;
  const resolveLabel = (col) => {
    if (singleMode === "LOFT") return col.label.replace(/Loft\/Toss/g, "Loft");
    if (singleMode === "DTOS") return col.label.replace(/Loft\/Toss/g, "Toss");
    return col.label;
  };

  const columns = [];
  if (isMixedMode) {
    columns.push({ key: "mode", label: "Mode", sticky: true, stickyIndex: 0 });
  }
  columns.push({ key: "number", label: "#", sticky: true, stickyIndex: isMixedMode ? 1 : 0 });
  for (const key of orderedKeys) {
    const def = ALL_TABLE_COLUMNS[key];
    columns.push({ key: def.key, label: resolveLabel(def), sticky: false });
  }

  const rows = rowsData.map((entry) => {
    const cells = {};
    if (isMixedMode) cells.mode = DELIVERY_MODE_LABELS[entry.input.deliveryMode] ?? entry.input.deliveryMode;
    cells.number = `#${entry.number}`;
    for (const key of orderedKeys) {
      cells[key] = ALL_TABLE_COLUMNS[key].get(entry);
    }
    return {
      number: entry.number,
      color: CONDITION_COLORS[entry.number] ?? "#2563eb",
      status: entry.solved?.status ?? "INVALID",
      cells,
    };
  });

  return {
    isMixedMode,
    stickyCount: isMixedMode ? 2 : 1,
    leadMode,
    columns,
    rows,
  };
}

/**
 * Build Result tab rows for a single condition (mode-aware; DTOS ends with Toss Start Altitude).
 */
export function buildResultRowsForCondition(entry) {
  if (!entry?.solved?.ok) return [];
  const p = entry.solved.result.public;
  const input = entry.solved.result.canonicalInputs;
  const mode = p.deliveryMode ?? entry.input.deliveryMode;
  const rows = [
    { label: "Delivery Mode", value: DELIVERY_MODE_LABELS[mode] ?? mode, summary: true },
  ];

  if (mode === "LOFT" || mode === "DTOS") {
    const isDtoss = mode === "DTOS";
    const prefix = isDtoss ? "Toss" : "Loft";
    if (isDtoss) {
      rows.push(
        { label: "Dive Angle", value: `${formatDeg(input.diveAngleDeg)}°`, summary: true },
        { label: "Track Point Altitude", value: `${formatFt(p.trackPointAltitudeMslFt)} ft MSL`, summary: false },
        { label: "Tracking Time", value: `${formatSec(p.trackingTimeSec)} s`, summary: true },
        { label: "Pull-Up Bottom", value: p.pullUpBottomAltitudeMslFt != null ? `${formatFt(p.pullUpBottomAltitudeMslFt)} ft MSL` : "-", summary: false },
      );
    }
    rows.push(
      { label: `${prefix} Angle`, value: `${formatDeg(p.targetLoftAngleDeg)}° (Actual ${formatDeg(p.actualReleaseLoftAngleDeg)}°)`, summary: true },
      { label: `${prefix} Hold Time`, value: `${Math.round(p.loftHoldTimeSec)} s`, summary: true },
      { label: `${prefix} G`, value: `${(p.loftG ?? 4).toFixed(1)} G`, summary: false },
      { label: `${prefix} Distance`, value: `${formatNm(p.loftDistanceNm)} NM`, summary: true },
      { label: "Release Altitude", value: `${formatFt(p.effectiveReleaseAltitudeMslFt)} ft MSL`, summary: true },
      { label: "Release Speed", value: `${Math.round(p.releaseSpeedKcas)} KCAS (${p.releaseSpeedLocked ? (p.powerRegime === "AB" ? `AB ${Math.round((p.requiredAbFraction ?? 0) * 100)}%` : p.powerRegime) : "MIL"})`, summary: true },
      { label: "Bomb Range / TOF", value: `${formatNm(p.bombRangeNm)} NM / ${formatSec(p.bombTofSec)} s`, summary: true },
      { label: "Bomb Apex", value: `${formatFt(p.bombApexAltitudeMslFt)} ft MSL`, summary: false },
      { label: `${prefix} Apex`, value: `${formatFt(p.aircraftApexAltitudeMslFt)} ft MSL`, summary: true },
      { label: "Min Target Range (S)", value: `${formatNm(p.minTargetRangeSlantNm)} NM`, summary: true },
      { label: "MINALT", value: `${formatFt(p.minAltMslFt)} ft MSL`, summary: false },
      {
        label: "SEM Mode",
        value: p.semEndMode === "CLIMB"
          ? `CSEM (+${formatDeg(p.csemTargetFpaDeg)}°)`
          : p.semTurnType === "SLICE"
            ? `Slice SEM (${formatDeg(p.semSliceBankDeg)}° bank · ${formatFt(p.semLevelOffAltitudeMslFt)} ft)`
            : "Level SEM",
        summary: false,
      },
    );
    if (p.rollInRangeNm != null) {
      rows.push(
        { label: "Roll-in Range", value: `${formatNm(p.rollInRangeNm)} NM`, summary: false },
        { label: "Roll-in Lead Angle", value: `${formatDeg(p.leadAngleDeg)}°`, summary: false },
      );
    }
    // Owner 2026-12-29: DTOS Result ends with Toss Start Altitude
    if (isDtoss) {
      rows.push({ label: "Toss Start Altitude", value: `${formatFt(p.pupAltitudeMslFt)} ft MSL`, summary: true });
    } else {
      rows.push({ label: "Loft Point Altitude", value: `${formatFt(p.pupAltitudeMslFt)} ft MSL`, summary: false });
    }
    return rows;
  }

  if (mode === "LEVEL") {
    rows.push(
      { label: "Release Altitude", value: `${formatFt(p.effectiveReleaseAltitudeMslFt)} ft MSL`, summary: true },
      { label: "Release Speed", value: `${Math.round(p.releaseSpeedKcas ?? input.releaseSpeedKcas)} KCAS`, summary: true },
      { label: "Angle-Off", value: `${formatDeg(input.angleOffDeg ?? 0)}°`, summary: false },
      { label: "Bomb Range / TOF", value: `${formatNm(p.bombRangeNm)} NM / ${formatSec(p.bombTofSec)} s`, summary: true },
      { label: "MINALT", value: `${formatFt(p.minAltMslFt)} ft MSL`, summary: false },
    );
    return rows;
  }

  // DIVE
  rows.push(
    { label: "Effective Release Altitude", value: `${formatFt(p.effectiveReleaseAltitudeMslFt)} ft MSL`, summary: true },
    { label: "Roll-In Altitude", value: `${formatFt(p.resolvedInitialAltitudeMslFt)} ft MSL`, summary: false },
    { label: "Track Point Altitude", value: `${formatFt(p.trackPointAltitudeMslFt)} ft MSL`, summary: false },
    { label: "Dive Angle / IAA", value: `${formatDeg(input.diveAngleDeg)}° / ${Number.isFinite(entry.solved.result.local?.aimOffAngleDeg) ? `${formatDeg(entry.solved.result.local.aimOffAngleDeg)}°` : "-"}`, summary: true },
    { label: "Tracking Time", value: `${formatSec(p.trackingTimeSec)} s`, summary: true },
    { label: "Roll-in Range", value: `${formatNm(p.rollInRangeNm)} NM`, summary: false },
    { label: "MAP (Ground Range)", value: `${formatNm(p.groundRangeNm)} NM`, summary: true },
    { label: "Roll-in Lead Angle", value: `${formatDeg(p.leadAngleDeg)}°`, summary: true },
    { label: "NLT Release", value: p.nltReleaseMslFt != null ? `${formatFt(p.nltReleaseMslFt)} ft MSL` : "N/A", summary: true },
    { label: "MINALT", value: `${formatFt(p.minAltMslFt)} ft MSL`, summary: false },
    { label: "SEM Minimum Altitude", value: Number.isFinite(p.semMinimumAltitudeMslFt) ? `${formatFt(p.semMinimumAltitudeMslFt)} ft MSL` : "N/A", summary: false },
    { label: "Bomb Range / TOF", value: `${formatNm(p.bombRangeNm)} NM / ${formatSec(p.bombTofSec)} s`, summary: true },
  );
  return rows;
}
