import { tasToCas } from "../../../common/airspeed/airspeed-v1.1.mjs";
import { fragmentCylinder, fragmentEnvelopeFactor } from "./sem-fragment-v1.1.mjs";

const G = 32.174;
const KT_TO_FPS = 1.687809857;
const FT_PER_NM = 6076.11549;
const DEG = Math.PI / 180;

export const LOFT_EGRESS_MODEL_V1_1B = Object.freeze({
  id: "bdp-loft-egress-v1.1b",
  version: "1.1b",
  semEnds: Object.freeze(["LEVEL", "CLIMB"]),
  semTurnTypes: Object.freeze(["SLICE", "LEVEL"]),
  directions: Object.freeze(["LEFT", "RIGHT"]),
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

/**
 * Post-release LOFT / DTOS SEM egress:
 * - semEnd = "LEVEL" (default):
 *   - semTurnType = "SLICE" (default): delay -> slice-back through horizon -> level turn -> roll-out -> carry
 *   - semTurnType = "LEVEL": delay -> pitch smoothly to FPA 0° -> level turn (bank AUTO) -> roll-out -> carry
 * - semEnd = "CLIMB" (CSEM):
 *   - delay -> wings-level pitch/pull to csemTargetFpaDeg -> straight climb carry (concept ends +3 s after target FPA)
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
  semTurnBankDeg = LOFT_EGRESS_MODEL_V1_1B.defaults.semTurnBankDeg,
  semTurnG = LOFT_EGRESS_MODEL_V1_1B.defaults.semTurnG,
  semTurnDeg = LOFT_EGRESS_MODEL_V1_1B.defaults.semTurnDeg,
  semMinAltitudeAglFt = LOFT_EGRESS_MODEL_V1_1B.defaults.semMinAltitudeAglFt,
  rollInRollRateDegSec = 60,
  rollOutRollRateDegSec = 55,
  gOnsetRateGSec = 2,
  windAlongFps = 0,
  windCrossFps = 0,
  carryPastTurnEnd = true,
}) {
  const dirSign = semTurnDirection === "LEFT" ? -1 : 1;
  const bankRad = semTurnBankDeg * DEG;
  const levelBankRad = Math.acos(1 / semTurnG);
  const targetHdgRad = semTurnDeg * DEG;
  const rollInSec = bankRad / (rollInRollRateDegSec * DEG);
  const pullSec = (semTurnG - 1) / gOnsetRateGSec;
  const rollOutRate = rollOutRollRateDegSec * DEG;
  const dt = LOFT_EGRESS_MODEL_V1_1B.stepSec;
  const minEndTime = Math.max(bombTofSec + fragmentTimeSec, bombTofSec + 5);
  const minFloorMsl = targetElevationMslFt + semMinAltitudeAglFt;

  const derivative = (s, c) => {
    const v = Math.max(120 * KT_TO_FPS, s[5]);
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
      -G * Math.sin(s[3]),
    ];
  };

  const rk4 = (s, ctrlFn, tau, h) => {
    const add = (k, a) => [
      s[0] + a * k[0], s[1] + a * k[1], s[2] + a * k[2],
      s[3] + a * k[3], s[4] + a * k[4], s[5] + a * k[5],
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
      s[5] + (h / 6) * (k1[5] + 2 * k2[5] + 2 * k3[5] + k4[5]),
    ];
  };

  let s = [0, 0, releaseAltitudeMslFt, releaseFpaDeg * DEG, 0, releaseTasKt * KT_TO_FPS];
  let t = 0;
  const trace = [{ t: 0, s, bank: 0, n: Math.cos(s[3]), phase: "release" }];
  const push = (phaseName, time, st, ctrl) => {
    trace.push({ t: time, s: st, bank: ctrl.bank, n: ctrl.n, phase: phaseName });
  };

  const flyDuration = (durationSec, ctrlFn, phaseName, stopFn = null) => {
    let tau = 0;
    while (durationSec - tau > 1e-12) {
      const h = Math.min(dt, durationSec - tau);
      const next = rk4(s, ctrlFn, tau, h);
      if (stopFn && stopFn(s, next)) {
        let a = 0;
        let b = h;
        for (let k = 0; k < 20; k += 1) {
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

  // 1. Post-release delay
  if (semDelaySec > 0) {
    flyDuration(semDelaySec, () => ({ bank: 0, n: Math.cos(s[3]), levelHold: false }), "sem-delay");
  }

  let levelOffState = null;
  let headingOvershoot = false;
  let semEndIndex;
  let semEndTimeSec;

  if (semEnd === "CLIMB") {
    // CSEM: pitch/pull wings-level to csemTargetFpaDeg, then straight climb carry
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

    // Straight climb for Concept (+3 s) and beyond to minEndTime for deconfliction
    const csemCarryTarget = Math.max(t + LOFT_EGRESS_MODEL_V1_1B.defaults.conceptPostSemSec, carryPastTurnEnd ? minEndTime : 0);
    if (csemCarryTarget > t) {
      flyDuration(csemCarryTarget - t, () => ({ bank: 0, n: Math.cos(targetFpaRad), climbHold: true }), "sem-climb-carry");
    }
  } else {
    // LEVEL SEM (SLICE default or LEVEL turn)
    // 2. If released diving (DTOS early ON_PULL fallback), pull wings-level back to FPA 0 first
    if (s[3] < 0) {
      const pullUpStop = (prev, next) => prev[3] < 0 && next[3] >= 0;
      flyDuration(
        pullSec,
        (tau) => ({ bank: 0, n: 1 + (semTurnG - 1) * Math.min(1, tau / pullSec), levelHold: false }),
        "sem-recover",
        pullUpStop,
      );
      if (s[3] < 0) {
        flyDuration(30, () => ({ bank: 0, n: semTurnG, levelHold: false }), "sem-recover", pullUpStop);
      }
      s = [s[0], s[1], s[2], 0, s[4], s[5]];
    }

    // 3. Slice-back to horizon (FPA <= 0) when climbing at release (or push to level for LEVEL turn)
    if (s[3] > 1e-6 && semTurnType === "SLICE") {
      const levelStop = (prev, next) => prev[3] > 0 && next[3] <= 0;
      let reachedLevel = flyDuration(
        rollInSec,
        (tau) => ({ bank: bankRad * Math.min(1, tau / rollInSec), n: 1, levelHold: false }),
        "sem-roll",
        levelStop,
      );
      if (!reachedLevel) {
        reachedLevel = flyDuration(
          pullSec,
          (tau) => ({ bank: bankRad, n: 1 + (semTurnG - 1) * Math.min(1, tau / pullSec), levelHold: false }),
          "sem-pull",
          levelStop,
        );
      }
      if (!reachedLevel) {
        flyDuration(60, () => ({ bank: bankRad, n: semTurnG, levelHold: false }), "sem-slice", levelStop);
      }
      s = [s[0], s[1], s[2], 0, s[4], s[5]];
      levelOffState = { timeSec: t, altitudeMslFt: s[2], headingChangeDeg: s[4] / DEG, tasKt: s[5] / KT_TO_FPS };
    } else {
      if (s[3] > 1e-6) {
        // LEVEL turn mode: gently pitch to horizon wings-level first
        const levelStop = (prev, next) => prev[3] > 0 && next[3] <= 0;
        flyDuration(25, () => ({ bank: 0, n: 0.4, levelHold: false }), "sem-level-off", levelStop);
        s = [s[0], s[1], s[2], 0, s[4], s[5]];
      }
      if (targetHdgRad > 1e-6) {
        const lvlRollSec = levelBankRad / (rollInRollRateDegSec * DEG);
        flyDuration(lvlRollSec, (tau) => ({ bank: levelBankRad * Math.min(1, tau / lvlRollSec), n: 1, levelHold: true }), "sem-roll");
        flyDuration(pullSec, (tau) => ({ bank: levelBankRad, n: 1 + (semTurnG - 1) * Math.min(1, tau / pullSec), levelHold: true }), "sem-pull");
      }
      levelOffState = { timeSec: t, altitudeMslFt: s[2], headingChangeDeg: s[4] / DEG, tasKt: s[5] / KT_TO_FPS };
    }

    // 4. Level turn to targetHdgRad then roll out to wings level (SEM End)
    if (targetHdgRad > 1e-6) {
      const bankAtLevel = trace[trace.length - 1].bank;
      const rollOutSec = levelBankRad / rollOutRate;
      const estRollOutHdg = 0.5 * ((G * semTurnG * Math.sin(levelBankRad)) / Math.max(120 * KT_TO_FPS, s[5])) * rollOutSec;
      const toLevelBankSec = Math.abs(levelBankRad - bankAtLevel) / rollOutRate;

      if (s[4] + estRollOutHdg < targetHdgRad) {
        if (toLevelBankSec > 1e-6) {
          flyDuration(
            toLevelBankSec,
            (tau) => ({
              bank: bankAtLevel + (levelBankRad - bankAtLevel) * Math.min(1, tau / toLevelBankSec),
              n: semTurnG,
              levelHold: true,
            }),
            "sem-level-turn",
            (_prev, next) => next[4] + estRollOutHdg >= targetHdgRad,
          );
        }
        if (s[4] + estRollOutHdg < targetHdgRad) {
          const rem = targetHdgRad - s[4] - estRollOutHdg;
          const turnRate = (G * Math.sqrt(Math.max(0.01, semTurnG * semTurnG - 1))) / Math.max(120 * KT_TO_FPS, s[5]);
          const holdTurnSec = Math.max(0, rem / turnRate);
          if (holdTurnSec > 1e-6) {
            flyDuration(holdTurnSec, () => ({ bank: levelBankRad, n: semTurnG, levelHold: true }), "sem-level-turn");
          }
        }
        const currBank = trace[trace.length - 1].bank;
        const roSec = currBank / rollOutRate;
        if (roSec > 1e-6) {
          flyDuration(
            roSec,
            (tau) => {
              const frac = Math.min(1, tau / roSec);
              return { bank: currBank * (1 - frac), n: semTurnG + (1 - semTurnG) * frac, levelHold: true };
            },
            "sem-rollout",
          );
        }
      } else {
        headingOvershoot = s[4] > targetHdgRad + 1 * DEG;
        const roSec = bankAtLevel / rollOutRate;
        if (roSec > 1e-6) {
          flyDuration(
            roSec,
            (tau) => {
              const frac = Math.min(1, tau / roSec);
              return { bank: bankAtLevel * (1 - frac), n: semTurnG + (1 - semTurnG) * frac, levelHold: true };
            },
            "sem-rollout",
          );
        }
      }
    }

    semEndIndex = trace.length - 1;
    semEndTimeSec = t;

    // 5. Straight level carry (at least Concept +3 s, and up to impact + fragment time when carryPastTurnEnd)
    const levelCarryTarget = Math.max(t + LOFT_EGRESS_MODEL_V1_1B.defaults.conceptPostSemSec, carryPastTurnEnd ? minEndTime : 0);
    if (levelCarryTarget > t) {
      flyDuration(levelCarryTarget - t, () => ({ bank: 0, n: 1, levelHold: true }), "sem-level-carry");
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
      casKt: tasToCas(tasKt, altMslFt),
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
  // Check carry samples for even closer approach if heading < 90°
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
  if (minAltitudeSample.altitudeMslFt < minFloorMsl) {
    warnings.push("BELOW_EGRESS_MIN_ALTITUDE");
  }

  return {
    model: { ...LOFT_EGRESS_MODEL_V1_1B },
    semEndMode: semEnd,
    semTurnType,
    csemTargetFpaDeg: semEnd === "CLIMB" ? csemTargetFpaDeg : null,
    direction: semTurnDirection,
    semDelaySec,
    bankDeg: semTurnBankDeg,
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
