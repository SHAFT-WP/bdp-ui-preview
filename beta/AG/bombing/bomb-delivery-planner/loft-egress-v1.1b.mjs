import { tasToCas } from "../../../common/airspeed/airspeed-v1.1.mjs";
import { ROLL_IN_MIL_PREMISES } from "./roll-in-v1.1.mjs";
import { getThrustAccelerationGrid } from "./loft-pull-up-v1.1b.mjs";
import { fragmentCylinder, fragmentEnvelopeFactor } from "./sem-fragment-v1.1.mjs";

const G = 32.174;
const KT_TO_FPS = 1.687809857;
const FT_PER_NM = 6076.11549;
const DEG = Math.PI / 180;
const MIN_SAFE_TAS_FPS = 150 * KT_TO_FPS;
const MAX_SAFE_TAS_FPS = 780 * KT_TO_FPS;
const VERTICAL_LIMIT_RAD = 84 * DEG;

export const LOFT_EGRESS_MODEL_V1_1B = Object.freeze({
  id: "bdp-loft-egress-v1.1b",
  version: "1.1b",
  semEnds: Object.freeze(["LEVEL", "CLIMB"]),
  semTurnTypes: Object.freeze(["SLICE", "LEVEL"]),
  directions: Object.freeze(["LEFT", "RIGHT"]),
  sliceSpeedLaw: "MIL_SUSTAINED_TURN (HFFM F100-PW-229 MIL thrust + PW229 drag)",
  defaults: Object.freeze({
    semEnd: "LEVEL",
    semTurnType: "SLICE",
    csemTargetFpaDeg: 30,
    semDelaySec: 1.0,
    semTurnDirection: "LEFT",
    semTurnBankDeg: 120,
    semTurnG: 4,
    semTurnDeg: 150,
    semMinAltitudeAglFt: 500,
    conceptPostSemSec: 3.0,
  }),
  stepSec: 0.05,
});

function interpolateByTime(samples, timeSec, timeKey) {
  if (timeSec <= samples[0][timeKey]) return samples[0];
  const last = samples[samples.length - 1];
  if (timeSec >= last[timeKey]) return last;
  let lo = 0;
  let hi = samples.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid][timeKey] <= timeSec) lo = mid;
    else hi = mid;
  }
  const a = samples[lo];
  const b = samples[hi];
  const span = b[timeKey] - a[timeKey];
  const f = span > 0 ? (timeSec - a[timeKey]) / span : 0;
  return {
    downRangeFt: (a.downRangeFt ?? a.xFt) + ((b.downRangeFt ?? b.xFt) - (a.downRangeFt ?? a.xFt)) * f,
    crossRangeFt: (a.crossRangeFt ?? 0) + ((b.crossRangeFt ?? 0) - (a.crossRangeFt ?? 0)) * f,
    altitudeMslFt: a.altitudeMslFt + (b.altitudeMslFt - a.altitudeMslFt) * f,
    altitudeAglFt: a.altitudeAglFt + (b.altitudeAglFt - a.altitudeAglFt) * f,
  };
}

function getMilGrid() {
  return getThrustAccelerationGrid({
    fuelKg: ROLL_IN_MIL_PREMISES.fuelKg,
    aoaDeg: ROLL_IN_MIL_PREMISES.nominalAoaDeg,
  });
}

function safeMilTerms(grid, altMslFt, tasFps) {
  try {
    return grid.terms(Math.max(0, altMslFt), Math.max(MIN_SAFE_TAS_FPS, Math.min(MAX_SAFE_TAS_FPS, tasFps)));
  } catch {
    return null;
  }
}

/**
 * MIL sustained-speed turn load factor (JSBSim / adopted HFFM F100-PW-229 + PW229 drag):
 * Solves a_MIL(h, V) - b(h, V) * n^2 - g * sin(gamma) = 0 for n, clamped to [minPullG, maxG].
 * - While climbing (gamma > 0): holds minPullG so the nose slices cleanly over the horizon without stalling.
 * - While descending (gamma < 0): gravity feeds energy back in, raising sustained G smoothly up to maxG.
 */
function sustainedMilTurnG(grid, altMslFt, tasFps, fpaRad, maxG) {
  const minPullG = Math.min(maxG, 1.8);
  const terms = safeMilTerms(grid, altMslFt, tasFps);
  if (!terms || !(terms.b > 1e-6)) return maxG;
  const avail = terms.aMil - G * Math.sin(fpaRad);
  const nSust = avail > terms.b ? Math.sqrt(avail / terms.b) : 1.0;
  return Math.max(minPullG, Math.min(maxG, nSust));
}

function milLongitudinalAccel(grid, altMslFt, tasFps, fpaRad, n) {
  const terms = safeMilTerms(grid, altMslFt, tasFps);
  if (!terms) return -G * Math.sin(fpaRad);
  return terms.aMil - terms.b * n * n - G * Math.sin(fpaRad);
}

/**
 * Fly one complete constant-bank 3D Slice SEM maneuver at MIL sustained-speed turn physics:
 *   1. Post-release delay (wings-level, MIL)
 *   2. If diving at release (DTOS early fallback), wings-level pull to FPA = 0°
 *   3. Roll at 1 G to Slice Bank (kept throughout the turn — NO forced level-bank roll-back!)
 *   4. G-onset ramp at Slice Bank
 *   5. Constant-bank Slice Turn hold (MIL sustained-speed G <= semTurnG) + O(N) roll-out solver landing on targetHdgRad
 *   6. Wings-level pitch pull (bank = 0, G = semTurnG) back to FPA = 0° (level-off)
 *
 * When recordTrace === false, runs fast for Slice Bank bisection to hit targetLevelOffAltitudeMslFt.
 */
function flySliceSemManeuver({
  grid,
  startState,
  semDelaySec,
  bankRad,
  semTurnG,
  targetHdgRad,
  rollInRollRateRad,
  rollOutRollRateRad,
  gOnsetRateGSec,
  dt,
  recordTrace,
  carryTargetSecFn = null,
}) {
  const rollInSec = bankRad / rollInRollRateRad;
  const pullSec = Math.max(0, (semTurnG - 1) / gOnsetRateGSec);
  const rollOutSec = bankRad / rollOutRollRateRad;

  const derivative = (s, c) => {
    const v = Math.max(MIN_SAFE_TAS_FPS, s[5]);
    const cosG = Math.max(0.08, Math.cos(s[3]));
    const dx = v * cosG * Math.cos(s[4]);
    const dy = v * cosG * Math.sin(s[4]);
    if (c.levelHold) {
      return [dx, dy, 0, 0, (G * c.n * Math.sin(c.bank)) / v, 0];
    }
    const nEff = c.sustainedMil ? sustainedMilTurnG(grid, s[2], v, s[3], c.n) : c.n;
    const dv = milLongitudinalAccel(grid, s[2], v, s[3], nEff);
    return [
      dx,
      dy,
      v * Math.sin(s[3]),
      (G * (nEff * Math.cos(c.bank) - cosG)) / v,
      (G * nEff * Math.sin(c.bank)) / (v * cosG),
      dv,
    ];
  };

  const rk4 = (s, ctrlFn, tau, h) => {
    const add = (k, a) => [
      s[0] + a * k[0], s[1] + a * k[1], s[2] + a * k[2],
      s[3] + a * k[3], s[4] + a * k[4], Math.max(MIN_SAFE_TAS_FPS, s[5] + a * k[5]),
    ];
    const k1 = derivative(s, ctrlFn(tau, s));
    const s2 = add(k1, h / 2);
    const k2 = derivative(s2, ctrlFn(tau + h / 2, s2));
    const s3 = add(k2, h / 2);
    const k3 = derivative(s3, ctrlFn(tau + h / 2, s3));
    const s4 = add(k3, h);
    const k4 = derivative(s4, ctrlFn(tau + h, s4));
    return [
      s[0] + (h / 6) * (k1[0] + 2 * k2[0] + 2 * k3[0] + k4[0]),
      s[1] + (h / 6) * (k1[1] + 2 * k2[1] + 2 * k3[1] + k4[1]),
      s[2] + (h / 6) * (k1[2] + 2 * k2[2] + 2 * k3[2] + k4[2]),
      Math.max(-VERTICAL_LIMIT_RAD, Math.min(VERTICAL_LIMIT_RAD, s[3] + (h / 6) * (k1[3] + 2 * k2[3] + 2 * k3[3] + k4[3]))),
      s[4] + (h / 6) * (k1[4] + 2 * k2[4] + 2 * k3[4] + k4[4]),
      Math.max(MIN_SAFE_TAS_FPS, s[5] + (h / 6) * (k1[5] + 2 * k2[5] + 2 * k3[5] + k4[5])),
    ];
  };

  let s = startState.slice();
  let t = 0;
  const trace = recordTrace ? [{ t: 0, s: s.slice(), bank: 0, n: Math.cos(s[3]), phase: "release" }] : null;
  const push = (phaseName, time, st, ctrl) => {
    if (!trace) return;
    const nActual = ctrl.sustainedMil ? sustainedMilTurnG(grid, st[2], st[5], st[3], ctrl.n) : ctrl.n;
    trace.push({ t: time, s: st.slice(), bank: ctrl.bank, n: nActual, phase: phaseName });
  };

  const flyDuration = (durationSec, ctrlFn, phaseName, stopFn = null) => {
    let tau = 0;
    while (durationSec - tau > 1e-12) {
      const h = Math.min(dt, durationSec - tau);
      const next = rk4(s, ctrlFn, tau, h);
      if (stopFn && stopFn(s, next)) {
        let a = 0;
        let b = h;
        for (let k = 0; k < 16; k += 1) {
          const m = (a + b) / 2;
          if (stopFn(s, rk4(s, ctrlFn, tau, m))) b = m;
          else a = m;
        }
        const part = (a + b) / 2;
        s = rk4(s, ctrlFn, tau, part);
        t += part;
        tau += part;
        push(phaseName, t, s, ctrlFn(tau, s));
        return true;
      }
      s = next;
      tau += h;
      t += h;
      push(phaseName, t, s, ctrlFn(tau, s));
    }
    return false;
  };

  // Pure rollout simulator (does not mutate outer s/t/trace) for O(N) hold-duration solve
  const rolloutEndHeading = (st) => {
    let cur = st.slice();
    let tau = 0;
    const ctrl = (tt) => ({
      bank: bankRad * Math.max(0, 1 - tt / Math.max(1e-6, rollOutSec)),
      n: semTurnG,
      sustainedMil: true,
    });
    while (rollOutSec - tau > 1e-12) {
      const h = Math.min(dt, rollOutSec - tau);
      cur = rk4(cur, ctrl, tau, h);
      tau += h;
    }
    return cur[4];
  };

  // 1. Post-release delay
  if (semDelaySec > 0) {
    flyDuration(semDelaySec, (_tau, st) => ({ bank: 0, n: Math.cos(st[3]) }), "sem-delay");
  }

  // 2. If released diving (DTOS early ON_PULL fallback), pull wings-level back to FPA 0 first
  if (s[3] < 0) {
    const pullUpStop = (prev, next) => prev[3] < 0 && next[3] >= 0;
    flyDuration(
      pullSec,
      (tau) => ({ bank: 0, n: 1 + (semTurnG - 1) * Math.min(1, tau / Math.max(0.05, pullSec)) }),
      "sem-recover",
      pullUpStop,
    );
    if (s[3] < 0) {
      flyDuration(30, () => ({ bank: 0, n: semTurnG }), "sem-recover", pullUpStop);
    }
    s[3] = 0;
  }

  let headingOvershoot = false;

  if (targetHdgRad > 1e-6) {
    // 3. Roll to Slice Bank (1 G, MIL)
    if (rollInSec > 1e-6) {
      flyDuration(
        rollInSec,
        (tau) => ({ bank: bankRad * Math.min(1, tau / rollInSec), n: 1 }),
        "sem-roll",
      );
    }

    // 4. Pull G onset at Slice Bank (ramping up to MIL sustained G <= semTurnG)
    if (pullSec > 1e-6) {
      flyDuration(
        pullSec,
        (tau, st) => {
          const targetN = sustainedMilTurnG(grid, st[2], st[5], st[3], semTurnG);
          return {
            bank: bankRad,
            n: 1 + (targetN - 1) * Math.min(1, tau / pullSec),
          };
        },
        "sem-pull",
      );
    }

    // 5. Hold constant Slice Bank (MIL sustained-speed turn) until rollout finishes on targetHdgRad
    const holdCtrl = () => ({ bank: bankRad, n: semTurnG, sustainedMil: true });
    if (rolloutEndHeading(s) >= targetHdgRad) {
      headingOvershoot = rolloutEndHeading(s) > targetHdgRad + 1.5 * DEG;
    } else {
      // O(N) forward table of hold states until heading passes targetHdgRad
      const holdStates = [{ tau: 0, st: s.slice() }];
      let cur = s.slice();
      let tau = 0;
      const maxHoldSec = 65;
      while (cur[4] < targetHdgRad && tau < maxHoldSec && cur[2] > -6000) {
        cur = rk4(cur, holdCtrl, tau, dt);
        tau += dt;
        holdStates.push({ tau, st: cur.slice() });
      }
      const stateAtHold = (hSec) => {
        const idx = Math.min(holdStates.length - 1, Math.floor(hSec / dt + 1e-9));
        const rem = hSec - holdStates[idx].tau;
        return rem > 1e-9 ? rk4(holdStates[idx].st, holdCtrl, holdStates[idx].tau, rem) : holdStates[idx].st;
      };
      // Binary search exact hold duration so rollout ends at targetHdgRad
      let lo = 0;
      let hi = holdStates[holdStates.length - 1].tau;
      if (rolloutEndHeading(stateAtHold(hi)) > targetHdgRad) {
        for (let iter = 0; iter < 18; iter += 1) {
          const mid = (lo + hi) / 2;
          if (rolloutEndHeading(stateAtHold(mid)) < targetHdgRad) lo = mid;
          else hi = mid;
        }
      } else {
        lo = hi;
      }
      const holdDurationSec = (lo + hi) / 2;
      if (holdDurationSec > 1e-6) {
        flyDuration(holdDurationSec, holdCtrl, "sem-slice");
      }
    }

    // 6. Roll out linearly from Slice Bank -> 0° keeping MIL sustained G
    if (rollOutSec > 1e-6) {
      flyDuration(
        rollOutSec,
        (tau) => ({
          bank: bankRad * Math.max(0, 1 - tau / rollOutSec),
          n: semTurnG,
          sustainedMil: true,
        }),
        "sem-rollout",
      );
    }
  }

  // 7. Wings-level pitch recovery to FPA = 0° ("헤딩 180도가 맞아지면 다시 피치를 당겨서 고도를 맞추는 거임")
  if (s[3] < -0.05 * DEG) {
    const levelStop = (prev, next) => prev[3] < 0 && next[3] >= 0;
    flyDuration(30, () => ({ bank: 0, n: semTurnG }), "sem-level-off", levelStop);
    s[3] = 0;
  } else if (s[3] > 0.05 * DEG) {
    const levelStop = (prev, next) => prev[3] > 0 && next[3] <= 0;
    flyDuration(25, () => ({ bank: 0, n: 0.4 }), "sem-level-off", levelStop);
    s[3] = 0;
  } else {
    s[3] = 0;
  }

  const levelOffState = {
    timeSec: t,
    altitudeMslFt: s[2],
    headingChangeDeg: s[4] / DEG,
    tasKt: s[5] / KT_TO_FPS,
  };
  const semEndIndex = trace ? trace.length - 1 : 0;
  const semEndTimeSec = t;

  // 8. Straight level carry (Concept +3 s and deconfliction horizon)
  if (recordTrace && carryTargetSecFn) {
    const carryTarget = carryTargetSecFn(semEndTimeSec);
    if (carryTarget > t) {
      flyDuration(carryTarget - t, () => ({ bank: 0, n: 1, levelHold: true }), "sem-level-carry");
    }
  }

  return {
    trace,
    levelOffState,
    headingOvershoot,
    semEndIndex,
    semEndTimeSec,
    endState: s,
  };
}

/**
 * Post-release LOFT / DTOS SEM egress:
 * - semEnd = "LEVEL" (default):
 *   - semTurnType = "SLICE" (default): true constant-bank 3D Slice Turn at MIL sustained-speed G ->
 *     roll out on target heading (180°) -> wings-level pull to FPA 0° (auto-solves Slice Bank to hit
 *     targetLevelOffAltitudeMslFt such as Initial Altitude in Loft when autoSolveSliceBank is active).
 *   - semTurnType = "LEVEL": delay -> pitch wings-level to FPA 0° -> level turn (bank AUTO) -> roll-out -> carry.
 * - semEnd = "CLIMB" (CSEM):
 *   - delay -> wings-level pitch/pull to csemTargetFpaDeg -> straight climb carry (concept ends +3 s after target FPA).
 *
 * Frame origin: Release point (downRangeFt along attack heading, crossRangeFt + = right).
 */
export function integrateLoftEgress({
  releaseAltitudeMslFt,
  releaseTasKt,
  releaseFpaDeg,
  targetElevationMslFt,
  bombRangeFt,
  bombTofSec,
  fragmentTimeSec,
  semEnd = LOFT_EGRESS_MODEL_V1_1B.defaults.semEnd,
  semTurnType = LOFT_EGRESS_MODEL_V1_1B.defaults.semTurnType,
  csemTargetFpaDeg = LOFT_EGRESS_MODEL_V1_1B.defaults.csemTargetFpaDeg,
  semDelaySec = LOFT_EGRESS_MODEL_V1_1B.defaults.semDelaySec,
  semTurnDirection = LOFT_EGRESS_MODEL_V1_1B.defaults.semTurnDirection,
  semTurnBankDeg = null,
  semTurnG = LOFT_EGRESS_MODEL_V1_1B.defaults.semTurnG,
  semTurnDeg = LOFT_EGRESS_MODEL_V1_1B.defaults.semTurnDeg,
  semMinAltitudeAglFt = LOFT_EGRESS_MODEL_V1_1B.defaults.semMinAltitudeAglFt,
  targetLevelOffAltitudeMslFt = null,
  autoSolveSliceBank = null,
  rollInRollRateDegSec = 60,
  rollOutRollRateDegSec = 55,
  gOnsetRateGSec = 2,
  windAlongFps = 0,
  windCrossFps = 0,
  carryPastTurnEnd = true,
}) {
  const dirSign = semTurnDirection === "LEFT" ? -1 : 1;
  const levelBankRad = Math.acos(1 / semTurnG);
  const targetHdgRad = semTurnDeg * DEG;
  const rollInRate = rollInRollRateDegSec * DEG;
  const rollOutRate = rollOutRollRateDegSec * DEG;
  const pullSec = (semTurnG - 1) / gOnsetRateGSec;
  const dt = LOFT_EGRESS_MODEL_V1_1B.stepSec;
  const minEndTime = Math.max(bombTofSec + fragmentTimeSec, bombTofSec + 5);
  const minFloorMsl = targetElevationMslFt + semMinAltitudeAglFt;
  const grid = getMilGrid();

  const startState = [0, 0, releaseAltitudeMslFt, releaseFpaDeg * DEG, 0, releaseTasKt * KT_TO_FPS];
  const carryTargetSecFn = (endSec) => Math.max(
    endSec + LOFT_EGRESS_MODEL_V1_1B.defaults.conceptPostSemSec,
    carryPastTurnEnd ? minEndTime : 0,
  );

  let trace;
  let levelOffState = null;
  let headingOvershoot = false;
  let semEndIndex;
  let semEndTimeSec;
  let flownSliceBankDeg = Number.isFinite(semTurnBankDeg) ? semTurnBankDeg : LOFT_EGRESS_MODEL_V1_1B.defaults.semTurnBankDeg;
  let sliceBankMode = "MANUAL";

  if (semEnd === "LEVEL" && semTurnType === "SLICE") {
    const shouldAutoSolve = autoSolveSliceBank !== null
      ? Boolean(autoSolveSliceBank)
      : (semTurnBankDeg === null || semTurnBankDeg === undefined) && Number.isFinite(targetLevelOffAltitudeMslFt);

    if (shouldAutoSolve && targetHdgRad > 1e-6 && Number.isFinite(targetLevelOffAltitudeMslFt)) {
      sliceBankMode = "AUTO_TARGET_ALT";
      const goalAltMsl = Math.max(minFloorMsl, targetLevelOffAltitudeMslFt);
      const loBank = Math.max(76, levelBankRad / DEG + 1);
      const hiBank = 142;
      const evalBank = (bDeg) => flySliceSemManeuver({
        grid,
        startState,
        semDelaySec,
        bankRad: bDeg * DEG,
        semTurnG,
        targetHdgRad,
        rollInRollRateRad: rollInRate,
        rollOutRollRateRad: rollOutRate,
        gOnsetRateGSec,
        dt: 0.15,
        recordTrace: false,
      }).levelOffState.altitudeMslFt;

      const altLo = evalBank(loBank);
      const altHi = evalBank(hiBank);
      if (altLo <= goalAltMsl) {
        flownSliceBankDeg = loBank;
      } else if (altHi >= goalAltMsl) {
        flownSliceBankDeg = hiBank;
      } else {
        let lo = loBank;
        let hi = hiBank;
        for (let iter = 0; iter < 13; iter += 1) {
          const mid = (lo + hi) / 2;
          if (evalBank(mid) > goalAltMsl) lo = mid;
          else hi = mid;
        }
        flownSliceBankDeg = (lo + hi) / 2;
      }
    }

    const res = flySliceSemManeuver({
      grid,
      startState,
      semDelaySec,
      bankRad: flownSliceBankDeg * DEG,
      semTurnG,
      targetHdgRad,
      rollInRollRateRad: rollInRate,
      rollOutRollRateRad: rollOutRate,
      gOnsetRateGSec,
      dt,
      recordTrace: true,
      carryTargetSecFn,
    });
    trace = res.trace;
    levelOffState = res.levelOffState;
    headingOvershoot = res.headingOvershoot;
    semEndIndex = res.semEndIndex;
    semEndTimeSec = res.semEndTimeSec;
  } else {
    // CSEM or LEVEL turn
    const derivative = (s, c) => {
      const v = Math.max(MIN_SAFE_TAS_FPS, s[5]);
      const cosG = Math.max(0.08, Math.cos(s[3]));
      const dx = v * cosG * Math.cos(s[4]);
      const dy = v * cosG * Math.sin(s[4]);
      if (c.levelHold) {
        return [dx, dy, 0, 0, (G * c.n * Math.sin(c.bank)) / v, 0];
      }
      if (c.climbHold) {
        return [dx, dy, v * Math.sin(s[3]), 0, 0, 0];
      }
      return [
        dx,
        dy,
        v * Math.sin(s[3]),
        (G * (c.n * Math.cos(c.bank) - cosG)) / v,
        (G * c.n * Math.sin(c.bank)) / (v * cosG),
        milLongitudinalAccel(grid, s[2], v, s[3], c.n),
      ];
    };

    const rk4 = (s, ctrlFn, tau, h) => {
      const add = (k, a) => [
        s[0] + a * k[0], s[1] + a * k[1], s[2] + a * k[2],
        s[3] + a * k[3], s[4] + a * k[4], Math.max(MIN_SAFE_TAS_FPS, s[5] + a * k[5]),
      ];
      const k1 = derivative(s, ctrlFn(tau));
      const k2 = derivative(add(k1, h / 2), ctrlFn(tau + h / 2));
      const k3 = derivative(add(k2, h / 2), ctrlFn(tau + h / 2));
      const k4 = derivative(add(k3, h), ctrlFn(tau + h));
      return [
        s[0] + (h / 6) * (k1[0] + 2 * k2[0] + 2 * k3[0] + k4[0]),
        s[1] + (h / 6) * (k1[1] + 2 * k2[1] + 2 * k3[1] + k4[1]),
        s[2] + (h / 6) * (k1[2] + 2 * k2[2] + 2 * k3[2] + k4[2]),
        s[3] + (h / 6) * (k1[3] + 2 * k2[3] + 2 * k3[3] + k4[3]),
        s[4] + (h / 6) * (k1[4] + 2 * k2[4] + 2 * k3[4] + k4[4]),
        Math.max(MIN_SAFE_TAS_FPS, s[5] + (h / 6) * (k1[5] + 2 * k2[5] + 2 * k3[5] + k4[5])),
      ];
    };

    let s = startState.slice();
    let t = 0;
    trace = [{ t: 0, s: s.slice(), bank: 0, n: Math.cos(s[3]), phase: "release" }];
    const push = (phaseName, time, st, ctrl) => {
      trace.push({ t: time, s: st.slice(), bank: ctrl.bank, n: ctrl.n, phase: phaseName });
    };

    const flyDuration = (durationSec, ctrlFn, phaseName, stopFn = null) => {
      let tau = 0;
      while (durationSec - tau > 1e-12) {
        const h = Math.min(dt, durationSec - tau);
        const next = rk4(s, ctrlFn, tau, h);
        if (stopFn && stopFn(s, next)) {
          let a = 0;
          let b = h;
          for (let k = 0; k < 18; k += 1) {
            const m = (a + b) / 2;
            if (stopFn(s, rk4(s, ctrlFn, tau, m))) b = m;
            else a = m;
          }
          const part = (a + b) / 2;
          s = rk4(s, ctrlFn, tau, part);
          t += part;
          tau += part;
          push(phaseName, t, s, ctrlFn(tau));
          return true;
        }
        s = next;
        tau += h;
        t += h;
        push(phaseName, t, s, ctrlFn(tau));
      }
      return false;
    };

    if (semDelaySec > 0) {
      flyDuration(semDelaySec, () => ({ bank: 0, n: Math.cos(s[3]), levelHold: false }), "sem-delay");
    }

    if (semEnd === "CLIMB") {
      // CSEM: wings-level pitch/pull to csemTargetFpaDeg, then straight climb carry
      const targetFpaRad = csemTargetFpaDeg * DEG;
      if (s[3] < targetFpaRad - 0.25 * DEG) {
        const climbStop = (prev, next) => prev[3] < targetFpaRad && next[3] >= targetFpaRad;
        const reached = flyDuration(
          pullSec,
          (tau) => ({ bank: 0, n: Math.cos(s[3]) + (semTurnG - Math.cos(s[3])) * Math.min(1, tau / Math.max(0.05, pullSec)), levelHold: false }),
          "sem-csem-pull",
          climbStop,
        );
        if (!reached && s[3] < targetFpaRad) {
          flyDuration(30, () => ({ bank: 0, n: semTurnG, levelHold: false }), "sem-csem-pull", climbStop);
        }
      } else if (s[3] > targetFpaRad + 0.25 * DEG) {
        const pushStop = (prev, next) => prev[3] > targetFpaRad && next[3] <= targetFpaRad;
        flyDuration(20, () => ({ bank: 0, n: 0.4, levelHold: false }), "sem-csem-relax", pushStop);
      }
      s = [s[0], s[1], s[2], targetFpaRad, s[4], s[5]];
      push("sem-csem-target", t, s, { bank: 0, n: Math.cos(targetFpaRad), climbHold: true });
      semEndIndex = trace.length - 1;
      semEndTimeSec = t;
      const csemCarryTarget = carryTargetSecFn(t);
      if (csemCarryTarget > t) {
        flyDuration(csemCarryTarget - t, () => ({ bank: 0, n: Math.cos(targetFpaRad), climbHold: true }), "sem-climb-carry");
      }
    } else {
      // LEVEL turn SEM (bank AUTO = acos(1/G))
      flownSliceBankDeg = levelBankRad / DEG;
      sliceBankMode = "LEVEL_AUTO";
      if (s[3] < 0) {
        const pullUpStop = (prev, next) => prev[3] < 0 && next[3] >= 0;
        flyDuration(pullSec, (tau) => ({ bank: 0, n: 1 + (semTurnG - 1) * Math.min(1, tau / Math.max(0.05, pullSec)), levelHold: false }), "sem-recover", pullUpStop);
        if (s[3] < 0) flyDuration(30, () => ({ bank: 0, n: semTurnG, levelHold: false }), "sem-recover", pullUpStop);
        s = [s[0], s[1], s[2], 0, s[4], s[5]];
      } else if (s[3] > 1e-6) {
        const levelStop = (prev, next) => prev[3] > 0 && next[3] <= 0;
        flyDuration(25, () => ({ bank: 0, n: 0.4, levelHold: false }), "sem-level-off", levelStop);
        s = [s[0], s[1], s[2], 0, s[4], s[5]];
      }
      levelOffState = { timeSec: t, altitudeMslFt: s[2], headingChangeDeg: s[4] / DEG, tasKt: s[5] / KT_TO_FPS };
      if (targetHdgRad > 1e-6) {
        const lvlRollSec = levelBankRad / rollInRate;
        flyDuration(lvlRollSec, (tau) => ({ bank: levelBankRad * Math.min(1, tau / lvlRollSec), n: 1, levelHold: true }), "sem-roll");
        flyDuration(pullSec, (tau) => ({ bank: levelBankRad, n: 1 + (semTurnG - 1) * Math.min(1, tau / Math.max(0.05, pullSec)), levelHold: true }), "sem-pull");
        const rollOutSec = levelBankRad / rollOutRate;
        const estRollOutHdg = 0.5 * ((G * semTurnG * Math.sin(levelBankRad)) / Math.max(MIN_SAFE_TAS_FPS, s[5])) * rollOutSec;
        if (s[4] + estRollOutHdg < targetHdgRad) {
          const rem = targetHdgRad - s[4] - estRollOutHdg;
          const turnRate = (G * Math.sqrt(Math.max(0.01, semTurnG * semTurnG - 1))) / Math.max(MIN_SAFE_TAS_FPS, s[5]);
          const holdTurnSec = Math.max(0, rem / turnRate);
          if (holdTurnSec > 1e-6) {
            flyDuration(holdTurnSec, () => ({ bank: levelBankRad, n: semTurnG, levelHold: true }), "sem-level-turn");
          }
        } else {
          headingOvershoot = s[4] > targetHdgRad + 1 * DEG;
        }
        if (rollOutSec > 1e-6) {
          flyDuration(
            rollOutSec,
            (tau) => {
              const frac = Math.min(1, tau / rollOutSec);
              return { bank: levelBankRad * (1 - frac), n: semTurnG + (1 - semTurnG) * frac, levelHold: true };
            },
            "sem-rollout",
          );
        }
      }
      semEndIndex = trace.length - 1;
      semEndTimeSec = t;
      const levelCarryTarget = carryTargetSecFn(t);
      if (levelCarryTarget > t) {
        flyDuration(levelCarryTarget - t, () => ({ bank: 0, n: 1, levelHold: true }), "sem-level-carry");
      }
    }
  }

  const samples = trace.map((entry) => {
    const downRangeFt = entry.s[0] + windAlongFps * entry.t;
    const crossRangeFt = (dirSign * entry.s[1] + windCrossFps * entry.t) || 0;
    const altMslFt = entry.s[2];
    const tasKt = entry.s[5] / KT_TO_FPS;
    return {
      timeSec: entry.t,
      downRangeFt,
      downRangeNm: downRangeFt / FT_PER_NM,
      crossRangeFt,
      crossRangeNm: crossRangeFt / FT_PER_NM,
      altitudeMslFt: altMslFt,
      altitudeAglFt: altMslFt - targetElevationMslFt,
      fpaDeg: entry.s[3] / DEG,
      headingChangeDeg: (dirSign * (entry.s[4] / DEG)) || 0,
      bankDeg: (dirSign * (entry.bank / DEG)) || 0,
      loadFactorG: entry.n,
      tasKt,
      casKt: tasToCas(tasKt, Math.max(0, altMslFt)),
      phase: entry.phase,
    };
  });

  const semEndSample = samples[semEndIndex];
  const semEndTargetRangeFt = Math.hypot(bombRangeFt - semEndSample.downRangeFt, semEndSample.crossRangeFt);

  let aircraftApex = samples[0];
  let minAltitudeSample = samples[0];
  let closestTargetDistFt = Infinity;
  let closestTargetSample = samples[0];
  let minTargetRangeSlantFt = Infinity;
  let minTargetRangeSample = samples[0];
  for (let i = 0; i <= semEndIndex; i += 1) {
    const pt = samples[i];
    if (pt.altitudeMslFt > aircraftApex.altitudeMslFt) aircraftApex = pt;
    if (pt.altitudeMslFt < minAltitudeSample.altitudeMslFt) minAltitudeSample = pt;
    const dTarget = Math.hypot(bombRangeFt - pt.downRangeFt, pt.crossRangeFt);
    const dSlant = Math.hypot(dTarget, pt.altitudeAglFt);
    if (dTarget < closestTargetDistFt) {
      closestTargetDistFt = dTarget;
      closestTargetSample = pt;
    }
    if (dSlant < minTargetRangeSlantFt) {
      minTargetRangeSlantFt = dSlant;
      minTargetRangeSample = pt;
    }
  }
  for (let i = semEndIndex + 1; i < samples.length; i += 1) {
    const pt = samples[i];
    if (pt.altitudeMslFt < minAltitudeSample.altitudeMslFt) minAltitudeSample = pt;
    const dTarget = Math.hypot(bombRangeFt - pt.downRangeFt, pt.crossRangeFt);
    const dSlant = Math.hypot(dTarget, pt.altitudeAglFt);
    if (dTarget < closestTargetDistFt) {
      closestTargetDistFt = dTarget;
      closestTargetSample = pt;
    }
    if (dSlant < minTargetRangeSlantFt) {
      minTargetRangeSlantFt = dSlant;
      minTargetRangeSample = pt;
    }
  }

  const conceptSemEndTimeSec = semEndTimeSec + LOFT_EGRESS_MODEL_V1_1B.defaults.conceptPostSemSec;
  if (semEnd === "CLIMB") {
    for (let i = semEndIndex + 1; i < samples.length; i += 1) {
      const pt = samples[i];
      if (pt.timeSec <= conceptSemEndTimeSec + 1e-6 && pt.altitudeMslFt > aircraftApex.altitudeMslFt) {
        aircraftApex = pt;
      }
    }
  }

  const warnings = [];
  if (semEnd !== "CLIMB" && semTurnDeg >= 175 && semTurnDeg <= 185) {
    warnings.push("EXACT_180_REVERSAL_WARNING");
  }
  if (headingOvershoot) {
    warnings.push("EGRESS_HEADING_OVERSHOOT");
  }
  if (minAltitudeSample.altitudeMslFt < minFloorMsl - 15) {
    warnings.push("BELOW_EGRESS_MIN_ALTITUDE");
  }

  return {
    model: { ...LOFT_EGRESS_MODEL_V1_1B },
    semEndMode: semEnd,
    semTurnType,
    csemTargetFpaDeg: semEnd === "CLIMB" ? csemTargetFpaDeg : null,
    direction: semTurnDirection,
    semDelaySec,
    bankDeg: flownSliceBankDeg,
    sliceBankMode,
    targetLevelOffAltitudeMslFt: sliceBankMode === "AUTO_TARGET_ALT" ? Math.max(minFloorMsl, targetLevelOffAltitudeMslFt) : null,
    loadFactorG: semTurnG,
    requestedHeadingChangeDeg: semEnd === "CLIMB" ? 0 : semTurnDeg,
    flownHeadingChangeDeg: semEndSample.headingChangeDeg,
    levelOff: levelOffState,
    conceptSemEndTimeSec,
    semEnd: {
      timeSec: semEndTimeSec,
      conceptEndTimeSec: conceptSemEndTimeSec,
      downRangeNm: semEndSample.downRangeNm,
      crossRangeNm: semEndSample.crossRangeNm,
      altitudeMslFt: semEndSample.altitudeMslFt,
      altitudeAglFt: semEndSample.altitudeAglFt,
      headingChangeDeg: semEndSample.headingChangeDeg,
      targetRangeFt: semEndTargetRangeFt,
      targetRangeNm: semEndTargetRangeFt / FT_PER_NM,
      casKt: semEndSample.casKt,
    },
    semEndTargetRangeFt,
    semEndTargetRangeNm: semEndTargetRangeFt / FT_PER_NM,
    closestApproachToTargetFt: closestTargetDistFt,
    closestApproachToTargetNm: closestTargetDistFt / FT_PER_NM,
    closestApproachAtTimeSec: closestTargetSample.timeSec,
    minTargetRangeSlantFt,
    minTargetRangeSlantNm: minTargetRangeSlantFt / FT_PER_NM,
    minTargetRangeAtTimeSec: minTargetRangeSample.timeSec,
    minTargetRangeAltitudeMslFt: minTargetRangeSample.altitudeMslFt,
    aircraftApex: {
      timeSec: aircraftApex.timeSec,
      altitudeMslFt: aircraftApex.altitudeMslFt,
      altitudeAglFt: aircraftApex.altitudeAglFt,
      downRangeNm: aircraftApex.downRangeNm,
      crossRangeNm: aircraftApex.crossRangeNm,
    },
    minAltitudeMslFt: minAltitudeSample.altitudeMslFt,
    minAltitudeAglFt: minAltitudeSample.altitudeAglFt,
    warnings,
    samples,
  };
}

export function evaluateLoftDeconfliction({ egress, bomb, weapon, targetElevationMslFt, fragmentHeightMarginPercent = 10 }) {
  const cylinder = fragmentCylinder({
    weapon,
    targetElevationMslFt,
    fragmentHeightMarginPercent,
  });

  // 1. Aircraft vs Bomb 3D separation during TOF after turn start (>= 2.0 s post-release; BEM §5.19.7.4)
  const turnStartSample = egress.samples.find((s) => Math.abs(s.headingChangeDeg) >= 15);
  const checkStartSec = Math.max(2.0, Math.min(bomb.bombTofSec, turnStartSample ? turnStartSample.timeSec : egress.semDelaySec + 2.0));
  let minSepFt = Infinity;
  let minSepTimeSec = null;
  let minLateralSepFt = Infinity;
  for (let t = checkStartSec; t <= bomb.bombTofSec + 1e-9; t += 0.1) {
    const tc = Math.min(t, bomb.bombTofSec);
    const ac = interpolateByTime(egress.samples, tc, "timeSec");
    const bm = interpolateByTime(bomb.samples, tc, "t");
    const lat = Math.hypot(ac.downRangeFt - bm.downRangeFt, ac.crossRangeFt - bm.crossRangeFt);
    const d3 = Math.hypot(lat, ac.altitudeMslFt - bm.altitudeMslFt);
    if (d3 < minSepFt) {
      minSepFt = d3;
      minSepTimeSec = tc;
      minLateralSepFt = lat;
    }
  }

  // 2. Fragment cylinder clearance from impact to impact + fragmentTimeSec
  const impactX = bomb.impact.xFt;
  const impactY = bomb.impact.crossDriftFt;
  let minClearanceFt = Infinity;
  let minClearanceAtSec = bomb.bombTofSec;
  let clearanceAxis = "RADIUS";
  for (let tau = 0; tau <= cylinder.timeSec + 1e-9; tau += 0.1) {
    const t = bomb.bombTofSec + Math.min(tau, cylinder.timeSec);
    const ac = interpolateByTime(egress.samples, t, "timeSec");
    const factor = fragmentEnvelopeFactor(tau, cylinder.timeSec);
    const r = cylinder.radiusFt * factor;
    const h = cylinder.heightAglFt * factor;
    const dist = Math.hypot(ac.downRangeFt - impactX, ac.crossRangeFt - impactY);
    const radialMargin = dist - r;
    const heightMargin = ac.altitudeAglFt - h;
    const clearance = Math.max(radialMargin, heightMargin);
    if (clearance < minClearanceFt) {
      minClearanceFt = clearance;
      minClearanceAtSec = t;
      clearanceAxis = radialMargin >= heightMargin ? "RADIUS" : "HEIGHT";
    }
  }

  return {
    cylinder,
    aircraftBombSeparation: {
      checkStartSec,
      minSeparationFt: Number.isFinite(minSepFt) ? minSepFt : null,
      minLateralSeparationFt: Number.isFinite(minLateralSepFt) ? minLateralSepFt : null,
      atTimeSec: minSepTimeSec,
    },
    fragmentCheck: {
      clear: minClearanceFt >= 0,
      minClearanceFt,
      atTimeSec: minClearanceAtSec,
      afterImpactSec: minClearanceAtSec - bomb.bombTofSec,
      clearanceAxis,
    },
  };
}
