import {
  ACTIVE_BALLISTIC_MODEL_ID,
  BMS_438_ACMI_V1_CONFIG,
  FREEFALCON_LEGACY_V1_CONFIG,
  calculateBombTrajectory,
} from "./ballistics-v1.1.mjs";
import { groundSpeedAlongPath } from "./flight-path-wind-v1.1.mjs";
import { standardAtmosphere } from "../../../common/atmosphere/standard-atmosphere-v1.1.mjs";

const G_FTPS2 = 32.174;
const KT_TO_FPS = 1.687809857;
const MPS_TO_FPS = 3.280839895;
const FT_PER_NM = 6076.11549;
const DEG = Math.PI / 180;
const SEA_LEVEL_PRESSURE_PA = 101325;
const SEA_LEVEL_TEMP_K = 288.15;

export const ACTIVE_LOFT_BALLISTIC_MODEL_ID = "bms-4.38-loft-acmi-v1";

export const BMS_438_LOFT_ACMI_V1_CONFIG = Object.freeze({
  modelId: "bms-4.38-loft-acmi-v1",
  modelVersion: "1.0.0",
  dragLaw: "fixed-horizontal",
  timeStep: 0.01,
  maxSteps: 24002,
  sampleInterval: 0.1,
  dragConstantFps2: 143,
  lowDragScale: 0.2,
  highDragEffective: 0.88,
  highDragGravityFactor: 0.65,
  separationTwoGSeconds: 0,
  dragDelaySeconds: 1.7,
  verticalDragScale: 0,
  densityExponent: 0,
  highDragAppliesInClimb: true,
});

export const BMS_438_LOFT_ACMI_V1_VALIDATION = Object.freeze({
  provenance: "BMS TACVIEW CALIBRATION",
  recorder: "Falcon BMS 4.38.2 / Tacview ACMI 2.1",
  sourceFile: "2026-12-30_16-10-08.zip.acmi",
  zipSha256: "e162cca64e3af265e226d264d426ea97a50bed1f44cf60f279a1c52e248c67f7",
  textSha256: "9631121d76896393c9dbeb6987db21d4080491bf9bccf6021c62c0e56a0fbc60",
  releaseCount: 3,
  excludedPasses: "Pass #4 (cf36, recording ended mid-flight / pilot-confirmed mistake)",
  weapons: "Mk-82 ×3 (+15.2° to +25.6° FPA, 406–486 KCAS, 13.4 kt tailwind FROM 001°)",
  meanAbsRangeErrorFt: 18.4,
  mean2dRmseFt: 11.6,
  maxAbsTofErrorSec: 0.005,
  maxAbsApexErrorFt: 1.6,
  baselineMeanAbsRangeErrorFt: 172.7,
  baselineMean2dRmseFt: 86.6,
});

export const LOFT_BALLISTICS_MODEL_V1_1B = Object.freeze({
  id: "bdp-loft-ballistics-v1.1b",
  version: "1.1b",
  status: "BMS TACVIEW CALIBRATED (LD Mk-82 LOFT, Falcon BMS 4.38.2; HD LOFT provisional)",
  activeModelId: ACTIVE_LOFT_BALLISTIC_MODEL_ID,
  supportedModelIds: Object.freeze([
    "bms-4.38-loft-acmi-v1",
    "bms-4.38-acmi-v1",
    "freefalcon-legacy-v1",
    "loft-tunable-v0.1",
  ]),
  supportedDragLaws: Object.freeze([
    "fixed-horizontal",
    "vector-linear",
    "vector-quadratic",
  ]),
});

// Default tunable config starts numerically identical to BDP bms-4.38-acmi-v1 (for LD bombs) so
// Tacview fitting compares candidate laws from the exact Official v1.1 baseline.
export const LOFT_TUNABLE_DEFAULT_CONFIG = Object.freeze({
  modelId: "loft-tunable-v0.1",
  modelVersion: "0.1.0",
  dragLaw: "fixed-horizontal",
  timeStep: 0.01,
  maxSteps: 24002,
  sampleInterval: 0.1,
  dragConstantFps2: BMS_438_ACMI_V1_CONFIG.dragConstantFps2,
  lowDragScale: BMS_438_ACMI_V1_CONFIG.lowDragScale,
  highDragEffective: BMS_438_ACMI_V1_CONFIG.highDragEffective,
  highDragGravityFactor: BMS_438_ACMI_V1_CONFIG.highDragGravityFactor,
  separationTwoGSeconds: BMS_438_ACMI_V1_CONFIG.separationTwoGSeconds,
  dragDelaySeconds: BMS_438_ACMI_V1_CONFIG.dragDelaySeconds,
  verticalDragScale: 0,
  vectorDragFps2: 160,
  quadraticDragCoeff: 0.00018,
  densityExponent: 0,
  highDragAppliesInClimb: false,
});

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function finite(name, value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be finite`);
  }
  return value;
}

function densityRatio(altitudeMslFt) {
  const atm = standardAtmosphere(altitudeMslFt);
  return (atm.pressurePa / SEA_LEVEL_PRESSURE_PA) * (SEA_LEVEL_TEMP_K / atm.temperatureK);
}

function effectiveDrag(raw, config) {
  return raw < 1 ? raw * config.lowDragScale : config.highDragEffective;
}

function resolveConfig(modelId, customConfig = null) {
  if (modelId === "bms-4.38-loft-acmi-v1") {
    return {
      ...LOFT_TUNABLE_DEFAULT_CONFIG,
      ...BMS_438_LOFT_ACMI_V1_CONFIG,
    };
  }
  if (modelId === "bms-4.38-acmi-v1") {
    return {
      ...LOFT_TUNABLE_DEFAULT_CONFIG,
      ...BMS_438_ACMI_V1_CONFIG,
      dragLaw: "fixed-horizontal",
      verticalDragScale: 0,
      densityExponent: 0,
      highDragAppliesInClimb: false,
    };
  }
  if (modelId === "freefalcon-legacy-v1") {
    return {
      ...LOFT_TUNABLE_DEFAULT_CONFIG,
      ...FREEFALCON_LEGACY_V1_CONFIG,
      dragLaw: "fixed-horizontal",
      verticalDragScale: 0,
      densityExponent: 0,
      highDragAppliesInClimb: false,
    };
  }
  if (modelId === "loft-tunable-v0.1") {
    const merged = { ...LOFT_TUNABLE_DEFAULT_CONFIG, ...(customConfig ?? {}), modelId: "loft-tunable-v0.1" };
    if (!LOFT_BALLISTICS_MODEL_V1_1B.supportedDragLaws.includes(merged.dragLaw)) {
      throw new RangeError(`Unsupported dragLaw: ${merged.dragLaw}`);
    }
    return merged;
  }
  throw new RangeError(`Unsupported loft ballistic model: ${modelId}`);
}

/**
 * Simulate a lofted, level, or shallow-dive bomb trajectory for LOFT / DTOS delivery.
 *
 * Sign convention:
 * - loftAngleDeg > 0 is UPWARD (+FPA). Internally diveAngleDeg = -loftAngleDeg.
 * - vzFps > 0 is UPWARD.
 * - xFt > 0 is downrange along Attack Heading.
 */
export function calculateLoftBallistics({
  loftAngleDeg,
  releaseAltitudeMslFt,
  targetElevationMslFt = 0,
  releaseTasKt,
  weapon,
  windDirectionDeg = 0,
  windSpeedKt = 0,
  flightPathReference = "GROUND",
  modelId = ACTIVE_LOFT_BALLISTIC_MODEL_ID,
  ballisticConfig = null,
  collectSamples = true,
}) {
  finite("loftAngleDeg", loftAngleDeg);
  finite("releaseAltitudeMslFt", releaseAltitudeMslFt);
  finite("targetElevationMslFt", targetElevationMslFt);
  finite("releaseTasKt", releaseTasKt);
  finite("windDirectionDeg", windDirectionDeg);
  finite("windSpeedKt", windSpeedKt);
  if (!(releaseTasKt > 0)) throw new RangeError("releaseTasKt must be > 0");
  if (!(windSpeedKt >= 0)) throw new RangeError("windSpeedKt must be >= 0");
  const releaseAglFt = releaseAltitudeMslFt - targetElevationMslFt;
  if (!(releaseAglFt > 0)) throw new RangeError("releaseAltitudeMslFt must be above targetElevationMslFt");
  if (!(loftAngleDeg > -90 && loftAngleDeg < 90)) throw new RangeError("loftAngleDeg must be in (-90, 90)");

  const config = resolveConfig(modelId, ballisticConfig);
  const diveAngleDeg = -loftAngleDeg;
  const angleRad = diveAngleDeg * DEG;
  const speedFps = releaseTasKt * KT_TO_FPS;
  const drag = effectiveDrag(weapon.drag, config);
  const highDrag = weapon.drag >= 1;

  const windAngleRad = windDirectionDeg * DEG;
  const windFps = windSpeedKt * KT_TO_FPS;
  const windAlong = -windFps * Math.cos(windAngleRad);
  const windCross = -windFps * Math.sin(windAngleRad);

  const groundReferenced = flightPathReference === "GROUND";
  const releaseGroundSpeed = groundReferenced
    ? groundSpeedAlongPath({ airspeed: speedFps, pathAngleDeg: diveAngleDeg, windAlong, windCross })
    : null;

  let t = 0;
  let x = 0;
  let down = 0;
  let vx = groundReferenced ? releaseGroundSpeed * Math.cos(angleRad) - windAlong : speedFps * Math.cos(angleRad);
  let vd = groundReferenced ? releaseGroundSpeed * Math.sin(angleRad) : speedFps * Math.sin(angleRad);

  const makeSample = (tt, xx, dd, vxx, vdd) => {
    const aglFt = Math.max(0, releaseAglFt - dd);
    const mslFt = targetElevationMslFt + aglFt;
    const vgX = vxx + windAlong;
    const vz = -vdd;
    return {
      t: tt,
      xFt: xx,
      downRangeNm: xx / FT_PER_NM,
      crossRangeFt: windCross * tt,
      altitudeMslFt: mslFt,
      altitudeAglFt: aglFt,
      vxFps: vgX,
      vzFps: vz,
      airVxFps: vxx,
      speedKt: Math.hypot(vgX, vz) / KT_TO_FPS,
      fpaDeg: Math.atan2(vz, vgX) / DEG,
    };
  };

  const samples = collectSamples ? [makeSample(0, 0, 0, vx, vd)] : null;
  let nextSample = config.sampleInterval;
  let apex = {
    timeSec: 0,
    xFt: 0,
    downRangeNm: 0,
    altitudeMslFt: releaseAltitudeMslFt,
    altitudeAglFt: releaseAglFt,
    speedKt: Math.hypot(vx + windAlong, -vd) / KT_TO_FPS,
  };
  let apexFound = vd >= 0;

  const dt = config.timeStep;
  const useDensity = config.densityExponent !== 0;

  for (let i = 0; i < config.maxSteps; i += 1) {
    const oldT = t;
    const oldX = x;
    const oldDown = down;
    const oldVx = vx;
    const oldVd = vd;

    const nextTime = t + dt;
    let newVx = vx;
    let newVd = vd;

    const sigmaFactor = useDensity
      ? Math.pow(Math.max(0.01, densityRatio(targetElevationMslFt + (releaseAglFt - down))), config.densityExponent)
      : 1;

    if (config.separationTwoGSeconds > 0 && nextTime <= config.separationTwoGSeconds + 1e-12) {
      newVd += 2 * G_FTPS2 * dt;
    } else if (nextTime <= config.dragDelaySeconds + 1e-12) {
      newVd += G_FTPS2 * dt;
    } else if (config.dragLaw === "fixed-horizontal") {
      newVx = Math.max(0, vx - drag * config.dragConstantFps2 * sigmaFactor * dt);
      if (highDrag && config.highDragAppliesInClimb && vd < 0) {
        const extraDownward = G_FTPS2 * (1 - config.highDragGravityFactor);
        newVd += (G_FTPS2 + extraDownward) * dt;
      } else {
        let gEff = G_FTPS2 * (highDrag ? config.highDragGravityFactor : 1);
        if (config.verticalDragScale !== 0) {
          const signVd = vd > 0 ? 1 : vd < 0 ? -1 : 0;
          gEff -= signVd * drag * config.dragConstantFps2 * config.verticalDragScale * sigmaFactor;
        }
        newVd += gEff * dt;
      }
    } else if (config.dragLaw === "vector-linear") {
      const vAir = Math.hypot(vx, vd);
      const aDrag = drag * config.vectorDragFps2 * sigmaFactor;
      if (vAir > 1e-6) {
        newVx = Math.max(0, vx - (aDrag * (vx / vAir)) * dt);
        newVd = vd - (aDrag * (vd / vAir)) * dt + G_FTPS2 * dt;
      } else {
        newVd = vd + G_FTPS2 * dt;
      }
    } else if (config.dragLaw === "vector-quadratic") {
      const vAir = Math.hypot(vx, vd);
      const aDrag = drag * config.quadraticDragCoeff * sigmaFactor * vAir * vAir;
      if (vAir > 1e-6) {
        newVx = Math.max(0, vx - (aDrag * (vx / vAir)) * dt);
        newVd = vd - (aDrag * (vd / vAir)) * dt + G_FTPS2 * dt;
      } else {
        newVd = vd + G_FTPS2 * dt;
      }
    }

    t = nextTime;
    x = oldX + (oldVx + windAlong) * dt;
    down = oldDown + oldVd * dt;
    vx = newVx;
    vd = newVd;

    if (!apexFound && oldVd < 0 && vd >= 0) {
      const frac = vd === oldVd ? 1 : clamp(-oldVd / (vd - oldVd), 0, 1);
      const tApex = oldT + (t - oldT) * frac;
      const xApex = oldX + (x - oldX) * frac;
      const downApex = oldDown + (down - oldDown) * frac;
      const vxApex = oldVx + (vx - oldVx) * frac;
      const aglApex = releaseAglFt - downApex;
      apex = {
        timeSec: tApex,
        xFt: xApex,
        downRangeNm: xApex / FT_PER_NM,
        altitudeMslFt: targetElevationMslFt + aglApex,
        altitudeAglFt: aglApex,
        speedKt: Math.abs(vxApex + windAlong) / KT_TO_FPS,
      };
      apexFound = true;
    }

    if (down >= releaseAglFt) {
      const delta = down - oldDown;
      const fraction = delta === 0 ? 1 : clamp((releaseAglFt - oldDown) / delta, 0, 1);
      const impactX = oldX + (x - oldX) * fraction;
      const impactT = oldT + (t - oldT) * fraction;
      const impactVx = oldVx + (vx - oldVx) * fraction;
      const impactVd = oldVd + (vd - oldVd) * fraction;
      const impactGroundVx = impactVx + windAlong;
      const impactSpeedKt = Math.hypot(impactGroundVx, impactVd) / KT_TO_FPS;
      const impactAngleDeg = Math.atan2(impactVd, impactGroundVx) / DEG;

      if (collectSamples) samples.push(makeSample(impactT, impactX, releaseAglFt, impactVx, impactVd));
      return {
        modelId: config.modelId,
        modelVersion: config.modelVersion,
        dragLaw: config.dragLaw,
        config,
        loftAngleDeg,
        diveAngleDeg,
        bombRangeFt: impactX,
        bombRangeNm: impactX / FT_PER_NM,
        bombTofSec: impactT,
        apex,
        impact: {
          timeSec: impactT,
          xFt: impactX,
          downRangeNm: impactX / FT_PER_NM,
          crossDriftFt: windCross * impactT,
          impactAngleDeg,
          impactSpeedKt,
        },
        losRangeFt: null,
        aimOffDistanceFt: null,
        flightPathReference: groundReferenced ? "GROUND" : "AIR_MASS",
        windAlongFps: windAlong,
        windCrossFps: windCross,
        windDriftFt: windCross * impactT,
        samples: samples ?? [],
      };
    }

    if (collectSamples && t >= nextSample - 1e-12) {
      samples.push(makeSample(t, x, down, vx, vd));
      nextSample += config.sampleInterval;
    }
  }

  throw new Error("Loft bomb impact was not reached within the configured integration limit");
}

export function calculateBdpBaselineTrajectory({
  loftAngleDeg,
  releaseAltitudeMslFt,
  targetElevationMslFt = 0,
  releaseTasKt,
  weapon,
  windDirectionDeg = 0,
  windSpeedKt = 0,
  modelId = ACTIVE_BALLISTIC_MODEL_ID,
}) {
  return calculateBombTrajectory({
    params: {
      diveAngleDeg: -loftAngleDeg,
      releaseAglFt: releaseAltitudeMslFt - targetElevationMslFt,
      windDirectionDeg,
      windSpeedMps: (windSpeedKt * KT_TO_FPS) / MPS_TO_FPS,
      flightPathReference: "GROUND",
    },
    weapon,
    releaseTasKt,
    modelId,
  });
}
