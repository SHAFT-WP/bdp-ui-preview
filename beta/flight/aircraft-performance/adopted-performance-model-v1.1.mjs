import { casToTas } from "../../common/airspeed/airspeed-v1.1.mjs";
import {
  G,
  KT,
  Pw229Error,
  altitudeAreaWeights,
  evaluatePw229Performance,
  pw229DomainIssues,
  pw229Reference,
  validatePw229Model,
} from "./work/pw229-performance-v1.1.mjs";
import { calculateHffmThrust } from "./work/hffm-thrust-v1.1.mjs";
import { PW229_MODEL_V0_1 } from "./data/pw229-model-v1.1.mjs";

// The adopted aircraft performance model (owner 2026-10-27, POP-UP SPEC §13.4; SPEC §16): the one entry every BE
// that needs thrust / drag imports (BOX OUT v0.2, Wheel-BOX Return v0.1, BDP POP-UP / LOFT), so a model update
// changes them together. Default evaluation remains the PW-229 MIL research model (§14) unchanged; the BMS 4.38.2
// Tacview-calibrated AB model (§17, owner 2027-01-01) is exposed alongside it on the same drag/mass premise.
export const ADOPTED_PERFORMANCE_MODEL_V0_1 = Object.freeze({
  id: "adopted-aircraft-performance-v0.1",
  version: "1.1",
  model: PW229_MODEL_V0_1,
});

// The model record (modelId, engineModel, powerSetting, configurationId, domain, ...).
export const ADOPTED_PERFORMANCE_MODEL = PW229_MODEL_V0_1;

// BMS 4.38.2 Tacview-calibrated AB performance model (SPEC §17, owner 2027-01-01).
// Uses HFFM F100-PW-229 MIL/MAX_AB thrust tables (thrustScale = 1.0) on PW229_MODEL_V0_1 drag/mass,
// JSBSim FGTurbine continuous throttle law (throttle in [0, 2]), and 1.5 s AB light-up spool ramp.
export const ADOPTED_AB_PERFORMANCE_MODEL = Object.freeze({
  id: "adopted-aircraft-performance-ab-v0.1",
  version: "1.1",
  status: "WORK_UNOFFICIAL_AB_ADOPTION",
  engineModel: PW229_MODEL_V0_1.engineModel,
  powerSetting: "MAX_AB",
  configurationId: PW229_MODEL_V0_1.configurationId,
  nonFuelMassLb: PW229_MODEL_V0_1.nonFuelMassLb,
  thrustScale: PW229_MODEL_V0_1.thrustScale,
  abSpoolUpSec: 1.5,
  throttleLaw: "JSBSim FGTurbine continuous law on HFFM F100-PW-229 MIL/MAX_AB tables with 1.5 s AB light-up ramp",
  calibration: Object.freeze({
    provenance: "BMS TACVIEW CALIBRATION",
    recorder: "Falcon BMS 4.38.2 / Tacview ACMI 2.1",
    sourceFile: "2026-12-30_16-10-08.zip.acmi",
    passes: 3,
    meanObservedAccelFps2: 10.68,
    meanModelAccelFps2: 10.96,
    meanErrorPercent: 2.6,
    abSpoolUpSec: 1.5,
  }),
});

/**
 * BMS 4.38.2 F100-PW-229 AB light-up ramp: when targetThrottle commands AB (> 1.0) from MIL,
 * effective throttle ramps linearly from MIL (1.0) to targetThrottle over abSpoolUpSec (~1.5 s).
 */
export function abThrottleAtElapsed(
  tElapsedSec,
  targetThrottle,
  abSpoolUpSec = ADOPTED_AB_PERFORMANCE_MODEL.abSpoolUpSec,
) {
  const target = Math.max(0, Math.min(2, targetThrottle));
  const ramp = Math.max(0, Number.isFinite(abSpoolUpSec) ? abSpoolUpSec : ADOPTED_AB_PERFORMANCE_MODEL.abSpoolUpSec);
  if (!(target > 1.0) || !(ramp > 1e-6)) return target;
  return 1.0 + (target - 1.0) * Math.min(1.0, Math.max(0.0, tElapsedSec) / ramp);
}

/**
 * Evaluate the adopted AB / continuous-throttle performance model (SPEC §17) at one state.
 * - throttleNorm in [0, 1]: T = T_MIL * throttleNorm^2
 * - throttleNorm in [1, 2]: T = T_MIL + (T_MAX_AB - T_MIL) * (throttleNorm - 1)
 * Defaults to throttleNorm = 2.0 (MAX_AB).
 */
export function evaluateAdoptedAbPerformance(
  state,
  { allowResearchExtrapolation = false, throttleNorm = 2.0 } = {},
) {
  const model = PW229_MODEL_V0_1;
  validatePw229Model(model);
  if (typeof allowResearchExtrapolation !== "boolean"
    || typeof throttleNorm !== "number"
    || !Number.isFinite(throttleNorm)
    || throttleNorm < 0
    || throttleNorm > 2) {
    throw new Pw229Error("INVALID_OPTIONS");
  }
  const r = pw229Reference(state, model.nonFuelMassLb);
  const issues = pw229DomainIssues(model, state);
  if (issues.length && !allowResearchExtrapolation) {
    throw new Pw229Error("OUTSIDE_RESEARCH_DOMAIN", { issues });
  }

  const milMach = Math.min(r.mach, 1.0);
  const milLookup = calculateHffmThrust({
    engineModel: model.engineModel,
    powerSetting: "MIL",
    altitudeMslFt: state.altitudeMslFt,
    mach: milMach,
  });
  if (!milLookup.validation.valid) {
    throw new Pw229Error("THRUST_SOURCE_UNAVAILABLE", { errors: milLookup.validation.errors });
  }
  const abLookup = calculateHffmThrust({
    engineModel: model.engineModel,
    powerSetting: "MAX_AB",
    altitudeMslFt: state.altitudeMslFt,
    mach: r.mach,
  });
  if (!abLookup.validation.valid) {
    throw new Pw229Error("THRUST_SOURCE_UNAVAILABLE", { errors: abLookup.validation.errors });
  }

  const thrustMilN = milLookup.thrustN * model.thrustScale;
  const thrustMaxAbN = abLookup.thrustN * model.thrustScale;
  const thrustN = throttleNorm >= 1
    ? thrustMilN + (thrustMaxAbN - thrustMilN) * (throttleNorm - 1)
    : thrustMilN * throttleNorm * throttleNorm;

  const weights = altitudeAreaWeights(model.drag.altitudeKnotsFt, state.altitudeMslFt);
  const dragAreaM2 = model.drag.areaM2[0] + model.drag.areaM2[1] * r.mach * r.mach
    + weights.reduce((sum, x, i) => sum + x * model.drag.altitudeAreaM2[i], 0);
  const parasiticDragN = r.qPa * dragAreaM2;
  const inducedDragN = model.drag.inducedPerM2 * (state.loadFactorG * r.weightN) ** 2 / r.qPa;
  const dragN = parasiticDragN + inducedDragN;
  const netForceN = thrustN - dragN;
  const specificExcessPowerMps = (netForceN * r.tas) / r.weightN;
  const tasRateMps2 = netForceN / r.massKg - (G * state.verticalSpeedMps) / r.tas;
  const dvdc = ((casToTas(state.casKt + 0.01, state.altitudeMslFt) - casToTas(state.casKt - 0.01, state.altitudeMslFt)) * KT) / 0.02;
  const dvdh = ((casToTas(state.casKt, state.altitudeMslFt + 1) - casToTas(state.casKt, state.altitudeMslFt - 1)) * KT) / 2;
  const casRateKtSec = (tasRateMps2 - (dvdh * state.verticalSpeedMps) / 0.3048) / dvdc;
  if (![dragN, netForceN, casRateKtSec, specificExcessPowerMps].every(Number.isFinite)) {
    throw new Pw229Error("NONFINITE_RESULT");
  }

  const powerSetting = throttleNorm >= 2 - 1e-9
    ? "MAX_AB"
    : throttleNorm > 1 + 1e-9
      ? "AB"
      : throttleNorm >= 1 - 1e-9
        ? "MIL"
        : throttleNorm > 1e-9
          ? "PARTIAL_MIL"
          : "IDLE";

  return {
    ...r,
    thrustN,
    thrustMilN,
    thrustMaxAbN,
    throttleNorm,
    powerSetting,
    dragAreaM2,
    parasiticDragN,
    inducedDragN,
    dragN,
    netForceN,
    specificExcessPowerMps,
    tasRateMps2,
    casRateKtSec,
    loadFactorG: state.loadFactorG,
    outsideDomain: issues.length > 0,
    domainIssues: issues,
    bmsFlightValidated: false,
    status: issues.length ? "FLAGGED_RESEARCH_EXTRAPOLATION" : "BOUNDED_RESEARCH_MODEL",
    warnings: [
      "REFERENCE_ATMOSPHERE",
      "ENGINE_AND_MASS_PREMISE",
      "G_IS_TELEMETRY_PROXY",
      "THRUST_DRAG_NOT_INDEPENDENTLY_IDENTIFIED",
      "AB_CALIBRATED_LOW_ALT_SUBSONIC_LOFT_ONLY",
    ],
  };
}

// Thrust, drag and specific excess power at one state; default MIL preserves PW-229 evaluator contract unchanged.
// Pass { powerSetting: "MAX_AB" } or { throttleNorm } to evaluate the adopted AB model (§17).
export function evaluateAdoptedPerformance(state, options) {
  if (options && (options.powerSetting === "MAX_AB" || options.powerSetting === "AB" || options.throttleNorm !== undefined)) {
    const throttleNorm = options.throttleNorm ?? 2.0;
    return evaluateAdoptedAbPerformance(state, {
      allowResearchExtrapolation: options.allowResearchExtrapolation ?? false,
      throttleNorm,
    });
  }
  return evaluatePw229Performance(PW229_MODEL_V0_1, state, options);
}
