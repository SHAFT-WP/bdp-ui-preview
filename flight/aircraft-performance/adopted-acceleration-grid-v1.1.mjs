import { tasToCas } from "../../common/airspeed/airspeed-v1.1.mjs";
import { standardAtmosphere } from "../../common/atmosphere/standard-atmosphere-v1.1.mjs";
import {
  ADOPTED_AB_PERFORMANCE_MODEL,
  ADOPTED_PERFORMANCE_MODEL,
  ADOPTED_PERFORMANCE_MODEL_V0_1,
  evaluateAdoptedPerformance,
} from "./adopted-performance-model-v1.1.mjs";
import { calculateHffmThrust } from "./work/hffm-thrust-v1.1.mjs";
import { altitudeAreaWeights, pw229Reference } from "./work/pw229-performance-v1.1.mjs";

// Fast (T − D)/m of the adopted performance model for trajectory solvers that call it tens of thousands of times
// (the BDP POP-UP Roll-in inside the Offset solve; owner 2026-10-27, POP-UP step 3b). Exact in the load factor:
// the model's force is T(h, M) − q·CdA(h, M) − k·(n·W)²/q, so (T − D)/m = A(h, V) − B(h, V)·n², with A and B from two
// evaluations (1 G, 2 G) at each node of a (altitude, TAS) grid, bilinear between nodes. The gravity term
// (− g·sin(gamma)) is the caller's. Nodes are built on demand and kept per premises (fuel, AoA).
// The envelope report is not made here: callers check their flown states with the exact model.
export const ADOPTED_ACCELERATION_GRID_V0_1 = Object.freeze({
  id: "adopted-acceleration-grid-v1.1",
  // 2026-11-17: the last cell's nodes are kept between calls (same values, fewer lookups). The version is not
  // raised: results carry it (milPremises.accelerationGrid) and no value changes.
  version: "1.1",
  performanceEntry: `${ADOPTED_PERFORMANCE_MODEL_V0_1.id} ${ADOPTED_PERFORMANCE_MODEL_V0_1.version}`,
  abPerformanceEntry: `${ADOPTED_AB_PERFORMANCE_MODEL.id} ${ADOPTED_AB_PERFORMANCE_MODEL.version}`,
  altitudeStepFt: 50,
  tasStepKt: 1,
});

const KT_TO_FPS = 1.687809857;
const MPS_TO_FPS = 1 / 0.3048;
const grids = new Map();
const thrustGrids = new Map();

export class AccelerationUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "AccelerationUnavailableError";
  }
}

// premises: { fuelKg, aoaDeg }. Returns accelFps2(altitudeMslFt, tasFps, loadFactorG) = (T − D)/m in ft/s² (MIL).
export function adoptedAccelerationGrid({ fuelKg, aoaDeg }) {
  const key = `${fuelKg}|${aoaDeg}`;
  let grid = grids.get(key);
  if (grid) return grid;
  const nodes = new Map();
  const { altitudeStepFt: dh, tasStepKt: dv } = ADOPTED_ACCELERATION_GRID_V0_1;
  const node = (i, j) => {
    const k = i * 100000 + j;
    let value = nodes.get(k);
    if (value) return value;
    const altitudeMslFt = i * dh;
    const tasKt = j * dv;
    const at = (loadFactorG) => {
      let perf;
      try {
        perf = evaluateAdoptedPerformance({ altitudeMslFt, casKt: tasToCas(tasKt, altitudeMslFt), fuelKg, loadFactorG, aoaDeg, verticalSpeedMps: 0 }, { allowResearchExtrapolation: true });
      } catch (error) {
        value = { error: `MIL performance unavailable at ${Math.round(altitudeMslFt)} ft MSL (${error.message})` };
        return null;
      }
      return (perf.netForceN / perf.massKg) * MPS_TO_FPS;
    };
    const a1 = at(1);
    const a2 = a1 === null ? null : at(2);
    if (a1 !== null && a2 !== null) {
      const b = (a1 - a2) / 3;
      value = { a: a1 + b, b };
    }
    nodes.set(k, value);
    return value;
  };
  // The four nodes of the last cell asked for are kept (2026-11-17): a trajectory solver stays in one cell for many calls.
  // Only a cell whose four nodes are all available is kept, so a failing cell is looked up (and fails) every time.
  let cellI = null;
  let cellJ = null;
  let n00 = null;
  let n10 = null;
  let n01 = null;
  let n11 = null;
  grid = (altitudeMslFt, tasFps, loadFactorG) => {
    const x = altitudeMslFt / dh;
    const y = tasFps / KT_TO_FPS / dv;
    const i = Math.floor(x);
    const j = Math.floor(y);
    if (i !== cellI || j !== cellJ) {
      cellI = null;
      n00 = node(i, j);
      n10 = node(i + 1, j);
      n01 = node(i, j + 1);
      n11 = node(i + 1, j + 1);
      const failed = n00.error ? n00 : n10.error ? n10 : n01.error ? n01 : n11.error ? n11 : null;
      if (failed) throw new AccelerationUnavailableError(failed.error);
      cellI = i;
      cellJ = j;
    }
    const fx = x - i;
    const fy = y - j;
    const a = (n00.a * (1 - fx) + n10.a * fx) * (1 - fy) + (n01.a * (1 - fx) + n11.a * fx) * fy;
    const b = (n00.b * (1 - fx) + n10.b * fx) * (1 - fy) + (n01.b * (1 - fx) + n11.b * fx) * fy;
    return a - b * loadFactorG * loadFactorG;
  };
  grids.set(key, grid);
  return grid;
}

// Fast bilinear (altitude, TAS) grid returning exact { aIdle, aMil, aMaxAb, b } in ft/s² (SPEC §17, owner 2027-01-01).
// Thrust tables: HFFM F100-PW-229 MIL & MAX_AB (hffm-thrust-v1.1.mjs, unmodified).
// Drag & mass: adopted PW229_MODEL_V0_1 (A-G premise).
// Throttle interpolation (throttle in [0, 2], JSBSim FGTurbine continuous law):
//   - throttle in [0, 1]: aThrust = aIdle + (aMil - aIdle) * throttle^2
//   - throttle in [1, 2]: aThrust = aMil  + (aMaxAb - aMil) * (throttle - 1)
// Net longitudinal accel (excluding gravity -g*sin(gamma)): aThrust - b * n^2.
export function adoptedThrustAccelerationGrid({ fuelKg, aoaDeg }) {
  const key = `${fuelKg}|${aoaDeg}`;
  let grid = thrustGrids.get(key);
  if (grid) return grid;

  const { altitudeStepFt: dh, tasStepKt: dv } = ADOPTED_ACCELERATION_GRID_V0_1;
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
      if (failed) throw new AccelerationUnavailableError(failed.error);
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

export function accelFromAdoptedThrottle(terms, loadFactorG, throttleNorm) {
  const t = Math.max(0, Math.min(2, throttleNorm));
  const aThrust = t >= 1
    ? terms.aMil + (terms.aMaxAb - terms.aMil) * (t - 1)
    : terms.aIdle + (terms.aMil - terms.aIdle) * t * t;
  return aThrust - terms.b * loadFactorG * loadFactorG;
}
