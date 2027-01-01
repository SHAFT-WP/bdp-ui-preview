import { casToTas, machToTas, tasToCas } from "../../../common/airspeed/airspeed-v1.1.mjs";
import { ACTIVE_BALLISTIC_MODEL_ID } from "./ballistics-v1.1.mjs";
import { windComponents } from "./flight-path-wind-v1.1.mjs";
import { getWeaponById } from "./weapon-data-v1.1.mjs";
import { ROLL_IN_ONSET_DEFAULTS, ROLL_IN_SPEED_MODELS, integrateRollInV0_2 } from "./roll-in-v1.1.mjs";
import { flyDiveTrackMilForTime } from "./dive-track-mil-v1.1.mjs";
import {
  ACTIVE_LOFT_BALLISTIC_MODEL_ID,
  calculateLoftBallistics,
  LOFT_BALLISTICS_MODEL_V1_1B,
} from "./loft-ballistics-v1.1b.mjs";
import { solveLoftPullUp, LOFT_PULL_UP_MODEL_V1_1B, LoftPullUpError } from "./loft-pull-up-v1.1b.mjs";
import { integrateLoftEgress, evaluateLoftDeconfliction, LOFT_EGRESS_MODEL_V1_1B } from "./loft-egress-v1.1b.mjs";

const FT_PER_NM = 6076.11549;
const DEG = Math.PI / 180;

export const LOFT_DTOS_MODEL_V1_1B = Object.freeze({
  id: "bdp-loft-dtos-v1.1b",
  version: "1.1b",
  status: "BMS 4.38.2 TACVIEW CALIBRATED (LD Mk-82 LOFT ballistics, 1.5 s AB spool-up, Full-G MIL-bleed Slice SEM)",
  deliveryModes: Object.freeze(["LOFT", "DTOS"]),
  deliveryModeLabels: Object.freeze({ LOFT: "Loft", DTOS: "DTOS" }),
  solveDrivers: Object.freeze(["ANGLE", "SEM_END_RANGE"]),
  designerPriorities: Object.freeze(["MAX_RANGE", "MIN_EXPOSURE"]),
  defaultLoftG: 4,
  defaultTossG: 4,
  maxLoftAngleDeg: 45,
  minScanLoftAngleDeg: 1,
  ballisticsModel: LOFT_BALLISTICS_MODEL_V1_1B,
  pullUpModel: LOFT_PULL_UP_MODEL_V1_1B,
  egressModel: LOFT_EGRESS_MODEL_V1_1B,
});

export class LoftDtosSolveError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "LoftDtosSolveError";
    this.code = code;
    this.details = details;
    this.cacheable = true;
  }
}

function finite(name, value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be finite`);
  }
  return value;
}

function optionalFinite(name, value) {
  if (value === undefined || value === null) return null;
  return finite(name, value);
}

function choice(name, value, allowed, fallback) {
  const chosen = value ?? fallback;
  if (!allowed.includes(chosen)) {
    throw new RangeError(`${name} must be one of ${allowed.join(", ")}`);
  }
  return chosen;
}

function normalizeLoftDtosInput(rawInput) {
  if (!rawInput || typeof rawInput !== "object") throw new TypeError("rawInput must be an object");
  const deliveryMode = choice("deliveryMode", rawInput.deliveryMode, LOFT_DTOS_MODEL_V1_1B.deliveryModes, "LOFT");
  if (rawInput.windSpeedMps !== undefined || rawInput.windSpeed !== undefined) {
    throw new TypeError("BDP v1.1b wind input uses windSpeedKt only; m/s wind aliases are not supported");
  }

  const targetElevationMslFt = finite("targetElevationMslFt", rawInput.targetElevationMslFt ?? 31);
  const initialAltitudeMslFt = finite("initialAltitudeMslFt", rawInput.initialAltitudeMslFt ?? (deliveryMode === "LOFT" ? 1000 : 12000));
  if (!(initialAltitudeMslFt > targetElevationMslFt)) {
    throw new RangeError("initialAltitudeMslFt must be above targetElevationMslFt");
  }
  const initialSpeedMode = choice("initialSpeedMode", rawInput.initialSpeedMode, ["CAS", "MACH"], "CAS");
  const initialSpeedValue = finite("initialSpeedValue", rawInput.initialSpeedValue ?? (deliveryMode === "LOFT" ? 500 : 400));
  if (!(initialSpeedValue > 0)) throw new RangeError("initialSpeedValue must be > 0");

  // Default driver: ANGLE (direct Input tab with 2-LOCK); SEM_END_RANGE remains supported when explicitly requested.
  const defaultDriver = rawInput.semEndTargetRangeNm !== undefined && rawInput.semEndTargetRangeNm !== null
    ? "SEM_END_RANGE"
    : "ANGLE";
  const loftSolveDriver = choice("loftSolveDriver", rawInput.loftSolveDriver, LOFT_DTOS_MODEL_V1_1B.solveDrivers, defaultDriver);

  let semEndTargetRangeNm = optionalFinite("semEndTargetRangeNm", rawInput.semEndTargetRangeNm);
  const rawAngle = rawInput.loftAngleDeg ?? rawInput.tossAngleDeg;
  let loftAngleDeg = optionalFinite("loftAngleDeg", rawAngle);

  const loftAngleLocked = rawInput.loftAngleLocked ?? rawInput.tossAngleLocked ?? true;
  if (typeof loftAngleLocked !== "boolean") throw new TypeError("loftAngleLocked must be a boolean");
  const loftHoldTimeLocked = rawInput.loftHoldTimeLocked ?? rawInput.tossHoldTimeLocked ?? false;
  if (typeof loftHoldTimeLocked !== "boolean") throw new TypeError("loftHoldTimeLocked must be a boolean");

  // Whole-second input rule (owner 2026-12-29): Loft/Toss Hold Time uses 1 s integer input/display.
  const rawHoldTime = rawInput.loftHoldTimeSec ?? rawInput.tossHoldTimeSec;
  const enteredHoldTimeSec = rawHoldTime !== undefined && rawHoldTime !== null
    ? Math.round(finite("loftHoldTimeSec", rawHoldTime))
    : 0;
  if (enteredHoldTimeSec < 0) {
    throw new RangeError("loftHoldTimeSec input must be >= 0 (negative hold time is a calculated deficit)");
  }

  if (loftSolveDriver === "SEM_END_RANGE") {
    if (semEndTargetRangeNm === null) semEndTargetRangeNm = 2.5;
    if (!(semEndTargetRangeNm > 0)) throw new RangeError("semEndTargetRangeNm must be > 0");
  } else {
    if (loftAngleDeg === null) loftAngleDeg = 30;
    if (!(loftAngleDeg > 0 && loftAngleDeg <= LOFT_DTOS_MODEL_V1_1B.maxLoftAngleDeg)) {
      throw new RangeError(`loftAngleDeg must be > 0 and <= ${LOFT_DTOS_MODEL_V1_1B.maxLoftAngleDeg}`);
    }
  }

  // Universal Angle-Off / MAP + Roll-in contract (owner 2026-12-29):
  // - LOFT defaults to Angle-Off = 0° (straight-in level; > 0° applies 0° level-turn Roll-in).
  // - DTOS defaults to Angle-Off = 90° (dive slice-turn Roll-in; 0° straight-in dive also permitted).
  const defaultAngleOff = deliveryMode === "DTOS" ? 90 : 0;
  const angleOffDeg = finite("angleOffDeg", rawInput.angleOffDeg ?? defaultAngleOff);
  if (!(angleOffDeg >= 0 && angleOffDeg < 180)) {
    throw new RangeError("angleOffDeg must be >= 0 and < 180");
  }
  const rollInG = finite("rollInG", rawInput.rollInG ?? 4);
  if (!(rollInG > 1 && rollInG <= 9)) throw new RangeError("rollInG must be > 1 and <= 9");
  const rollInSpeedModel = choice("rollInSpeedModel", rawInput.rollInSpeedModel, ROLL_IN_SPEED_MODELS, "HOLD");
  const rollInStartFpaDeg = finite("rollInStartFpaDeg", rawInput.rollInStartFpaDeg ?? 0);
  if (!(rollInStartFpaDeg >= 0 && rollInStartFpaDeg < 90)) {
    throw new RangeError("rollInStartFpaDeg must be in [0, 90)");
  }

  let diveAngleDeg = null;
  let trackingTimeSec = null;
  let diveSpeedCapKcas = null;

  if (deliveryMode === "DTOS") {
    diveAngleDeg = finite("diveAngleDeg", rawInput.diveAngleDeg ?? 20);
    if (!(diveAngleDeg > 0 && diveAngleDeg < 90)) {
      throw new RangeError("DTOS diveAngleDeg must be > 0 and < 90 (positive downward magnitude)");
    }
    trackingTimeSec = finite("trackingTimeSec", rawInput.trackingTimeSec ?? 5);
    if (!(trackingTimeSec >= 0)) throw new RangeError("DTOS trackingTimeSec must be >= 0");
    diveSpeedCapKcas = optionalFinite("diveSpeedCapKcas", rawInput.diveSpeedCapKcas);
    if (diveSpeedCapKcas !== null && !(diveSpeedCapKcas > 0)) throw new RangeError("diveSpeedCapKcas must be > 0");
  } else if (rawInput.diveAngleDeg !== undefined && rawInput.diveAngleDeg !== null && rawInput.diveAngleDeg !== 0) {
    throw new RangeError("LOFT deliveryMode does not accept non-zero diveAngleDeg");
  }

  const rawLoftG = rawInput.loftG ?? rawInput.tossG ?? rawInput.loftPullUpG;
  const loftPullUpG = finite(
    "loftG",
    rawLoftG ?? (deliveryMode === "DTOS" ? LOFT_DTOS_MODEL_V1_1B.defaultTossG : LOFT_DTOS_MODEL_V1_1B.defaultLoftG),
  );
  if (!(loftPullUpG > 1 && loftPullUpG <= 9)) throw new RangeError("loftG must be > 1 and <= 9");
  const gOnsetRateGSec = finite("gOnsetRateGSec", rawInput.gOnsetRateGSec ?? ROLL_IN_ONSET_DEFAULTS.gOnsetRateGSec);
  const rollInRollRateDegSec = finite("rollInRollRateDegSec", rawInput.rollInRollRateDegSec ?? ROLL_IN_ONSET_DEFAULTS.rollInRollRateDegSec);
  const rollOutRollRateDegSec = finite("rollOutRollRateDegSec", rawInput.rollOutRollRateDegSec ?? ROLL_IN_ONSET_DEFAULTS.rollOutRollRateDegSec);
  if (!(gOnsetRateGSec > 0) || !(rollInRollRateDegSec > 0) || !(rollOutRollRateDegSec > 0)) {
    throw new RangeError("onset rates must be > 0");
  }

  const pullUpSpeedModel = choice("pullUpSpeedModel", rawInput.pullUpSpeedModel, LOFT_PULL_UP_MODEL_V1_1B.speedModels, "MIL");
  const abSpoolUpSec = optionalFinite("abSpoolUpSec", rawInput.abSpoolUpSec) ?? LOFT_PULL_UP_MODEL_V1_1B.abSpoolUpSec;
  if (abSpoolUpSec < 0) throw new RangeError("abSpoolUpSec must be >= 0");
  const releaseSpeedLocked = rawInput.releaseSpeedLocked ?? false;
  if (typeof releaseSpeedLocked !== "boolean") throw new TypeError("releaseSpeedLocked must be a boolean");
  const releaseSpeedKcas = optionalFinite("releaseSpeedKcas", rawInput.releaseSpeedKcas);
  if (releaseSpeedKcas !== null && !(releaseSpeedKcas > 0)) {
    throw new RangeError("releaseSpeedKcas must be > 0");
  }

  const rawDistance = rawInput.loftDistanceNm ?? rawInput.tossDistanceNm ?? rawInput.pupRangeNm;
  const loftDistanceNm = optionalFinite("loftDistanceNm", rawDistance);
  const pupRangeOffsetNm = optionalFinite("pupRangeOffsetNm", rawInput.pupRangeOffsetNm);
  if (loftDistanceNm !== null && !(loftDistanceNm > 0)) throw new RangeError("loftDistanceNm must be > 0");
  if (loftDistanceNm !== null && pupRangeOffsetNm !== null) {
    throw new RangeError("Specify either loftDistanceNm/pupRangeNm or pupRangeOffsetNm, not both");
  }

  const windDirectionDeg = finite("windDirectionDeg", rawInput.windDirectionDeg ?? 0);
  const windSpeedKt = finite("windSpeedKt", rawInput.windSpeedKt ?? 0);
  if (!(windSpeedKt >= 0)) throw new RangeError("windSpeedKt must be >= 0");

  const fragmentHeightMarginPercent = finite("fragmentHeightMarginPercent", rawInput.fragmentHeightMarginPercent ?? 10);
  if (fragmentHeightMarginPercent < 0) throw new RangeError("fragmentHeightMarginPercent must be >= 0");

  const semEnd = choice("semEnd", rawInput.semEnd, LOFT_EGRESS_MODEL_V1_1B.semEnds, LOFT_EGRESS_MODEL_V1_1B.defaults.semEnd);
  const semTurnType = choice("semTurnType", rawInput.semTurnType, LOFT_EGRESS_MODEL_V1_1B.semTurnTypes, LOFT_EGRESS_MODEL_V1_1B.defaults.semTurnType);
  const csemTargetFpaDeg = finite("csemTargetFpaDeg", rawInput.csemTargetFpaDeg ?? LOFT_EGRESS_MODEL_V1_1B.defaults.csemTargetFpaDeg);
  if (!(csemTargetFpaDeg > 20 && csemTargetFpaDeg < 90)) {
    throw new RangeError("csemTargetFpaDeg must be > 20 and < 90");
  }
  const semDelaySec = finite("semDelaySec", rawInput.semDelaySec ?? LOFT_EGRESS_MODEL_V1_1B.defaults.semDelaySec);
  if (semDelaySec < 0) throw new RangeError("semDelaySec must be >= 0");
  const semTurnDirection = choice("semTurnDirection", rawInput.semTurnDirection, LOFT_EGRESS_MODEL_V1_1B.directions, LOFT_EGRESS_MODEL_V1_1B.defaults.semTurnDirection);
  const semTurnBankDeg = optionalFinite("semTurnBankDeg", rawInput.semTurnBankDeg);
  if (semTurnBankDeg !== null && !(semTurnBankDeg >= 60 && semTurnBankDeg <= 150)) {
    throw new RangeError("semTurnBankDeg must be in [60, 150]");
  }
  const semTurnG = finite("semTurnG", rawInput.semTurnG ?? LOFT_EGRESS_MODEL_V1_1B.defaults.semTurnG);
  if (!(semTurnG > 1 && semTurnG <= 9)) throw new RangeError("semTurnG must be > 1 and <= 9");
  const semTurnDeg = finite("semTurnDeg", rawInput.semTurnDeg ?? LOFT_EGRESS_MODEL_V1_1B.defaults.semTurnDeg);
  if (!(semTurnDeg >= 0 && semTurnDeg <= 360)) throw new RangeError("semTurnDeg must be in [0, 360]");
  const semMinAltitudeAglFt = finite("semMinAltitudeAglFt", rawInput.semMinAltitudeAglFt ?? LOFT_EGRESS_MODEL_V1_1B.defaults.semMinAltitudeAglFt);
  if (semMinAltitudeAglFt < 0) throw new RangeError("semMinAltitudeAglFt must be >= 0");

  return {
    deliveryMode,
    weaponId: rawInput.weaponId ?? "M82",
    targetElevationMslFt,
    initialAltitudeMslFt,
    initialSpeedMode,
    initialSpeedValue,
    loftSolveDriver,
    semEndTargetRangeNm,
    loftAngleDeg,
    loftAngleLocked,
    loftHoldTimeSec: enteredHoldTimeSec,
    loftHoldTimeLocked,
    loftDistanceNm,
    pupRangeNm: loftDistanceNm,
    pupRangeOffsetNm,
    diveAngleDeg,
    angleOffDeg,
    rollInG,
    trackingTimeSec,
    rollInSpeedModel,
    rollInStartFpaDeg,
    diveSpeedCapKcas,
    loftPullUpG,
    loftG: loftPullUpG,
    pullUpSpeedModel,
    abSpoolUpSec,
    releaseSpeedLocked,
    releaseSpeedKcas,
    gOnsetRateGSec,
    rollInRollRateDegSec,
    rollOutRollRateDegSec,
    windDirectionDeg,
    windSpeedKt,
    fragmentHeightMarginPercent,
    ballisticModelId: rawInput.ballisticModelId ?? ACTIVE_LOFT_BALLISTIC_MODEL_ID,
    ballisticConfig: rawInput.ballisticConfig ?? null,
    semEnd,
    semTurnType,
    csemTargetFpaDeg,
    semDelaySec,
    semTurnDirection,
    semTurnBankDeg,
    semTurnG,
    semTurnDeg,
    semMinAltitudeAglFt,
  };
}

/**
 * Evaluate Loft/Toss Distance (NM) at a trial angle with fixed holdTimeSec (>= 0).
 */
function evaluateLoftDistanceAtAngle(angleDeg, holdTimeSec, ctx) {
  const pullUp = solveLoftPullUp({
    startAltitudeMslFt: ctx.pupAltitudeMslFt,
    startTasKt: ctx.pupTasKt,
    startFpaDeg: ctx.pupFpaDeg,
    targetLoftAngleDeg: angleDeg,
    pullUpG: ctx.input.loftPullUpG,
    gOnsetRateGSec: ctx.input.gOnsetRateGSec,
    speedModel: ctx.pullUpSpeedModel,
    abSpoolUpSec: ctx.input.abSpoolUpSec,
    releaseSpeedLocked: ctx.input.releaseSpeedLocked,
    targetReleaseSpeedKcas: ctx.input.releaseSpeedKcas,
    holdSpeedMode: ctx.input.initialSpeedMode,
    holdSpeedValue: ctx.input.initialSpeedValue,
    targetElevationMslFt: ctx.input.targetElevationMslFt,
    weapon: ctx.weapon,
    windDirectionDeg: ctx.input.windDirectionDeg,
    windSpeedKt: ctx.input.windSpeedKt,
    ballisticModelId: ctx.input.ballisticModelId,
    ballisticConfig: ctx.input.ballisticConfig,
    requestedPupRangeFt: null,
    requestedClimbHoldSec: holdTimeSec,
    collectDomain: false,
  });
  const bomb = calculateLoftBallistics({
    loftAngleDeg: pullUp.actualReleaseFpaDeg,
    releaseAltitudeMslFt: pullUp.release.altitudeMslFt,
    targetElevationMslFt: ctx.input.targetElevationMslFt,
    releaseTasKt: pullUp.release.tasKt,
    weapon: ctx.weapon,
    windDirectionDeg: ctx.input.windDirectionDeg,
    windSpeedKt: ctx.input.windSpeedKt,
    modelId: ctx.input.ballisticModelId,
    ballisticConfig: ctx.input.ballisticConfig,
    collectSamples: false,
  });
  return (pullUp.groundDistanceFt + bomb.bombRangeFt) / FT_PER_NM;
}

/**
 * 2-LOCK solver (Hold Time LOCK ON, Angle OFF): solve lowest-exposure Loft/Toss Angle in [1°, 45°]
 * whose Loft/Toss Distance equals targetDistanceNm at fixed holdTimeSec (>= 0).
 */
function solveLoftAngleForDistance(targetDistanceNm, holdTimeSec, ctx) {
  const minAngle = LOFT_DTOS_MODEL_V1_1B.minScanLoftAngleDeg;
  const maxAngle = LOFT_DTOS_MODEL_V1_1B.maxLoftAngleDeg;
  const grid = [];
  let maxVal = -Infinity;
  let maxValAngle = minAngle;

  for (let deg = minAngle; deg <= maxAngle; deg += 2) {
    try {
      const val = evaluateLoftDistanceAtAngle(deg, holdTimeSec, ctx);
      grid.push({ deg, val });
      if (val > maxVal) {
        maxVal = val;
        maxValAngle = deg;
      }
    } catch {
      // Skip angles that violate climb speed limit at long holdTimeSec
    }
  }
  if (grid.length > 0 && grid[grid.length - 1].deg !== maxAngle) {
    try {
      const val = evaluateLoftDistanceAtAngle(maxAngle, holdTimeSec, ctx);
      grid.push({ deg: maxAngle, val });
      if (val > maxVal) {
        maxVal = val;
        maxValAngle = maxAngle;
      }
    } catch {
      // Ignore if maxAngle hits speed limit
    }
  }

  if (grid.length === 0) {
    throw new LoftDtosSolveError(
      "LOFT_DISTANCE_UNREACHABLE",
      `No valid Loft/Toss Angle found for Hold Time ${holdTimeSec} s`,
      { holdTimeSec },
    );
  }

  if (targetDistanceNm < grid[0].val - 1e-6) {
    throw new LoftDtosSolveError(
      "LOFT_DISTANCE_BELOW_MIN_ANGLE",
      `Requested Loft/Toss Distance (${targetDistanceNm.toFixed(2)} NM) is shorter than minimum angle (${minAngle}° gives ${grid[0].val.toFixed(2)} NM at Hold ${holdTimeSec} s)`,
      { minAngleDeg: minAngle, minDistanceNm: grid[0].val, maxDistanceNm: maxVal, maxDistanceAngleDeg: maxValAngle },
    );
  }

  // First upward crossing gives the lowest-exposure angle
  let bracket = null;
  for (let i = 1; i < grid.length; i += 1) {
    if (grid[i].val >= targetDistanceNm) {
      bracket = [grid[i - 1], grid[i]];
      break;
    }
  }
  if (!bracket) {
    throw new LoftDtosSolveError(
      "LOFT_DISTANCE_UNREACHABLE",
      `Requested Loft/Toss Distance (${targetDistanceNm.toFixed(2)} NM) exceeds maximum achievable (${maxVal.toFixed(2)} NM at +${maxValAngle}° with Hold ${holdTimeSec} s)`,
      { maxAchievableDistanceNm: maxVal, atLoftAngleDeg: maxValAngle, holdTimeSec },
    );
  }

  let lo = bracket[0].deg;
  let hi = bracket[1].deg;
  for (let iter = 0; iter < 24 && hi - lo > 1e-4; iter += 1) {
    const mid = (lo + hi) / 2;
    if (evaluateLoftDistanceAtAngle(mid, holdTimeSec, ctx) >= targetDistanceNm) hi = mid;
    else lo = mid;
  }
  return {
    solvedLoftAngleDeg: (lo + hi) / 2,
    maxAchievableDistanceNm: maxVal,
    maxAchievableAngleDeg: maxValAngle,
  };
}

/**
 * Evaluate nominal (STABILIZED, climbHoldSec = 0) SEM-end target distance for a trial loft angle.
 */
function evaluateSemEndRangeAtAngle(angleDeg, ctx) {
  const pullUp = solveLoftPullUp({
    startAltitudeMslFt: ctx.pupAltitudeMslFt,
    startTasKt: ctx.pupTasKt,
    startFpaDeg: ctx.pupFpaDeg,
    targetLoftAngleDeg: angleDeg,
    pullUpG: ctx.input.loftPullUpG,
    gOnsetRateGSec: ctx.input.gOnsetRateGSec,
    speedModel: ctx.pullUpSpeedModel,
    abSpoolUpSec: ctx.input.abSpoolUpSec,
    releaseSpeedLocked: ctx.input.releaseSpeedLocked,
    targetReleaseSpeedKcas: ctx.input.releaseSpeedKcas,
    holdSpeedMode: ctx.input.initialSpeedMode,
    holdSpeedValue: ctx.input.initialSpeedValue,
    targetElevationMslFt: ctx.input.targetElevationMslFt,
    weapon: ctx.weapon,
    windDirectionDeg: ctx.input.windDirectionDeg,
    windSpeedKt: ctx.input.windSpeedKt,
    ballisticModelId: ctx.input.ballisticModelId,
    ballisticConfig: ctx.input.ballisticConfig,
    requestedPupRangeFt: null,
    collectDomain: false,
  });
  const bomb = calculateLoftBallistics({
    loftAngleDeg: pullUp.actualReleaseFpaDeg,
    releaseAltitudeMslFt: pullUp.release.altitudeMslFt,
    targetElevationMslFt: ctx.input.targetElevationMslFt,
    releaseTasKt: pullUp.release.tasKt,
    weapon: ctx.weapon,
    windDirectionDeg: ctx.input.windDirectionDeg,
    windSpeedKt: ctx.input.windSpeedKt,
    modelId: ctx.input.ballisticModelId,
    ballisticConfig: ctx.input.ballisticConfig,
    collectSamples: false,
  });
  const targetLevelOffAltitudeMslFt = ctx.input.deliveryMode === "DTOS"
    ? Math.min(ctx.input.initialAltitudeMslFt, ctx.pupAltitudeMslFt)
    : ctx.input.initialAltitudeMslFt;
  const egress = integrateLoftEgress({
    releaseAltitudeMslFt: pullUp.release.altitudeMslFt,
    releaseTasKt: pullUp.release.tasKt,
    releaseFpaDeg: pullUp.actualReleaseFpaDeg,
    targetElevationMslFt: ctx.input.targetElevationMslFt,
    bombRangeFt: bomb.bombRangeFt,
    bombTofSec: bomb.bombTofSec,
    fragmentTimeSec: 0,
    semEnd: ctx.input.semEnd,
    semTurnType: ctx.input.semTurnType,
    csemTargetFpaDeg: ctx.input.csemTargetFpaDeg,
    semDelaySec: ctx.input.semDelaySec,
    semTurnDirection: ctx.input.semTurnDirection,
    semTurnBankDeg: ctx.input.semTurnBankDeg,
    semTurnG: ctx.input.semTurnG,
    semTurnDeg: ctx.input.semTurnDeg,
    semMinAltitudeAglFt: ctx.input.semMinAltitudeAglFt,
    targetLevelOffAltitudeMslFt,
    rollInRollRateDegSec: ctx.input.rollInRollRateDegSec,
    rollOutRollRateDegSec: ctx.input.rollOutRollRateDegSec,
    gOnsetRateGSec: ctx.input.gOnsetRateGSec,
    windAlongFps: bomb.windAlongFps,
    windCrossFps: bomb.windCrossFps,
    carryPastTurnEnd: false,
  });
  return egress.semEndTargetRangeNm;
}

/**
 * Find the lowest-exposure (minimum pitch) loftAngleDeg in [minScan, 45°] whose nominal STABILIZED
 * delivery reaches semEndTargetRangeNm at SEM End.
 */
function solveOptimalLoftAngleForSemEndRange(targetRangeNm, ctx) {
  const minAngle = LOFT_DTOS_MODEL_V1_1B.minScanLoftAngleDeg;
  const maxAngle = LOFT_DTOS_MODEL_V1_1B.maxLoftAngleDeg;
  const grid = [];
  let maxVal = -Infinity;
  let maxValAngle = minAngle;

  for (let deg = minAngle; deg <= maxAngle; deg += 2) {
    const val = evaluateSemEndRangeAtAngle(deg, ctx);
    grid.push({ deg, val });
    if (val > maxVal) {
      maxVal = val;
      maxValAngle = deg;
    }
  }
  if (grid[grid.length - 1].deg !== maxAngle) {
    const val = evaluateSemEndRangeAtAngle(maxAngle, ctx);
    grid.push({ deg: maxAngle, val });
    if (val > maxVal) {
      maxVal = val;
      maxValAngle = maxAngle;
    }
  }

  if (targetRangeNm < grid[0].val - 1e-6) {
    throw new LoftDtosSolveError(
      "SEM_END_RANGE_BELOW_MIN_LOFT",
      `Requested SEM-end target range (${targetRangeNm.toFixed(2)} NM) is shorter than minimum loft (${minAngle}° gives ${grid[0].val.toFixed(2)} NM)`,
      { minAngleDeg: minAngle, minRangeNm: grid[0].val, maxRangeNm: maxVal, maxRangeAngleDeg: maxValAngle },
    );
  }

  let bracket = null;
  for (let i = 1; i < grid.length; i += 1) {
    if (grid[i].val >= targetRangeNm) {
      bracket = [grid[i - 1], grid[i]];
      break;
    }
  }
  if (!bracket) {
    throw new LoftDtosSolveError(
      "SEM_END_RANGE_UNREACHABLE",
      `Requested SEM-end target range (${targetRangeNm.toFixed(2)} NM) exceeds maximum achievable (${maxVal.toFixed(2)} NM at +${maxValAngle}° within 45° limit)`,
      { maxAchievableRangeNm: maxVal, atLoftAngleDeg: maxValAngle },
    );
  }

  let lo = bracket[0].deg;
  let hi = bracket[1].deg;
  for (let iter = 0; iter < 24 && hi - lo > 1e-4; iter += 1) {
    const mid = (lo + hi) / 2;
    if (evaluateSemEndRangeAtAngle(mid, ctx) >= targetRangeNm) hi = mid;
    else lo = mid;
  }
  return {
    solvedLoftAngleDeg: (lo + hi) / 2,
    maxAchievableRangeNm: maxVal,
    maxAchievableAngleDeg: maxValAngle,
  };
}

export function calculateLoftOrDtosDeliveryFull(rawInput) {
  const input = normalizeLoftDtosInput(rawInput);
  const weapon = getWeaponById(input.weaponId);
  const wind = windComponents(input.windDirectionDeg, input.windSpeedKt);

  let roll = null;
  let diveTrack = null;
  let trackPointAltitudeMslFt = null;
  let trackingDownRangeFt = 0;
  let pupAltitudeMslFt;
  let pupTasKt;
  let pupFpaDeg;
  const pullUpSpeedModel = input.pullUpSpeedModel;

  if (input.deliveryMode === "LOFT") {
    // Universal Angle-Off rule (owner 2026-12-29): default 0° is straight-in level (no Roll-in);
    // Angle-Off > 0° runs 0° level-turn Roll-in (integrateRollInV0_2) into Loft Point.
    if (input.angleOffDeg > 0) {
      roll = integrateRollInV0_2(
        {
          initialSpeedValue: input.initialSpeedValue,
          initialSpeedMode: input.initialSpeedMode,
          diveAngleDeg: 0,
          angleOffDeg: input.angleOffDeg,
          rollInG: input.rollInG,
          rollInRollRateDegSec: input.rollInRollRateDegSec,
          rollOutRollRateDegSec: input.rollOutRollRateDegSec,
          gOnsetRateGSec: input.gOnsetRateGSec,
          ...(input.rollInStartFpaDeg > 0 ? { startFpaDeg: input.rollInStartFpaDeg } : {}),
          ...(input.rollInSpeedModel !== "HOLD" ? { speedModel: input.rollInSpeedModel } : {}),
        },
        input.initialAltitudeMslFt,
      );
      pupAltitudeMslFt = input.initialAltitudeMslFt - roll.altitudeLossFt;
      if (!(pupAltitudeMslFt > input.targetElevationMslFt)) {
        throw new LoftDtosSolveError("LOFT_POINT_BELOW_TARGET", "Roll-in altitude loss places Loft Point at or below Target elevation");
      }
      pupTasKt = roll.finalTasKt;
    } else {
      pupAltitudeMslFt = input.initialAltitudeMslFt;
      pupTasKt = input.initialSpeedMode === "MACH"
        ? machToTas(input.initialSpeedValue, pupAltitudeMslFt)
        : casToTas(input.initialSpeedValue, pupAltitudeMslFt);
    }
    pupFpaDeg = 0;
  } else {
    // DTOS: Roll-in (default Angle-Off 90°, or straight-in if 0°) -> MIL Dive Tracking -> Toss Point -> Pull-up.
    let trackStartTasKt;
    if (input.angleOffDeg > 0) {
      roll = integrateRollInV0_2(
        {
          initialSpeedValue: input.initialSpeedValue,
          initialSpeedMode: input.initialSpeedMode,
          diveAngleDeg: input.diveAngleDeg,
          angleOffDeg: input.angleOffDeg,
          rollInG: input.rollInG,
          rollInRollRateDegSec: input.rollInRollRateDegSec,
          rollOutRollRateDegSec: input.rollOutRollRateDegSec,
          gOnsetRateGSec: input.gOnsetRateGSec,
          ...(input.rollInStartFpaDeg > 0 ? { startFpaDeg: input.rollInStartFpaDeg } : {}),
          ...(input.rollInSpeedModel !== "HOLD" ? { speedModel: input.rollInSpeedModel } : {}),
          ...(input.rollInSpeedModel === "MIL" && input.diveSpeedCapKcas !== null ? { speedCapKcas: input.diveSpeedCapKcas } : {}),
        },
        input.initialAltitudeMslFt,
      );
      trackPointAltitudeMslFt = input.initialAltitudeMslFt - roll.altitudeLossFt;
      trackStartTasKt = roll.finalTasKt;
    } else {
      trackPointAltitudeMslFt = input.initialAltitudeMslFt;
      trackStartTasKt = input.initialSpeedMode === "MACH"
        ? machToTas(input.initialSpeedValue, trackPointAltitudeMslFt)
        : casToTas(input.initialSpeedValue, trackPointAltitudeMslFt);
    }
    if (!(trackPointAltitudeMslFt > input.targetElevationMslFt)) {
      throw new LoftDtosSolveError("TRACK_POINT_BELOW_TARGET", "Roll-in altitude loss places Track Point at or below Target elevation");
    }
    diveTrack = flyDiveTrackMilForTime({
      startTasKt: trackStartTasKt,
      startAltitudeMslFt: trackPointAltitudeMslFt,
      timeSec: input.trackingTimeSec,
      diveAngleDeg: input.diveAngleDeg,
      windAlongKt: wind.along,
      windCrossKt: wind.cross,
      capKcas: input.diveSpeedCapKcas,
    });
    pupAltitudeMslFt = diveTrack.endAltitudeMslFt;
    if (!(pupAltitudeMslFt > input.targetElevationMslFt)) {
      throw new LoftDtosSolveError("PUP_BELOW_TARGET", "Dive Tracking ends at or below Target elevation");
    }
    pupTasKt = diveTrack.endTasKt;
    pupFpaDeg = -input.diveAngleDeg;
    trackingDownRangeFt = diveTrack.pathFt * Math.cos(input.diveAngleDeg * DEG);
  }

  const solveCtx = { input, weapon, pupAltitudeMslFt, pupTasKt, pupFpaDeg, pullUpSpeedModel };

  // Resolve 2-LOCK (Loft/Toss Angle LOCK & Hold Time LOCK) + Loft/Toss Distance coupling (owner 2026-12-29):
  // - Angle LOCK ON + Hold Time LOCK ON -> solves Loft/Toss Distance (pushes Loft Point / DTOS Track Point).
  // - Hold Time LOCK ON + Angle OFF + Distance given -> solves Loft/Toss Angle.
  // - Angle LOCK ON + Hold Time OFF + Distance/Offset given -> solves signed Hold Time (< 0 shown as -xx s).
  // - Distance omitted -> solves Loft/Toss Distance at entered Angle & Hold Time (default 0 s).
  let targetLoftAngleDeg = input.loftAngleDeg;
  let semRangeSolve = null;
  let distanceAngleSolve = null;
  let requestedPupRangeFt = null;
  let requestedClimbHoldSec = null;
  let solvedField = "loftDistanceNm";

  if (input.loftSolveDriver === "SEM_END_RANGE") {
    semRangeSolve = solveOptimalLoftAngleForSemEndRange(input.semEndTargetRangeNm, solveCtx);
    targetLoftAngleDeg = semRangeSolve.solvedLoftAngleDeg;
    solvedField = "loftAngleDeg";
    if (input.loftDistanceNm !== null) {
      requestedPupRangeFt = input.loftDistanceNm * FT_PER_NM;
    } else if (input.pupRangeOffsetNm !== null && Math.abs(input.pupRangeOffsetNm) > 1e-9) {
      const nominalProbe = solveLoftPullUp({
        startAltitudeMslFt: pupAltitudeMslFt,
        startTasKt: pupTasKt,
        startFpaDeg: pupFpaDeg,
        targetLoftAngleDeg,
        pullUpG: input.loftPullUpG,
        gOnsetRateGSec: input.gOnsetRateGSec,
        speedModel: pullUpSpeedModel,
        releaseSpeedLocked: input.releaseSpeedLocked,
        targetReleaseSpeedKcas: input.releaseSpeedKcas,
        holdSpeedMode: input.initialSpeedMode,
        holdSpeedValue: input.initialSpeedValue,
        targetElevationMslFt: input.targetElevationMslFt,
        weapon,
        windDirectionDeg: input.windDirectionDeg,
        windSpeedKt: input.windSpeedKt,
        ballisticModelId: input.ballisticModelId,
        ballisticConfig: input.ballisticConfig,
        requestedPupRangeFt: null,
        collectDomain: false,
      });
      requestedPupRangeFt = nominalProbe.nominalPupRangeFt + input.pupRangeOffsetNm * FT_PER_NM;
    }
  } else if (input.loftAngleLocked && input.loftHoldTimeLocked) {
    // Both locked -> adjust Loft/Toss Distance (DTOS shifts Track Point & OA1 rearward); never reduce speed.
    requestedPupRangeFt = null;
    requestedClimbHoldSec = input.loftHoldTimeSec;
    solvedField = "loftDistanceNm";
  } else if (!input.loftAngleLocked && input.loftHoldTimeLocked && input.loftDistanceNm !== null) {
    // Hold Time locked + Distance fixed -> solve Loft/Toss Angle
    distanceAngleSolve = solveLoftAngleForDistance(input.loftDistanceNm, input.loftHoldTimeSec, solveCtx);
    targetLoftAngleDeg = distanceAngleSolve.solvedLoftAngleDeg;
    requestedPupRangeFt = null;
    requestedClimbHoldSec = input.loftHoldTimeSec;
    solvedField = "loftAngleDeg";
  } else if (input.loftDistanceNm !== null) {
    // Angle locked (default) + Distance fixed -> solve signed Hold Time (-xx s if shorter than nominal)
    requestedPupRangeFt = input.loftDistanceNm * FT_PER_NM;
    requestedClimbHoldSec = null;
    solvedField = "loftHoldTimeSec";
  } else if (input.pupRangeOffsetNm !== null && Math.abs(input.pupRangeOffsetNm) > 1e-9) {
    const nominalProbe = solveLoftPullUp({
      startAltitudeMslFt: pupAltitudeMslFt,
      startTasKt: pupTasKt,
      startFpaDeg: pupFpaDeg,
      targetLoftAngleDeg,
      pullUpG: input.loftPullUpG,
      gOnsetRateGSec: input.gOnsetRateGSec,
      speedModel: pullUpSpeedModel,
      releaseSpeedLocked: input.releaseSpeedLocked,
      targetReleaseSpeedKcas: input.releaseSpeedKcas,
      holdSpeedMode: input.initialSpeedMode,
      holdSpeedValue: input.initialSpeedValue,
      targetElevationMslFt: input.targetElevationMslFt,
      weapon,
      windDirectionDeg: input.windDirectionDeg,
      windSpeedKt: input.windSpeedKt,
      ballisticModelId: input.ballisticModelId,
      ballisticConfig: input.ballisticConfig,
      requestedPupRangeFt: null,
      collectDomain: false,
    });
    requestedPupRangeFt = nominalProbe.nominalPupRangeFt + input.pupRangeOffsetNm * FT_PER_NM;
    solvedField = "loftHoldTimeSec";
  } else {
    // No Distance constraint given -> compute Loft/Toss Distance directly at entered Angle & Hold Time
    requestedPupRangeFt = null;
    requestedClimbHoldSec = input.loftHoldTimeSec;
    solvedField = "loftDistanceNm";
  }

  const pullUp = solveLoftPullUp({
    startAltitudeMslFt: pupAltitudeMslFt,
    startTasKt: pupTasKt,
    startFpaDeg: pupFpaDeg,
    targetLoftAngleDeg,
    pullUpG: input.loftPullUpG,
    gOnsetRateGSec: input.gOnsetRateGSec,
    speedModel: pullUpSpeedModel,
    abSpoolUpSec: input.abSpoolUpSec,
    releaseSpeedLocked: input.releaseSpeedLocked,
    targetReleaseSpeedKcas: input.releaseSpeedKcas,
    holdSpeedMode: input.initialSpeedMode,
    holdSpeedValue: input.initialSpeedValue,
    targetElevationMslFt: input.targetElevationMslFt,
    weapon,
    windDirectionDeg: input.windDirectionDeg,
    windSpeedKt: input.windSpeedKt,
    ballisticModelId: input.ballisticModelId,
    ballisticConfig: input.ballisticConfig,
    requestedPupRangeFt,
    requestedClimbHoldSec,
    collectDomain: true,
  });

  const bomb = calculateLoftBallistics({
    loftAngleDeg: pullUp.actualReleaseFpaDeg,
    releaseAltitudeMslFt: pullUp.release.altitudeMslFt,
    targetElevationMslFt: input.targetElevationMslFt,
    releaseTasKt: pullUp.release.tasKt,
    weapon,
    windDirectionDeg: input.windDirectionDeg,
    windSpeedKt: input.windSpeedKt,
    modelId: input.ballisticModelId,
    ballisticConfig: input.ballisticConfig,
    collectSamples: true,
  });

  const fragPreview = evaluateLoftDeconfliction({
    egress: {
      semDelaySec: input.semDelaySec,
      samples: [{ timeSec: 0, downRangeFt: 0, crossRangeFt: 0, altitudeMslFt: pullUp.release.altitudeMslFt, altitudeAglFt: pullUp.release.altitudeAglFt, headingChangeDeg: 0 }],
    },
    bomb,
    weapon,
    targetElevationMslFt: input.targetElevationMslFt,
    fragmentHeightMarginPercent: input.fragmentHeightMarginPercent,
  }).cylinder;

  const targetLevelOffAltitudeMslFt = input.deliveryMode === "DTOS"
    ? Math.min(input.initialAltitudeMslFt, pupAltitudeMslFt)
    : input.initialAltitudeMslFt;

  const egress = integrateLoftEgress({
    releaseAltitudeMslFt: pullUp.release.altitudeMslFt,
    releaseTasKt: pullUp.release.tasKt,
    releaseFpaDeg: pullUp.actualReleaseFpaDeg,
    targetElevationMslFt: input.targetElevationMslFt,
    bombRangeFt: bomb.bombRangeFt,
    bombTofSec: bomb.bombTofSec,
    fragmentTimeSec: fragPreview.timeSec,
    semEnd: input.semEnd,
    semTurnType: input.semTurnType,
    csemTargetFpaDeg: input.csemTargetFpaDeg,
    semDelaySec: input.semDelaySec,
    semTurnDirection: input.semTurnDirection,
    semTurnBankDeg: input.semTurnBankDeg,
    semTurnG: input.semTurnG,
    semTurnDeg: input.semTurnDeg,
    semMinAltitudeAglFt: input.semMinAltitudeAglFt,
    targetLevelOffAltitudeMslFt,
    rollInRollRateDegSec: input.rollInRollRateDegSec,
    rollOutRollRateDegSec: input.rollOutRollRateDegSec,
    gOnsetRateGSec: input.gOnsetRateGSec,
    windAlongFps: bomb.windAlongFps,
    windCrossFps: bomb.windCrossFps,
    carryPastTurnEnd: true,
  });

  const deconfliction = evaluateLoftDeconfliction({
    egress,
    bomb,
    weapon,
    targetElevationMslFt: input.targetElevationMslFt,
    fragmentHeightMarginPercent: input.fragmentHeightMarginPercent,
  });

  // Horizontal geometry closure (Loft Distance / Toss Distance = Loft/Toss Point -> Target horizontal)
  const pupRangeFt = pullUp.groundDistanceFt + bomb.bombRangeFt;
  const pupAglFt = pupAltitudeMslFt - input.targetElevationMslFt;
  const pupSlantRangeFt = Math.hypot(pupRangeFt, pupAglFt);
  const groundRangeFt = trackingDownRangeFt + pupRangeFt;

  // Global Min Target Range (S): shortest 3D slant distance across Pull-up + Release + SEM egress
  let minTargetRangeSlantFt = egress.minTargetRangeSlantFt;
  let minTargetRangeAtTimeSec = pullUp.pullUpTimeSec + egress.minTargetRangeAtTimeSec;
  let minTargetRangeAltitudeMslFt = egress.minTargetRangeAltitudeMslFt;
  for (const pt of pullUp.samples) {
    const horizFt = Math.abs(pupRangeFt - pt.groundFt);
    const slantFt = Math.hypot(horizFt, pt.altitudeAglFt);
    if (slantFt < minTargetRangeSlantFt) {
      minTargetRangeSlantFt = slantFt;
      minTargetRangeAtTimeSec = pt.timeSec;
      minTargetRangeAltitudeMslFt = pt.altitudeMslFt;
    }
  }

  let rollInGeometry = null;
  if (roll) {
    const headingRad = input.angleOffDeg * DEG;
    const targetForwardFt = roll.displacementForwardFt + groundRangeFt * Math.cos(headingRad);
    const targetTurnSideFt = roll.displacementTurnSideFt + groundRangeFt * Math.sin(headingRad);
    const targetBearingDeg = Math.atan2(targetTurnSideFt, targetForwardFt) / DEG;
    const rollInRangeFt = Math.hypot(targetForwardFt, targetTurnSideFt);
    const baseDistanceFt = Math.abs(targetTurnSideFt);
    const initialAglFt = input.initialAltitudeMslFt - input.targetElevationMslFt;
    rollInGeometry = {
      rollInRangeNm: rollInRangeFt / FT_PER_NM,
      baseDistanceNm: baseDistanceFt / FT_PER_NM,
      baseDistanceSlantNm: Math.hypot(initialAglFt, baseDistanceFt) / FT_PER_NM,
      leadAngleDeg: input.angleOffDeg - targetBearingDeg,
      rollInAngleOffDeg: Math.abs(targetBearingDeg),
      rollInBankAngleDeg: roll.rollInBankAngleDeg,
      rollInTimeSec: roll.rollInTimeSec,
      rollInAltitudeLossFt: roll.altitudeLossFt,
      rollInDisplacement: {
        forwardNm: roll.displacementForwardFt / FT_PER_NM,
        turnSideNm: roll.displacementTurnSideFt / FT_PER_NM,
      },
      targetForwardNm: targetForwardFt / FT_PER_NM,
      targetTurnSideNm: targetTurnSideFt / FT_PER_NM,
    };
  }

  const warnings = [...pullUp.warnings, ...egress.warnings];
  const resolvedInitialSpeedKcas = input.initialSpeedMode === "CAS"
    ? input.initialSpeedValue
    : tasToCas(
      roll ? roll.initialTasKt : (input.deliveryMode === "LOFT" ? pupTasKt : machToTas(input.initialSpeedValue, input.initialAltitudeMslFt)),
      input.initialAltitudeMslFt,
    );

  const loftDistanceNm = pupRangeFt / FT_PER_NM;
  const isDtoss = input.deliveryMode === "DTOS";

  return {
    model: { ...LOFT_DTOS_MODEL_V1_1B },
    deliveryMode: input.deliveryMode,
    deliveryModeLabel: LOFT_DTOS_MODEL_V1_1B.deliveryModeLabels[input.deliveryMode],
    weapon,
    canonicalInputs: { ...input, targetLoftAngleDeg, loftDistanceNm },
    public: {
      deliveryMode: input.deliveryMode,
      deliveryModeLabel: LOFT_DTOS_MODEL_V1_1B.deliveryModeLabels[input.deliveryMode],
      loftSolveDriver: input.loftSolveDriver,
      loftAngleLocked: input.loftAngleLocked,
      loftHoldTimeLocked: input.loftHoldTimeLocked,
      solvedField,
      releaseRegime: pullUp.releaseRegime,
      diveAngleDeg: input.diveAngleDeg,
      angleOffDeg: input.angleOffDeg,
      targetLoftAngleDeg,
      actualReleaseLoftAngleDeg: pullUp.actualReleaseFpaDeg,
      releaseFpaDeg: pullUp.actualReleaseFpaDeg,
      loftG: input.loftPullUpG,
      tossG: isDtoss ? input.loftPullUpG : null,
      resolvedInitialAltitudeMslFt: input.initialAltitudeMslFt,
      resolvedInitialSpeedKcas,
      trackPointAltitudeMslFt,
      trackingTimeSec: input.trackingTimeSec,
      trackingDownRangeNm: isDtoss ? trackingDownRangeFt / FT_PER_NM : null,
      pupAltitudeMslFt,
      pupAltitudeAglFt: pupAglFt,
      pupSpeedKcas: tasToCas(pupTasKt, pupAltitudeMslFt),
      pupTasKt,
      loftDistanceNm,
      tossDistanceNm: isDtoss ? loftDistanceNm : null,
      pupRangeNm: loftDistanceNm,
      pupSlantRangeNm: pupSlantRangeFt / FT_PER_NM,
      nominalPupRangeNm: pullUp.nominalPupRangeNm,
      pullUpGroundNm: pullUp.groundDistanceNm,
      pullUpTimeSec: pullUp.pullUpTimeSec,
      climbHoldSec: pullUp.climbHoldSec,
      loftHoldTimeSec: pullUp.loftHoldTimeSec,
      tossHoldTimeSec: isDtoss ? pullUp.loftHoldTimeSec : null,
      pullUpBottomAltitudeMslFt: pullUp.pullUpBottom ? pullUp.pullUpBottom.altitudeMslFt : null,
      pullUpBottomAltitudeAglFt: pullUp.pullUpBottom ? pullUp.pullUpBottom.altitudeAglFt : null,
      effectiveReleaseAltitudeMslFt: pullUp.release.altitudeMslFt,
      releaseAltitudeAglFt: pullUp.release.altitudeAglFt,
      releaseSpeedKcas: pullUp.release.casKt,
      releaseTasKt: pullUp.release.tasKt,
      releaseSpeedLocked: pullUp.releaseSpeedLocked,
      requestedReleaseSpeedKcas: pullUp.requestedReleaseSpeedKcas,
      milReleaseSpeedKcas: pullUp.milReleaseSpeedKcas,
      maxAbReleaseSpeedKcas: pullUp.maxAbReleaseSpeedKcas,
      powerRegime: pullUp.powerRegime,
      requiredThrottleNorm: pullUp.requiredThrottleNorm,
      requiredAbFraction: pullUp.requiredAbFraction,
      bombRangeNm: bomb.bombRangeNm,
      bombRangeFt: bomb.bombRangeFt,
      bombTofSec: bomb.bombTofSec,
      bombApexAltitudeMslFt: bomb.apex.altitudeMslFt,
      bombApexAltitudeAglFt: bomb.apex.altitudeAglFt,
      bombApexTimeSec: bomb.apex.timeSec,
      bombApexDownRangeNm: bomb.apex.downRangeNm,
      impactAngleDeg: bomb.impact.impactAngleDeg,
      impactSpeedKt: bomb.impact.impactSpeedKt,
      windDriftFt: bomb.windDriftFt,
      groundRangeNm: groundRangeFt / FT_PER_NM,
      rollInRangeNm: rollInGeometry ? rollInGeometry.rollInRangeNm : null,
      baseDistanceNm: rollInGeometry ? rollInGeometry.baseDistanceNm : null,
      baseDistanceSlantNm: rollInGeometry ? rollInGeometry.baseDistanceSlantNm : null,
      leadAngleDeg: rollInGeometry ? rollInGeometry.leadAngleDeg : null,
      rollInAngleOffDeg: rollInGeometry ? rollInGeometry.rollInAngleOffDeg : null,
      rollInBankAngleDeg: rollInGeometry ? rollInGeometry.rollInBankAngleDeg : null,
      rollInTimeSec: rollInGeometry ? rollInGeometry.rollInTimeSec : null,
      rollInAltitudeLossFt: rollInGeometry ? rollInGeometry.rollInAltitudeLossFt : null,
      minAltMslFt: input.targetElevationMslFt + deconfliction.cylinder.heightAglFt,
      nltReleaseMslFt: null,
      semEndMode: egress.semEndMode,
      semTurnType: egress.semTurnType,
      semSliceBankDeg: egress.bankDeg,
      semSliceBankMode: egress.sliceBankMode,
      semLevelOffAltitudeMslFt: egress.semEnd.altitudeMslFt,
      csemTargetFpaDeg: egress.csemTargetFpaDeg,
      conceptSemEndTimeSec: egress.conceptSemEndTimeSec,
      semEndTargetRangeNm: egress.semEndTargetRangeNm,
      closestApproachToTargetNm: egress.closestApproachToTargetNm,
      minTargetRangeSlantNm: minTargetRangeSlantFt / FT_PER_NM,
      minTargetRangeAtTimeSec,
      minTargetRangeAltitudeMslFt,
      aircraftApexAltitudeMslFt: egress.aircraftApex.altitudeMslFt,
      loftApexAltitudeMslFt: !isDtoss ? egress.aircraftApex.altitudeMslFt : null,
      tossApexAltitudeMslFt: isDtoss ? egress.aircraftApex.altitudeMslFt : null,
      semMinimumAltitudeMslFt: egress.minAltitudeMslFt,
      minAircraftBombSeparationFt: deconfliction.aircraftBombSeparation.minSeparationFt,
      fragment: deconfliction.cylinder,
      fragmentCheck: { applicable: true, ...deconfliction.fragmentCheck },
      warnings,
    },
    local: {
      aimOffPointRangeNm: null,
      aimOffAngleDeg: null,
      aimOffDistanceNm: null,
      aimOffDistanceFt: null,
    },
    rollIn: roll,
    diveTrack,
    pullUp,
    bomb,
    sem: egress,
    deconfliction,
    visualization: {
      rollInTrajectorySamples: roll
        ? roll.samples.map((s) => ({
            forwardNm: s.forwardFt / FT_PER_NM,
            turnSideNm: s.turnSideFt / FT_PER_NM,
            altitudeLossFt: s.altitudeLossFt,
            headingChangeDeg: (s.headingChangeRad * 180) / Math.PI,
            timeSec: s.t,
            bankDeg: s.bankDeg,
            fpaDeg: s.fpaDeg,
            loadFactor: s.loadFactor,
            tasKt: s.tasKt,
            phase: s.phase,
          }))
        : [],
      pullUpTrajectorySamples: pullUp.samples,
      bombTrajectorySamples: bomb.samples,
      semPathSamples: egress.samples,
    },
    diagnostics: {
      ballisticModelId: bomb.modelId,
      ballisticDragLaw: bomb.dragLaw,
      ballisticConfig: bomb.config,
      pullUpSpeedModel,
      semRangeSolve,
      distanceAngleSolve,
      ...(rollInGeometry ? { targetForwardNm: rollInGeometry.targetForwardNm, targetTurnSideNm: rollInGeometry.targetTurnSideNm } : {}),
    },
  };
}

/**
 * Designer tab tactical solver (owner 2026-12-29):
 * Given altitude/speed/weapon/wind/thrust/G conditions and priority ("MAX_RANGE" | "MIN_EXPOSURE"),
 * scans Loft/Toss Angle in [2°, 45°] at Hold Time = 0 s and recommends the optimal angle + full profile.
 *
 * - MAX_RANGE: maximizes Min Target Range (S) (3D slant stand-off including SEM).
 * - MIN_EXPOSURE:
 *   - with targetMinRangeSlantNm: finds lowest Loft/Toss Angle meeting Min Target Range (S) >= target.
 *   - without targetMinRangeSlantNm: selects the Pareto knee (lowest angle retaining >= 95% of max Min Target Range (S)).
 */
export function designLoftOrDtosProfile(rawInput = {}) {
  const priority = choice("priority", rawInput.priority, LOFT_DTOS_MODEL_V1_1B.designerPriorities, "MAX_RANGE");
  const targetMinRangeSlantNm = optionalFinite("targetMinRangeSlantNm", rawInput.targetMinRangeSlantNm);
  if (targetMinRangeSlantNm !== null && !(targetMinRangeSlantNm > 0)) {
    throw new RangeError("targetMinRangeSlantNm must be > 0");
  }
  const kneeFraction = finite("kneeFraction", rawInput.kneeFraction ?? 0.95);
  if (!(kneeFraction > 0.5 && kneeFraction <= 1.0)) {
    throw new RangeError("kneeFraction must be in (0.5, 1.0]");
  }

  const baseInput = {
    ...rawInput,
    loftSolveDriver: "ANGLE",
    loftAngleLocked: true,
    loftHoldTimeLocked: true,
    loftHoldTimeSec: 0,
    loftDistanceNm: null,
    tossDistanceNm: null,
    pupRangeNm: null,
    pupRangeOffsetNm: null,
  };
  delete baseInput.priority;
  delete baseInput.targetMinRangeSlantNm;
  delete baseInput.kneeFraction;

  const sweep = [];
  for (let deg = 2; deg <= LOFT_DTOS_MODEL_V1_1B.maxLoftAngleDeg; deg += 1) {
    try {
      const r = calculateLoftOrDtosDeliveryFull({ ...baseInput, loftAngleDeg: deg });
      sweep.push({
        angleDeg: deg,
        minTargetRangeSlantNm: r.public.minTargetRangeSlantNm,
        bombRangeNm: r.public.bombRangeNm,
        loftDistanceNm: r.public.loftDistanceNm,
        semEndTargetRangeNm: r.public.semEndTargetRangeNm,
        apexAltitudeMslFt: r.public.aircraftApexAltitudeMslFt,
        exposureTimeSec: r.public.pullUpTimeSec + r.sem.aircraftApex.timeSec,
        pullUpTimeSec: r.public.pullUpTimeSec,
        releaseSpeedKcas: r.public.releaseSpeedKcas,
      });
    } catch {
      // Skip invalid edge angles
    }
  }

  if (sweep.length === 0) {
    throw new LoftDtosSolveError("DESIGN_NO_SOLUTION", "No valid Loft/Toss angle found in [2°, 45°] for the given conditions");
  }

  let maxRangePoint = sweep[0];
  for (const pt of sweep) {
    if (pt.minTargetRangeSlantNm > maxRangePoint.minTargetRangeSlantNm) {
      maxRangePoint = pt;
    }
  }

  const kneeFloor = maxRangePoint.minTargetRangeSlantNm * kneeFraction;
  const kneePoint = sweep.find((pt) => pt.minTargetRangeSlantNm >= kneeFloor) ?? maxRangePoint;

  let recommendedAngleDeg;
  if (priority === "MAX_RANGE") {
    recommendedAngleDeg = maxRangePoint.angleDeg;
  } else if (targetMinRangeSlantNm !== null) {
    if (targetMinRangeSlantNm > maxRangePoint.minTargetRangeSlantNm + 1e-6) {
      throw new LoftDtosSolveError(
        "DESIGN_RANGE_UNREACHABLE",
        `Target Min Target Range (S) (${targetMinRangeSlantNm.toFixed(2)} NM) exceeds maximum achievable (${maxRangePoint.minTargetRangeSlantNm.toFixed(2)} NM at +${maxRangePoint.angleDeg}°)`,
        { maxAchievableMinRangeSlantNm: maxRangePoint.minTargetRangeSlantNm, atAngleDeg: maxRangePoint.angleDeg },
      );
    }
    const firstHit = sweep.find((pt) => pt.minTargetRangeSlantNm >= targetMinRangeSlantNm);
    recommendedAngleDeg = firstHit ? firstHit.angleDeg : maxRangePoint.angleDeg;
  } else {
    recommendedAngleDeg = kneePoint.angleDeg;
  }

  const result = calculateLoftOrDtosDeliveryFull({ ...baseInput, loftAngleDeg: recommendedAngleDeg });

  return {
    priority,
    targetMinRangeSlantNm,
    kneeFraction,
    recommendedAngleDeg,
    recommendedLoftG: result.public.loftG,
    maxRangePoint,
    kneePoint,
    sweep,
    result,
  };
}

export { LoftPullUpError };
