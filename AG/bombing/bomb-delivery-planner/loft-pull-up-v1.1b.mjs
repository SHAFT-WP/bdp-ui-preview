import { casToTas, machToTas, tasToCas } from "../../../common/airspeed/airspeed-v1.1.mjs";
import { standardAtmosphere } from "../../../common/atmosphere/standard-atmosphere-v1.1.mjs";
import { ADOPTED_PERFORMANCE_MODEL, evaluateAdoptedPerformance } from "../../../flight/aircraft-performance/adopted-performance-model-v1.1.mjs";
import { calculateHffmThrust } from "../../../flight/aircraft-performance/work/hffm-thrust-v1.1.mjs";
import { altitudeAreaWeights, pw229Reference } from "../../../flight/aircraft-performance/work/pw229-performance-v1.1.mjs";
import { ROLL_IN_MIL_PREMISES } from "./roll-in-v1.1.mjs";
import { calculateLoftBallistics } from "./loft-ballistics-v1.1b.mjs";

const G = 32.174;
const KT_TO_FPS = 1.687809857;
const MPS_TO_FPS = 1 / 0.3048;
const FT_PER_NM = 6076.11549;
const DEG = Math.PI / 180;

export const LOFT_PULL_UP_MODEL_V1_1B = Object.freeze({
  id: "bdp-loft-pull-up-v1.1b",
  version: "1.1b",
  speedModels: Object.freeze(["MIL", "MAX_AB", "HOLD"]),
  powerRegimes: Object.freeze(["MIL", "MAX_AB", "AB", "MAX_AB_CLAMPED", "PARTIAL_MIL", "IDLE_CLAMPED", "HOLD"]),
  throttleLaw: "JSBSim FGTurbine continuous law on HFFM F100-PW-229 MIL/MAX_AB tables with BMS 4.38.2 1.5 s AB light-up ramp",
  abSpoolUpSec: 1.5,
  releaseRegimes: Object.freeze(["STABILIZED_HOLD", "STABILIZED", "ON_PULL_RELEASE", "ON_PULL"]),
  stepSec: 0.05,
  maxClimbHoldSec: 45,
  minSafeSpeedKcas: 220,
});

export class LoftPullUpError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "LoftPullUpError";
    this.code = code;
    this.details = details;
    this.cacheable = true;
  }
}

function illinois(f, a, b, fa, fb, tol = 1e-10) {
  if (Math.abs(fa) <= tol) return a;
  if (Math.abs(fb) <= tol) return b;
  let side = 0;
  for (let i = 0; i < 80; i += 1) {
    const denom = fb - fa;
    if (Math.abs(denom) < 1e-15) return (a + b) / 2;
    const x = b - (fb * (b - a)) / denom;
    const fx = f(x);
    if (Math.abs(fx) < tol || Math.abs(b - a) < 1e-12) return x;
    if ((fx > 0) === (fb > 0)) {
      b = x; fb = fx;
      if (side === 1) fa /= 2;
      side = 1;
    } else {
      a = x; fa = fx;
      if (side === -1) fb /= 2;
      side = -1;
    }
  }
  return (a + b) / 2;
}

// Fast bilinear (altitude, TAS) grid returning exact { aIdle, aMil, aMaxAb, b } in ft/s^2.
// Thrust tables: HFFM F100-PW-229 MIL & MAX_AB (hffm-thrust-v1.1.mjs, unmodified).
// Drag & mass: adopted PW229_MODEL_V0_1 (A-G premise).
// Throttle interpolation (throttle in [0, 2], JSBSim FGTurbine continuous law):
//   - throttle in [0, 1]: aThrust = aIdle + (aMil - aIdle) * throttle^2
//   - throttle in [1, 2]: aThrust = aMil  + (aMaxAb - aMil) * (throttle - 1)
// Net longitudinal accel (excluding gravity -g*sin(gamma)): aThrust - b * n^2.
const thrustGrids = new Map();

export function getThrustAccelerationGrid({ fuelKg, aoaDeg }) {
  const key = `${fuelKg}|${aoaDeg}`;
  let grid = thrustGrids.get(key);
  if (grid) return grid;

  const dh = 50;
  const dv = 1;
  const nodes = new Map();
  const model = ADOPTED_PERFORMANCE_MODEL;

  const evalNode = (i, j) => {
    const k = i * 100000 + j;
    let val = nodes.get(k);
    if (val) return val;

    const altitudeMslFt = Math.max(0, i * dh);
    const tasKt = Math.max(80, j * dv);
    const casKt = tasToCas(tasKt, altitudeMslFt);
    const atm = standardAtmosphere(altitudeMslFt);
    const mach = tasKt / atm.soundSpeedKt;

    try {
      let massKg;
      let parasiticDragN;
      let inducedDrag1GN;
      let thrustMilN;

      if (mach <= 1.0) {
        const perf = evaluateAdoptedPerformance({
          altitudeMslFt,
          casKt,
          fuelKg,
          loadFactorG: 1,
          aoaDeg,
          verticalSpeedMps: 0,
        }, { allowResearchExtrapolation: true });
        massKg = perf.massKg;
        parasiticDragN = perf.parasiticDragN;
        inducedDrag1GN = perf.inducedDragN;
        thrustMilN = perf.thrustN;
      } else {
        // High-speed AB domain (1.0 < Mach <= 1.2): MIL curve tops out at M=1.0; evaluate drag at actual Mach.
        const ref = pw229Reference({
          altitudeMslFt,
          casKt,
          fuelKg,
          loadFactorG: 1,
          aoaDeg,
          verticalSpeedMps: 0,
        }, model.nonFuelMassLb);
        const weights = altitudeAreaWeights(model.drag.altitudeKnotsFt, altitudeMslFt);
        const dragAreaM2 = model.drag.areaM2[0] + model.drag.areaM2[1] * ref.mach * ref.mach
          + weights.reduce((sum, w, idx) => sum + w * model.drag.altitudeAreaM2[idx], 0);
        massKg = ref.massKg;
        parasiticDragN = ref.qPa * dragAreaM2;
        inducedDrag1GN = model.drag.inducedPerM2 * (ref.weightN ** 2) / ref.qPa;
        const milAtEdge = calculateHffmThrust({
          engineModel: model.engineModel,
          powerSetting: "MIL",
          altitudeMslFt,
          mach: 1.0,
        });
        if (!milAtEdge.validation.valid) {
          val = { error: `MIL thrust unavailable at ${Math.round(altitudeMslFt)} ft MSL, M ${mach.toFixed(2)}` };
          nodes.set(k, val);
          return val;
        }
        thrustMilN = milAtEdge.thrustN * model.thrustScale;
      }

      const abLookup = calculateHffmThrust({
        engineModel: model.engineModel,
        powerSetting: "MAX_AB",
        altitudeMslFt,
        mach,
      });
      if (!abLookup.validation.valid) {
        val = { error: `MAX_AB thrust unavailable at ${Math.round(altitudeMslFt)} ft MSL, M ${mach.toFixed(2)}` };
        nodes.set(k, val);
        return val;
      }
      const thrustMaxAbN = abLookup.thrustN * model.thrustScale;

      val = {
        aIdle: (-parasiticDragN / massKg) * MPS_TO_FPS,
        aMil: ((thrustMilN - parasiticDragN) / massKg) * MPS_TO_FPS,
        aMaxAb: ((thrustMaxAbN - parasiticDragN) / massKg) * MPS_TO_FPS,
        b: (inducedDrag1GN / massKg) * MPS_TO_FPS,
      };
    } catch (err) {
      val = { error: `Performance unavailable at ${Math.round(altitudeMslFt)} ft MSL (${err.message})` };
    }
    nodes.set(k, val);
    return val;
  };

  let cellI = null;
  let cellJ = null;
  let n00 = null;
  let n10 = null;
  let n01 = null;
  let n11 = null;

  const terms = (altitudeMslFt, tasFps) => {
    const x = Math.max(0, altitudeMslFt) / dh;
    const y = (tasFps / KT_TO_FPS) / dv;
    const i = Math.floor(x);
    const j = Math.floor(y);
    if (i !== cellI || j !== cellJ) {
      cellI = null;
      n00 = evalNode(i, j);
      n10 = evalNode(i + 1, j);
      n01 = evalNode(i, j + 1);
      n11 = evalNode(i + 1, j + 1);
      const failed = n00.error ? n00 : n10.error ? n10 : n01.error ? n01 : n11.error ? n11 : null;
      if (failed) throw new LoftPullUpError("PERFORMANCE_UNAVAILABLE", failed.error);
      cellI = i;
      cellJ = j;
    }
    const fx = x - i;
    const fy = y - j;
    const lerp = (field) =>
      (n00[field] * (1 - fx) + n10[field] * fx) * (1 - fy)
      + (n01[field] * (1 - fx) + n11[field] * fx) * fy;
    return {
      aIdle: lerp("aIdle"),
      aMil: lerp("aMil"),
      aMaxAb: lerp("aMaxAb"),
      b: lerp("b"),
    };
  };

  grid = { terms };
  thrustGrids.set(key, grid);
  return grid;
}

export function accelFromThrottle(terms, loadFactorG, throttleNorm) {
  const t = Math.max(0, Math.min(2, throttleNorm));
  const aThrust = t >= 1
    ? terms.aMil + (terms.aMaxAb - terms.aMil) * (t - 1)
    : terms.aIdle + (terms.aMil - terms.aIdle) * t * t;
  return aThrust - terms.b * loadFactorG * loadFactorG;
}

function throttleForNetAccel(terms, loadFactorG, targetNetAccelFps2) {
  const reqThrustA = targetNetAccelFps2 + terms.b * loadFactorG * loadFactorG;
  if (reqThrustA >= terms.aMaxAb) return { throttle: 2.0, clamped: "MAX_AB" };
  if (reqThrustA >= terms.aMil) {
    const span = terms.aMaxAb - terms.aMil;
    return { throttle: span > 1e-9 ? 1.0 + (reqThrustA - terms.aMil) / span : 1.0, clamped: null };
  }
  if (reqThrustA <= terms.aIdle) return { throttle: 0.0, clamped: "IDLE" };
  const span = terms.aMil - terms.aIdle;
  return { throttle: span > 1e-9 ? Math.sqrt((reqThrustA - terms.aIdle) / span) : 0.0, clamped: null };
}

function createPullUpDynamics({ speedModel, holdSpeedMode, holdSpeedValue }) {
  const thrustMode = speedModel === "MIL" || speedModel === "MAX_AB";
  const grid = thrustMode
    ? getThrustAccelerationGrid({ fuelKg: ROLL_IN_MIL_PREMISES.fuelKg, aoaDeg: ROLL_IN_MIL_PREMISES.nominalAoaDeg })
    : null;

  const heldTasFps = (altMslFt) => (holdSpeedMode === "MACH"
    ? machToTas(holdSpeedValue, altMslFt)
    : casToTas(holdSpeedValue, altMslFt)) * KT_TO_FPS;

  const derivative = (s, n, throttle) => {
    const v = thrustMode ? s[3] : heldTasFps(s[1]);
    if (!(v > 100)) throw new LoftPullUpError("SPEED_TOO_LOW", "Airspeed dropped too low during LOFT pull-up");
    const gamma = s[2];
    let dvdt = 0;
    if (thrustMode) {
      const terms = grid.terms(s[1], v);
      dvdt = accelFromThrottle(terms, n, throttle) - G * Math.sin(gamma);
    }
    return [
      v * Math.cos(gamma),
      v * Math.sin(gamma),
      (G / v) * (n - Math.cos(gamma)),
      dvdt,
    ];
  };

  const rk4 = (s, nAt, throttleAt, tau, dt) => {
    const add = (k, a) => [s[0] + a * k[0], s[1] + a * k[1], s[2] + a * k[2], s[3] + a * k[3]];
    const k1 = derivative(s, nAt(tau, s), throttleAt(tau, s));
    const s2 = add(k1, dt / 2);
    const k2 = derivative(s2, nAt(tau + dt / 2, s2), throttleAt(tau + dt / 2, s2));
    const s3 = add(k2, dt / 2);
    const k3 = derivative(s3, nAt(tau + dt / 2, s3), throttleAt(tau + dt / 2, s3));
    const s4 = add(k3, dt);
    const k4 = derivative(s4, nAt(tau + dt, s4), throttleAt(tau + dt, s4));
    const next = [
      s[0] + (dt / 6) * (k1[0] + 2 * k2[0] + 2 * k3[0] + k4[0]),
      s[1] + (dt / 6) * (k1[1] + 2 * k2[1] + 2 * k3[1] + k4[1]),
      s[2] + (dt / 6) * (k1[2] + 2 * k2[2] + 2 * k3[2] + k4[2]),
      s[3] + (dt / 6) * (k1[3] + 2 * k2[3] + 2 * k3[3] + k4[3]),
    ];
    if (!thrustMode) next[3] = heldTasFps(next[1]);
    return next;
  };

  const phase = (s, durationSec, nAt, throttleAt, onStep) => {
    let state = s;
    for (let tau = 0; durationSec - tau > 1e-12;) {
      const dt = Math.min(LOFT_PULL_UP_MODEL_V1_1B.stepSec, durationSec - tau);
      state = rk4(state, nAt, throttleAt, tau, dt);
      tau += dt;
      onStep?.(tau, state, nAt(tau, state), throttleAt(tau, state));
    }
    return state;
  };

  // Closed-loop climb-hold throttle to maintain targetCasKt within physical [IDLE, MAX_AB] bounds.
  const holdCasThrottle = (s, n, targetCasKt) => {
    const alt = s[1];
    const v = s[3];
    const gamma = s[2];
    const targetTasFps = casToTas(targetCasKt, alt) * KT_TO_FPS;
    const dTasDh = ((casToTas(targetCasKt, alt + 1) - casToTas(targetCasKt, Math.max(0, alt - 1))) / (alt >= 1 ? 2 : 1)) * KT_TO_FPS;
    const reqDvDt = dTasDh * (v * Math.sin(gamma)) + 0.8 * (targetTasFps - v);
    const terms = grid.terms(alt, v);
    return throttleForNetAccel(terms, n, reqDvDt + G * Math.sin(gamma));
  };

  return { rk4, phase, holdCasThrottle, grid };
}

function performanceDomainOf(samples) {
  const issues = new Set();
  let outside = 0;
  for (const x of samples) {
    const tasKt = x.s[3] / KT_TO_FPS;
    const atm = standardAtmosphere(x.s[1]);
    const mach = tasKt / atm.soundSpeedKt;
    if (mach > 1.0) {
      outside += 1;
      issues.add("machAboveMilTable");
      continue;
    }
    const perf = evaluateAdoptedPerformance({
      altitudeMslFt: x.s[1],
      casKt: tasToCas(tasKt, x.s[1]),
      fuelKg: ROLL_IN_MIL_PREMISES.fuelKg,
      loadFactorG: x.n,
      aoaDeg: ROLL_IN_MIL_PREMISES.nominalAoaDeg,
      verticalSpeedMps: x.s[3] * Math.sin(x.s[2]) * 0.3048,
    }, { allowResearchExtrapolation: true });
    if (perf.outsideDomain) {
      outside += 1;
      perf.domainIssues.forEach((issue) => issues.add(issue));
    }
  }
  return { states: samples.length, outsideDomainStates: outside, domainIssues: [...issues].sort() };
}

/**
 * Solve the continuous LOFT / DTOS pull-up profile from PUP through G-onset, hold, G-release to
 * targetLoftAngleDeg (STABILIZED nominal), and optional straight climb-hold (STABILIZED_HOLD) or
 * early release during pull-up (ON_PULL / ON_PULL_RELEASE) when requestedPupRangeFt is specified.
 *
 * Speed & thrust policy (owner 2026-12-29):
 * - Default (speedModel="MIL", releaseSpeedLocked=false): integrates HFFM F100-PW-229 MIL (throttle=1.0).
 * - Locked  (speedModel="MIL", releaseSpeedLocked=true): solves constant throttle in [0, 2] using
 *   JSBSim FGTurbine continuous law on HFFM MIL / MAX_AB tables so release KCAS matches targetReleaseSpeedKcas.
 *   Clamps at MAX_AB (throttle=2.0) or IDLE (throttle=0.0) with explicit warnings if unreachable.
 */
export function solveLoftPullUp({
  startAltitudeMslFt,
  startTasKt,
  startFpaDeg = 0,
  targetLoftAngleDeg,
  pullUpG = 4,
  gOnsetRateGSec = 2,
  speedModel = "MIL",
  abSpoolUpSec = LOFT_PULL_UP_MODEL_V1_1B.abSpoolUpSec,
  releaseSpeedLocked = false,
  targetReleaseSpeedKcas = null,
  holdSpeedMode = "CAS",
  holdSpeedValue = null,
  targetElevationMslFt = 31,
  weapon,
  windDirectionDeg = 0,
  windSpeedKt = 0,
  ballisticModelId,
  ballisticConfig = null,
  requestedPupRangeFt = null,
  requestedClimbHoldSec = null,
  collectDomain = true,
}) {
  const gamma0 = startFpaDeg * DEG;
  const gammaTarget = targetLoftAngleDeg * DEG;
  if (!(gammaTarget > gamma0)) {
    throw new LoftPullUpError("INVALID_ANGLE", "targetLoftAngleDeg must exceed startFpaDeg");
  }
  const n0 = Math.cos(gamma0);
  const nEnd = Math.cos(gammaTarget);
  const startCasKt = tasToCas(startTasKt, startAltitudeMslFt);
  const resolvedHoldVal = holdSpeedValue ?? startCasKt;
  const dyn = createPullUpDynamics({ speedModel, holdSpeedMode, holdSpeedValue: resolvedHoldVal });
  const start = [0, startAltitudeMslFt, gamma0, startTasKt * KT_TO_FPS];

  const planFor = (peakG) => {
    const onsetSec = Math.max(0, (peakG - n0) / gOnsetRateGSec);
    const releaseSec = Math.max(0, (peakG - nEnd) / gOnsetRateGSec);
    return {
      peakG,
      onsetSec,
      releaseSec,
      onsetN: (tau) => Math.min(peakG, n0 + gOnsetRateGSec * tau),
      holdN: () => peakG,
      releaseN: (tau) => Math.max(nEnd, peakG - gOnsetRateGSec * tau),
    };
  };

  const resolvedAbSpoolSec = Math.max(0, Number.isFinite(abSpoolUpSec) ? abSpoolUpSec : LOFT_PULL_UP_MODEL_V1_1B.abSpoolUpSec);
  const thrustMode = speedModel === "MIL" || speedModel === "MAX_AB";

  // BMS 4.38.2 Tacview F100-PW-229 AB light-up ramp: when throttle commands AB (> 1.0) at Pull-Up start,
  // thrust ramps linearly from MIL (1.0) to target throttle over abSpoolUpSec (~1.5 s).
  const throttleAtElapsed = (tElapsed, targetThrottle) => {
    if (!(targetThrottle > 1.0) || !(resolvedAbSpoolSec > 1e-6)) return targetThrottle;
    return 1.0 + (targetThrottle - 1.0) * Math.min(1.0, Math.max(0.0, tElapsed) / resolvedAbSpoolSec);
  };

  const flyPullUp = (peakG, holdSec, throttleVal, onStep = null) => {
    const q = planFor(peakG);
    let t = 0;
    const thFn = (tStart) => (tau) => throttleAtElapsed(tStart + tau, throttleVal);
    const step = (name) => (tau, s, n, th) => onStep?.(t + tau, s, n, th, name);
    let s = dyn.phase(start, q.onsetSec, q.onsetN, thFn(t), step("onset"));
    t += q.onsetSec;
    s = dyn.phase(s, holdSec, q.holdN, thFn(t), step("hold"));
    t += holdSec;
    s = dyn.phase(s, q.releaseSec, q.releaseN, thFn(t), step("g-release"));
    t += q.releaseSec;
    return { s, t, q };
  };

  // Given a fixed throttle in [0, 2], solve peakG / holdSec so G-release ends at targetLoftAngleDeg.
  const solveNominalAtThrottle = (throttleVal, recordSamples = false) => {
    const fpaError = (gPeak, hSec) => flyPullUp(gPeak, hSec, throttleVal).s[2] - gammaTarget;
    let peakG = pullUpG;
    let holdSec = 0;
    const minPeakG = Math.max(n0, nEnd) + 0.05;
    if (fpaError(peakG, 0) > 0) {
      peakG = illinois((g) => fpaError(g, 0), minPeakG, peakG, fpaError(minPeakG, 0), fpaError(peakG, 0));
    } else {
      let lo = 0;
      let fLo = fpaError(peakG, 0);
      let hi = 1;
      let fHi = fpaError(peakG, hi);
      while (fHi < 0) {
        lo = hi;
        fLo = fHi;
        hi *= 2;
        if (hi > 60) throw new LoftPullUpError("NO_PULL_UP", "Pull-up did not reach targetLoftAngleDeg");
        fHi = fpaError(peakG, hi);
      }
      holdSec = illinois((h) => fpaError(peakG, h), lo, hi, fLo, fHi);
    }

    const samples = recordSamples ? [{ t: 0, s: start, n: n0, throttle: throttleAtElapsed(0, throttleVal), phase: "pup" }] : null;
    const pull = flyPullUp(
      peakG,
      holdSec,
      throttleVal,
      recordSamples ? (t, s, n, th, ph) => samples.push({ t, s, n, throttle: th, phase: ph }) : null,
    );
    const stabState = [pull.s[0], pull.s[1], gammaTarget, pull.s[3]];
    const releaseCasKt = tasToCas(stabState[3] / KT_TO_FPS, stabState[1]);
    return {
      throttle: throttleVal,
      peakG,
      holdSec,
      pull,
      tStab: pull.t,
      tGReleaseStart: pull.q.onsetSec + holdSec,
      stabState,
      releaseCasKt,
      samples,
    };
  };

  const warnings = [];
  let chosen;
  let powerRegime = speedModel === "HOLD" ? "HOLD" : "MIL";
  let milReleaseSpeedKcas = null;
  let maxAbReleaseSpeedKcas = null;
  let idleReleaseSpeedKcas = null;
  let resolvedTargetCas = null;

  if (speedModel === "HOLD") {
    chosen = solveNominalAtThrottle(1.0, true);
    milReleaseSpeedKcas = null;
  } else {
    const unlockedDefaultMaxAb = speedModel === "MAX_AB";
    const milSol = solveNominalAtThrottle(1.0, !releaseSpeedLocked && !unlockedDefaultMaxAb);
    milReleaseSpeedKcas = milSol.releaseCasKt;

    if (!releaseSpeedLocked) {
      if (unlockedDefaultMaxAb) {
        chosen = solveNominalAtThrottle(2.0, true);
        maxAbReleaseSpeedKcas = chosen.releaseCasKt;
        powerRegime = "MAX_AB";
      } else {
        chosen = milSol;
        powerRegime = "MIL";
      }
    } else {
      resolvedTargetCas = targetReleaseSpeedKcas ?? startCasKt;
      const deltaFromMil = resolvedTargetCas - milReleaseSpeedKcas;

      if (Math.abs(deltaFromMil) <= 0.05) {
        chosen = solveNominalAtThrottle(1.0, true);
        powerRegime = "MIL";
      } else if (deltaFromMil > 0) {
        // Requires AB (throttle in (1, 2])
        const maxAbSol = solveNominalAtThrottle(2.0, false);
        maxAbReleaseSpeedKcas = maxAbSol.releaseCasKt;
        if (resolvedTargetCas > maxAbReleaseSpeedKcas + 0.25) {
          chosen = solveNominalAtThrottle(2.0, true);
          powerRegime = "MAX_AB_CLAMPED";
          warnings.push("MAX_AB_SPEED_UNREACHABLE");
        } else if (resolvedTargetCas >= maxAbReleaseSpeedKcas - 0.05) {
          chosen = solveNominalAtThrottle(2.0, true);
          powerRegime = "AB";
        } else {
          const solvedThrottle = illinois(
            (th) => solveNominalAtThrottle(th, false).releaseCasKt - resolvedTargetCas,
            1.0,
            2.0,
            milReleaseSpeedKcas - resolvedTargetCas,
            maxAbReleaseSpeedKcas - resolvedTargetCas,
            0.02,
          );
          chosen = solveNominalAtThrottle(solvedThrottle, true);
          powerRegime = "AB";
        }
      } else {
        // Requires partial MIL (throttle in [0, 1))
        const idleSol = solveNominalAtThrottle(0.0, false);
        idleReleaseSpeedKcas = idleSol.releaseCasKt;
        if (resolvedTargetCas < idleReleaseSpeedKcas - 0.25) {
          chosen = solveNominalAtThrottle(0.0, true);
          powerRegime = "IDLE_CLAMPED";
          warnings.push("IDLE_SPEED_UNREACHABLE");
        } else if (resolvedTargetCas <= idleReleaseSpeedKcas + 0.05) {
          chosen = solveNominalAtThrottle(0.0, true);
          powerRegime = "PARTIAL_MIL";
        } else {
          const solvedThrottle = illinois(
            (th) => solveNominalAtThrottle(th, false).releaseCasKt - resolvedTargetCas,
            0.0,
            1.0,
            idleReleaseSpeedKcas - resolvedTargetCas,
            milReleaseSpeedKcas - resolvedTargetCas,
            0.02,
          );
          chosen = solveNominalAtThrottle(solvedThrottle, true);
          powerRegime = "PARTIAL_MIL";
        }
      }
    }
  }

  const { peakG, holdSec, pull, tStab, tGReleaseStart, stabState, throttle: pullUpThrottle } = chosen;
  const nominalSamples = chosen.samples;

  // Helper: evaluate Reach(state) = x + BombRange(state)
  const reachAt = (s) => {
    if (!(s[1] > targetElevationMslFt + 1)) {
      throw new LoftPullUpError("BELOW_TARGET", "Aircraft altitude dropped to or below target elevation during pull-up");
    }
    const bomb = calculateLoftBallistics({
      loftAngleDeg: s[2] / DEG,
      releaseAltitudeMslFt: s[1],
      targetElevationMslFt,
      releaseTasKt: s[3] / KT_TO_FPS,
      weapon,
      windDirectionDeg,
      windSpeedKt,
      modelId: ballisticModelId,
      ballisticConfig,
      collectSamples: false,
    });
    return { reachFt: s[0] + bomb.bombRangeFt, bomb };
  };

  // Evaluate state along continuous nominal schedule at any exact time tQuery in [0, tStab]
  const stateAtTime = (tQuery) => {
    const q = pull.q;
    const thFn = (tStart) => (tau) => throttleAtElapsed(tStart + tau, pullUpThrottle);
    const t1 = q.onsetSec;
    const t2 = t1 + holdSec;
    const t3 = t2 + q.releaseSec;
    let s = start;
    if (tQuery <= t1) {
      s = dyn.phase(s, tQuery, q.onsetN, thFn(0));
      return { s, n: q.onsetN(tQuery), throttle: throttleAtElapsed(tQuery, pullUpThrottle), phase: "onset" };
    }
    s = dyn.phase(s, t1, q.onsetN, thFn(0));
    if (tQuery <= t2) {
      s = dyn.phase(s, tQuery - t1, q.holdN, thFn(t1));
      return { s, n: q.holdN(), throttle: throttleAtElapsed(tQuery, pullUpThrottle), phase: "hold" };
    }
    s = dyn.phase(s, holdSec, q.holdN, thFn(t1));
    if (tQuery <= t3) {
      const rem = tQuery - t2;
      s = dyn.phase(s, rem, q.releaseN, thFn(t2));
      return { s, n: q.releaseN(rem), throttle: throttleAtElapsed(tQuery, pullUpThrottle), phase: "g-release" };
    }
    s = dyn.phase(s, q.releaseSec, q.releaseN, thFn(t2));
    return { s: [s[0], s[1], gammaTarget, s[3]], n: nEnd, throttle: throttleAtElapsed(t3, pullUpThrottle), phase: "climb-hold" };
  };

  const nominalEval = reachAt(stabState);
  const nominalPupRangeFt = nominalEval.reachFt;
  let releaseRegime = "STABILIZED";
  let releaseTimeSec = tStab;
  let releaseState = stabState;
  let releaseN = nEnd;
  let climbHoldSec = 0;
  let loftHoldTimeSec = 0;
  let flownSamples = nominalSamples;
  let effectiveThrottleNorm = pullUpThrottle;
  let climbHoldMaxThrottleNorm = null;

  if (requestedPupRangeFt === null && requestedClimbHoldSec !== null && requestedClimbHoldSec > 1e-6) {
    // Fixed Hold Time LOCK mode: hold targetLoftAngleDeg straight climb for exact requestedClimbHoldSec
    releaseRegime = "STABILIZED_HOLD";
    let climbThrottleAt;
    let climbClampedMaxAb = false;
    let climbClampedIdle = false;
    let climbMaxTh = pullUpThrottle;

    if (thrustMode && releaseSpeedLocked) {
      climbThrottleAt = (_tau, st) => {
        const ctrl = dyn.holdCasThrottle(st, nEnd, resolvedTargetCas);
        if (ctrl.clamped === "MAX_AB") climbClampedMaxAb = true;
        if (ctrl.clamped === "IDLE") climbClampedIdle = true;
        if (ctrl.throttle > climbMaxTh) climbMaxTh = ctrl.throttle;
        return ctrl.throttle;
      };
    } else {
      climbThrottleAt = (tau) => throttleAtElapsed(tStab + tau, pullUpThrottle);
    }

    const climbSamples = [...nominalSamples];
    let s = stabState;
    let elapsed = 0;
    const stepDt = 0.25;
    while (elapsed < requestedClimbHoldSec - 1e-9) {
      const dtChunk = Math.min(stepDt, requestedClimbHoldSec - elapsed);
      const tBase = tStab + elapsed;
      const chunkThAt = (tau, st) => climbThrottleAt(elapsed + tau, st);
      s = dyn.phase(
        s,
        dtChunk,
        () => nEnd,
        chunkThAt,
        (tau, st, n, th) => climbSamples.push({ t: tBase + tau, s: st, n, throttle: th, phase: "climb-hold" }),
      );
      elapsed += dtChunk;
      const cas = tasToCas(s[3] / KT_TO_FPS, s[1]);
      if (thrustMode && cas < LOFT_PULL_UP_MODEL_V1_1B.minSafeSpeedKcas) {
        throw new LoftPullUpError(
          "CLIMB_HOLD_SPEED_LIMIT",
          `Requested Loft/Toss Hold Time (${requestedClimbHoldSec.toFixed(1)} s) drops speed below ${LOFT_PULL_UP_MODEL_V1_1B.minSafeSpeedKcas} KCAS`,
          { minSafeSpeedKcas: LOFT_PULL_UP_MODEL_V1_1B.minSafeSpeedKcas, elapsedSec: elapsed },
        );
      }
    }
    releaseTimeSec = tStab + requestedClimbHoldSec;
    releaseState = s;
    releaseN = nEnd;
    climbHoldSec = requestedClimbHoldSec;
    loftHoldTimeSec = requestedClimbHoldSec;
    flownSamples = climbSamples;
    if (thrustMode && releaseSpeedLocked) {
      climbHoldMaxThrottleNorm = climbMaxTh;
      effectiveThrottleNorm = Math.max(pullUpThrottle, climbMaxTh);
      const relCas = tasToCas(releaseState[3] / KT_TO_FPS, releaseState[1]);
      if (climbClampedMaxAb && relCas < resolvedTargetCas - 0.5) {
        powerRegime = "MAX_AB_CLAMPED";
        if (!warnings.includes("MAX_AB_SPEED_UNREACHABLE")) warnings.push("MAX_AB_SPEED_UNREACHABLE");
      } else if (climbClampedIdle && relCas > resolvedTargetCas + 0.5) {
        powerRegime = "IDLE_CLAMPED";
        if (!warnings.includes("IDLE_SPEED_UNREACHABLE")) warnings.push("IDLE_SPEED_UNREACHABLE");
      } else if (effectiveThrottleNorm > 1.001) {
        powerRegime = "AB";
      }
    }
  } else if (requestedPupRangeFt !== null && Math.abs(requestedPupRangeFt - nominalPupRangeFt) > 1.0) {
    if (requestedPupRangeFt > nominalPupRangeFt) {
      // Regime 1: STABILIZED_HOLD — hold targetLoftAngleDeg straight climb until Reach(t) == requestedPupRangeFt
      releaseRegime = "STABILIZED_HOLD";
      let climbThrottleAt;
      let climbClampedMaxAb = false;
      let climbClampedIdle = false;
      let climbMaxTh = pullUpThrottle;

      if (thrustMode && releaseSpeedLocked) {
        climbThrottleAt = (_tau, st) => {
          const ctrl = dyn.holdCasThrottle(st, nEnd, resolvedTargetCas);
          if (ctrl.clamped === "MAX_AB") climbClampedMaxAb = true;
          if (ctrl.clamped === "IDLE") climbClampedIdle = true;
          if (ctrl.throttle > climbMaxTh) climbMaxTh = ctrl.throttle;
          return ctrl.throttle;
        };
      } else {
        climbThrottleAt = (tau) => throttleAtElapsed(tau, pullUpThrottle);
      }

      let s = stabState;
      let t = tStab;
      let prevReach = nominalPupRangeFt;
      const climbSamples = [...nominalSamples];
      let solved = false;
      const stepDt = 0.25;
      while (t - tStab < LOFT_PULL_UP_MODEL_V1_1B.maxClimbHoldSec) {
        const chunkThAt = (tau, st) => climbThrottleAt(t + tau, st);
        const nextS = dyn.phase(s, stepDt, () => nEnd, chunkThAt);
        const nextT = t + stepDt;
        const nextCas = tasToCas(nextS[3] / KT_TO_FPS, nextS[1]);
        if (thrustMode && nextCas < LOFT_PULL_UP_MODEL_V1_1B.minSafeSpeedKcas) {
          throw new LoftPullUpError(
            "PUP_RANGE_TOO_FAR",
            `Requested Loft/Toss Distance (${(requestedPupRangeFt / FT_PER_NM).toFixed(2)} NM) exceeds climb speed limit`,
            { maxReachableRangeNm: prevReach / FT_PER_NM, nominalPupRangeNm: nominalPupRangeFt / FT_PER_NM },
          );
        }
        const nextEval = reachAt(nextS);
        if (nextEval.reachFt >= requestedPupRangeFt) {
          let lo = 0;
          let hi = stepDt;
          for (let k = 0; k < 24; k += 1) {
            const m = (lo + hi) / 2;
            const ms = dyn.phase(s, m, () => nEnd, chunkThAt);
            if (reachAt(ms).reachFt >= requestedPupRangeFt) hi = m;
            else lo = m;
          }
          const dtPart = (lo + hi) / 2;
          const finalS = dyn.phase(
            s,
            dtPart,
            () => nEnd,
            chunkThAt,
            (tau, st, n, th) => climbSamples.push({ t: t + tau, s: st, n, throttle: th, phase: "climb-hold" }),
          );
          releaseTimeSec = t + dtPart;
          releaseState = finalS;
          releaseN = nEnd;
          climbHoldSec = releaseTimeSec - tStab;
          loftHoldTimeSec = climbHoldSec;
          flownSamples = climbSamples;
          solved = true;
          break;
        }
        if (nextEval.reachFt <= prevReach - 5) {
          throw new LoftPullUpError(
            "PUP_RANGE_TOO_FAR",
            `Requested Loft/Toss Distance (${(requestedPupRangeFt / FT_PER_NM).toFixed(2)} NM) exceeds peak reachable distance`,
            { maxReachableRangeNm: prevReach / FT_PER_NM, nominalPupRangeNm: nominalPupRangeFt / FT_PER_NM },
          );
        }
        dyn.phase(
          s,
          stepDt,
          () => nEnd,
          chunkThAt,
          (tau, st, n, th) => climbSamples.push({ t: t + tau, s: st, n, throttle: th, phase: "climb-hold" }),
        );
        s = nextS;
        t = nextT;
        prevReach = nextEval.reachFt;
      }
      if (!solved) {
        throw new LoftPullUpError(
          "PUP_RANGE_TOO_FAR",
          `Requested Loft/Toss Distance (${(requestedPupRangeFt / FT_PER_NM).toFixed(2)} NM) not reached within ${LOFT_PULL_UP_MODEL_V1_1B.maxClimbHoldSec} s climb hold`,
          { maxReachableRangeNm: prevReach / FT_PER_NM, nominalPupRangeNm: nominalPupRangeFt / FT_PER_NM },
        );
      }
      if (thrustMode && releaseSpeedLocked) {
        climbHoldMaxThrottleNorm = climbMaxTh;
        effectiveThrottleNorm = Math.max(pullUpThrottle, climbMaxTh);
        const relCas = tasToCas(releaseState[3] / KT_TO_FPS, releaseState[1]);
        if (climbClampedMaxAb && relCas < resolvedTargetCas - 0.5) {
          powerRegime = "MAX_AB_CLAMPED";
          if (!warnings.includes("MAX_AB_SPEED_UNREACHABLE")) warnings.push("MAX_AB_SPEED_UNREACHABLE");
        } else if (climbClampedIdle && relCas > resolvedTargetCas + 0.5) {
          powerRegime = "IDLE_CLAMPED";
          if (!warnings.includes("IDLE_SPEED_UNREACHABLE")) warnings.push("IDLE_SPEED_UNREACHABLE");
        } else if (effectiveThrottleNorm > 1.001) {
          powerRegime = "AB";
        }
      }
    } else {
      // Regime 3: ON_PULL / ON_PULL_RELEASE — release along the same maneuver when Reach(t) matches;
      // owner 2026-12-29: signed loftHoldTimeSec = releaseTimeSec - tStab (< 0, displayed as -xx s).
      const startEval = reachAt(start);
      if (requestedPupRangeFt < startEval.reachFt - 1.0) {
        throw new LoftPullUpError(
          "PUP_RANGE_TOO_SHORT",
          `Requested Loft/Toss Distance (${(requestedPupRangeFt / FT_PER_NM).toFixed(2)} NM) is shorter than immediate release at Loft/Toss Point (${(startEval.reachFt / FT_PER_NM).toFixed(2)} NM)`,
          { minReachableRangeNm: startEval.reachFt / FT_PER_NM, nominalPupRangeNm: nominalPupRangeFt / FT_PER_NM },
        );
      }
      let loT = 0;
      let hiT = tStab;
      let foundBracket = false;
      for (let i = 1; i < nominalSamples.length; i += 1) {
        const cand = nominalSamples[i];
        const r = reachAt(cand.s).reachFt;
        if (r >= requestedPupRangeFt) {
          loT = nominalSamples[i - 1].t;
          hiT = cand.t;
          foundBracket = true;
          break;
        }
      }
      if (!foundBracket) {
        loT = 0;
        hiT = tStab;
      }
      for (let k = 0; k < 28; k += 1) {
        const m = (loT + hiT) / 2;
        const st = stateAtTime(m);
        if (reachAt(st.s).reachFt >= requestedPupRangeFt) hiT = m;
        else loT = m;
      }
      releaseTimeSec = (loT + hiT) / 2;
      loftHoldTimeSec = releaseTimeSec - tStab;
      const relAt = stateAtTime(releaseTimeSec);
      releaseState = relAt.s;
      releaseN = relAt.n;
      releaseRegime = releaseTimeSec <= tGReleaseStart + 1e-6 ? "ON_PULL" : "ON_PULL_RELEASE";
      const actualDeg = releaseState[2] / DEG;
      if (targetLoftAngleDeg - actualDeg > 0.05) {
        warnings.push("LOFT_ANGLE_NOT_REACHED");
      }
      if (actualDeg <= 0) {
        warnings.push("RELEASE_BELOW_HORIZON");
      }
      flownSamples = nominalSamples.filter((x) => x.t < releaseTimeSec - 1e-6);
      flownSamples.push({ t: releaseTimeSec, s: releaseState, n: releaseN, throttle: relAt.throttle, phase: relAt.phase });
    }
  }

  // Detect Pull-up Bottom (FPA crossing 0° from negative -> non-negative, DTOS only)
  let pullUpBottom = null;
  if (startFpaDeg < 0) {
    for (let i = 1; i < flownSamples.length; i += 1) {
      const a = flownSamples[i - 1];
      const b = flownSamples[i];
      if (a.s[2] < 0 && b.s[2] >= 0) {
        const frac = b.s[2] === a.s[2] ? 1 : -a.s[2] / (b.s[2] - a.s[2]);
        const tb = a.t + (b.t - a.t) * frac;
        const sb = a.s.map((v, idx) => v + (b.s[idx] - v) * frac);
        const tasKt = sb[3] / KT_TO_FPS;
        pullUpBottom = {
          timeSec: tb,
          groundFt: sb[0],
          groundNm: sb[0] / FT_PER_NM,
          altitudeMslFt: sb[1],
          altitudeAglFt: sb[1] - targetElevationMslFt,
          fpaDeg: 0,
          tasKt,
          casKt: tasToCas(tasKt, sb[1]),
        };
        break;
      }
    }
    if (!pullUpBottom) {
      const minPt = flownSamples.reduce((best, cur) => (cur.s[1] < best.s[1] ? cur : best), flownSamples[0]);
      const tasKt = minPt.s[3] / KT_TO_FPS;
      pullUpBottom = {
        timeSec: minPt.t,
        groundFt: minPt.s[0],
        groundNm: minPt.s[0] / FT_PER_NM,
        altitudeMslFt: minPt.s[1],
        altitudeAglFt: minPt.s[1] - targetElevationMslFt,
        fpaDeg: minPt.s[2] / DEG,
        tasKt,
        casKt: tasToCas(tasKt, minPt.s[1]),
      };
    }
  }

  const pointOf = (entry) => {
    const tasKt = entry.s[3] / KT_TO_FPS;
    return {
      timeSec: entry.t,
      groundFt: entry.s[0],
      groundNm: entry.s[0] / FT_PER_NM,
      altitudeMslFt: entry.s[1],
      altitudeAglFt: entry.s[1] - targetElevationMslFt,
      fpaDeg: entry.s[2] / DEG,
      tasKt,
      casKt: tasToCas(tasKt, entry.s[1]),
      loadFactorG: entry.n,
      throttleNorm: entry.throttle ?? pullUpThrottle,
      phase: entry.phase,
    };
  };

  const formattedSamples = flownSamples.map(pointOf);
  const releasePoint = formattedSamples[formattedSamples.length - 1];
  const requiredAbFraction = speedModel === "HOLD" ? 0 : Math.max(0, Math.min(1, effectiveThrottleNorm - 1));

  return {
    model: { ...LOFT_PULL_UP_MODEL_V1_1B },
    speedModel,
    abSpoolUpSec: resolvedAbSpoolSec,
    powerRegime,
    releaseSpeedLocked: thrustMode ? Boolean(releaseSpeedLocked) : false,
    requestedReleaseSpeedKcas: resolvedTargetCas,
    milReleaseSpeedKcas,
    maxAbReleaseSpeedKcas,
    idleReleaseSpeedKcas,
    requiredThrottleNorm: speedModel === "HOLD" ? null : effectiveThrottleNorm,
    pullUpThrottleNorm: speedModel === "HOLD" ? null : pullUpThrottle,
    climbHoldMaxThrottleNorm,
    requiredAbFraction,
    releaseRegime,
    targetLoftAngleDeg,
    actualReleaseFpaDeg: releasePoint.fpaDeg,
    peakG,
    onsetSec: pull.q.onsetSec,
    holdSec,
    gReleaseSec: pull.q.releaseSec,
    stabilizedTimeSec: tStab,
    climbHoldSec,
    loftHoldTimeSec,
    pullUpTimeSec: releaseTimeSec,
    groundDistanceFt: releasePoint.groundFt,
    groundDistanceNm: releasePoint.groundNm,
    nominalPupRangeFt,
    nominalPupRangeNm: nominalPupRangeFt / FT_PER_NM,
    pup: formattedSamples[0],
    pullUpBottom,
    release: releasePoint,
    warnings,
    samples: formattedSamples,
    ...(thrustMode && collectDomain
      ? { milPremises: { ...ROLL_IN_MIL_PREMISES }, performanceDomain: performanceDomainOf(flownSamples) }
      : {}),
  };
}
