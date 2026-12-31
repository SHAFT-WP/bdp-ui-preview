import { tasToCas } from "../../../../common/airspeed/airspeed-v1.1.mjs";
import { BMS_438_ACMI_V1_CONFIG, FREEFALCON_LEGACY_V1_CONFIG } from "../ballistics-v1.1.mjs";

// BDP v1.1.b Unified 3D Flight Path Builder (LEVEL / DIVE / LOFT / DTOS)
// Target-origin, Attack-Heading-aligned frame (ft):
//   Origin (0, 0, 0) = Target on the ground (AGL = 0)
//   +y = along Attack Heading toward Target (approach flies from y < 0 toward y = 0)
//   +x = right of Attack Heading
//   +z = altitude AGL (ft above Target Elevation)
//   headingDeg = 0 along +y (Attack Heading), right positive
//   bankDeg = right wing down positive
//
// Concept SEM drawing cutoff (owner 2026-12-29):
//   - Level / Slice SEM: 3 s straight flight after turn completion
//   - CSEM: 3 s straight climb after achieving CSEM Target FPA
// Pure display data builder: no DOM, no new physics beyond interpolating BE outputs.

const FT_PER_NM = 6076.11549;
const KT_TO_FPS = 1.687809857;
const DEG = Math.PI / 180;
const CONCEPT_POST_SEM_SEC = 3.0;
const PRE_ROLL_IN_SEC = 3.0;

export const BDP_DESIGN_EVENTS = Object.freeze({
  ROLL_IN_MINUS_3: "ROLL_IN_MINUS_3",
  BOMB_RELEASE: "BOMB_RELEASE",
  BOMB_IMPACT: "BOMB_IMPACT",
  SEM: "SEM",
  LATEST: "LATEST",
});

export const BDP_DESIGN_EVENT_LABELS = Object.freeze({
  ROLL_IN_MINUS_3: "Roll-in −3 s",
  BOMB_RELEASE: "Bomb Release",
  BOMB_IMPACT: "Bomb Impact",
  SEM: "SEM",
  LATEST: "Latest (Impact / SEM)",
});

export const BDP_FLIGHT_PATH_V1_1B = Object.freeze({
  id: "bdp-flight-path-v1.1b",
  version: "1.1b",
  preRollInSec: PRE_ROLL_IN_SEC,
  conceptPostSemSec: CONCEPT_POST_SEM_SEC,
});

function lerp(a, b, f) {
  return a + (b - a) * f;
}

function lerpAngleDeg(a, b, f) {
  let d = ((b - a + 540) % 360) - 180;
  return a + d * f;
}

function sampleAtTime(samples, t) {
  if (!samples.length) return null;
  if (t <= samples[0].t) return { ...samples[0], t };
  const last = samples[samples.length - 1];
  if (t >= last.t) return { ...last, t };
  let lo = 0;
  let hi = samples.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const a = samples[lo];
  const b = samples[hi];
  const span = b.t - a.t;
  const f = span > 1e-9 ? (t - a.t) / span : 0;
  return {
    t,
    x: lerp(a.x, b.x, f),
    y: lerp(a.y, b.y, f),
    z: lerp(a.z, b.z, f),
    headingDeg: lerpAngleDeg(a.headingDeg, b.headingDeg, f),
    fpaDeg: lerp(a.fpaDeg, b.fpaDeg, f),
    bankDeg: lerp(a.bankDeg, b.bankDeg, f),
    loadFactor: lerp(a.loadFactor, b.loadFactor, f),
    kcas: lerp(a.kcas, b.kcas, f),
    phase: f < 0.5 ? a.phase : b.phase,
  };
}

/**
 * Re-integrate Dive/Level bomb arc for smooth 3D points (matching bdp-flight-path-v1.1.mjs).
 */
function buildDiveBombSamples(result, releasePt, releaseTimeSec) {
  const pub = result.public;
  const input = result.canonicalInputs;
  const tof = pub.bombTofSec;
  if (!(tof > 0)) return [];
  const impactX = pub.windDriftFt ?? 0;
  const impactY = 0;
  const drag = result.weapon?.drag ?? 0.05;
  const modelId = result.diagnostics?.ballisticModelId ?? "bms-4.38-acmi-v1";
  const cfg = modelId === "freefalcon-legacy-v1" ? FREEFALCON_LEGACY_V1_CONFIG : BMS_438_ACMI_V1_CONFIG;
  const diveRad = (input.diveAngleDeg ?? 0) * DEG;
  const tasFps = (result.bomb?.releaseTasKt ?? (pub.releaseSpeedKcas ?? input.releaseSpeedKcas ?? 450)) * KT_TO_FPS;
  const dt = 0.1;
  const raw = [{ tau: 0, dx: 0, z: releasePt.z, fpaDeg: -input.diveAngleDeg }];
  let vx = tasFps * Math.cos(diveRad);
  let vz = -tasFps * Math.sin(diveRad);
  let dx = 0;
  let z = releasePt.z;
  const gAcc = drag >= 1 ? 32.174 * (cfg.highDragGravityFactor ?? 0.65) : 32.174;
  const decel = drag * (cfg.horizontalDragDecelFps2 ?? 160);
  for (let tau = dt; tau < tof - 1e-6; tau += dt) {
    vx = Math.max(20, vx - decel * dt);
    vz -= gAcc * dt;
    dx += vx * dt;
    z = Math.max(0, z + vz * dt);
    raw.push({ tau, dx, z, fpaDeg: Math.atan2(vz, vx) / DEG });
  }
  raw.push({ tau: tof, dx: Math.max(dx, 1), z: 0, fpaDeg: raw[raw.length - 1].fpaDeg });

  // Scale horizontal displacement so final point lands precisely at BE's Target y = 0
  const targetDx = 0 - releasePt.y;
  const rawFinalDx = Math.max(1e-6, raw[raw.length - 1].dx);
  return raw.map((pt) => {
    const frac = pt.tau / tof;
    return {
      t: releaseTimeSec + pt.tau,
      x: releasePt.x + impactX * frac,
      y: releasePt.y + (pt.dx / rawFinalDx) * targetDx,
      z: pt.z,
      fpaDeg: pt.fpaDeg,
      headingDeg: 0,
    };
  });
}

/**
 * Transform Roll-in samples (defined in Initial-heading frame) into Target-origin, Attack-Heading (+y) frame.
 * At the end of Roll-in (Track Point / Loft Point), aircraft sits at (0, -groundRangeFt, endAglFt) with heading = 0°.
 */
function transformRollInToTargetFrame(rollSamples, angleOffDeg, rollDirection, initialAglFt, groundRangeFt, elevation) {
  const side = rollDirection === "LEFT" ? -1 : 1;
  // Initial heading in Attack-Heading frame: aircraft turns by `side * angleOffDeg` to reach Attack Heading 0°
  const initHdgRad = -side * angleOffDeg * DEG;
  const sinH = Math.sin(initHdgRad);
  const cosH = Math.cos(initHdgRad);
  const last = rollSamples[rollSamples.length - 1];
  const lastLocalX = side * last.turnSideNm * FT_PER_NM;
  const lastLocalY = last.forwardNm * FT_PER_NM;
  const rot = (lx, ly) => ({
    x: lx * cosH + ly * sinH,
    y: -lx * sinH + ly * cosH,
  });
  const endRot = rot(lastLocalX, lastLocalY);
  const shiftX = 0 - endRot.x;
  const shiftY = -groundRangeFt - endRot.y;

  return rollSamples.map((s) => {
    const lx = side * s.turnSideNm * FT_PER_NM;
    const ly = s.forwardNm * FT_PER_NM;
    const p = rot(lx, ly);
    const z = initialAglFt - s.altitudeLossFt;
    return {
      t: s.timeSec,
      x: p.x + shiftX,
      y: p.y + shiftY,
      z,
      headingDeg: (-side * angleOffDeg + side * s.headingChangeDeg) || 0,
      fpaDeg: s.fpaDeg ?? 0,
      bankDeg: (side * (s.bankDeg ?? 0)) || 0,
      loadFactor: s.loadFactor ?? 1,
      kcas: Number.isFinite(s.tasKt) ? tasToCas(s.tasKt, z + elevation) : 400,
      phase: "roll-in",
    };
  });
}

function prependStraightApproach(samples, preSec = PRE_ROLL_IN_SEC) {
  if (!samples.length || !(preSec > 0)) return samples;
  const first = samples[0];
  const tasFps = (first.tasKt ?? first.kcas * 1.15) * KT_TO_FPS;
  const hRad = first.headingDeg * DEG;
  const fpaRad = first.fpaDeg * DEG;
  const vx = tasFps * Math.cos(fpaRad) * Math.sin(hRad);
  const vy = tasFps * Math.cos(fpaRad) * Math.cos(hRad);
  const vz = tasFps * Math.sin(fpaRad);
  const lead = [];
  const steps = Math.max(6, Math.round(preSec / 0.25));
  for (let i = 0; i < steps; i += 1) {
    const tau = -preSec + (preSec * i) / steps;
    lead.push({
      t: first.t + tau,
      x: first.x + vx * tau,
      y: first.y + vy * tau,
      z: Math.max(0, first.z + vz * tau),
      headingDeg: first.headingDeg,
      fpaDeg: first.fpaDeg,
      bankDeg: 0,
      loadFactor: 1,
      kcas: first.kcas,
      phase: "approach",
    });
  }
  return [...lead, ...samples];
}

function extendStraightSegment(lastPt, durationSec, phase, tasKtFallback = 420) {
  if (!(durationSec > 1e-4)) return [];
  const tasFps = tasKtFallback * KT_TO_FPS;
  const hRad = lastPt.headingDeg * DEG;
  const fpaRad = lastPt.fpaDeg * DEG;
  const vx = tasFps * Math.cos(fpaRad) * Math.sin(hRad);
  const vy = tasFps * Math.cos(fpaRad) * Math.cos(hRad);
  const vz = tasFps * Math.sin(fpaRad);
  const out = [];
  const steps = Math.max(4, Math.ceil(durationSec / 0.15));
  for (let i = 1; i <= steps; i += 1) {
    const tau = (durationSec * i) / steps;
    out.push({
      t: lastPt.t + tau,
      x: lastPt.x + vx * tau,
      y: lastPt.y + vy * tau,
      z: Math.max(0, lastPt.z + vz * tau),
      headingDeg: lastPt.headingDeg,
      fpaDeg: lastPt.fpaDeg,
      bankDeg: 0,
      loadFactor: Math.cos(fpaRad),
      kcas: lastPt.kcas,
      phase,
    });
  }
  return out;
}

/**
 * Build unified Target-origin 3D flight path for any BDP v1.1b result (LEVEL, DIVE, LOFT, DTOS).
 */
export function buildBdpFlightPathV1_1b(result, { rollDirection = "RIGHT" } = {}) {
  if (!result?.public || !result?.canonicalInputs) {
    throw new TypeError("A BDP v1.1b calculation result is required");
  }
  const pub = result.public;
  const input = result.canonicalInputs;
  const deliveryMode = pub.deliveryMode ?? result.deliveryMode ?? (input.diveAngleDeg === 0 ? "LEVEL" : "DIVE");
  const elevation = input.targetElevationMslFt ?? 0;
  const side = rollDirection === "LEFT" ? -1 : 1;

  const samples = [];
  const markers = [{ key: "target", label: "Target", x: 0, y: 0, z: 0 }];
  let tRollInStart = 0;
  let tRollIn = 0;
  let tTrackPoint = 0;
  let tLoftOrTossPoint = null;
  let tPullUpBottom = null;
  let tRelease = 0;
  let tBombImpact = 0;
  let tSemEnd = 0;
  let bombSamples = [];

  if (deliveryMode === "LOFT" || deliveryMode === "DTOS") {
    const groundRangeFt = (pub.groundRangeNm ?? pub.loftDistanceNm) * FT_PER_NM;
    const loftDistFt = (pub.loftDistanceNm ?? pub.pupRangeNm) * FT_PER_NM;
    const initialAglFt = pub.resolvedInitialAltitudeMslFt - elevation;
    const rollVis = result.visualization?.rollInTrajectorySamples ?? [];
    let tCursor = 0;

    if (rollVis.length >= 2 && (input.angleOffDeg ?? 0) > 0) {
      const rollPts = transformRollInToTargetFrame(rollVis, input.angleOffDeg, rollDirection, initialAglFt, groundRangeFt, elevation);
      tRollIn = rollPts[0].t;
      samples.push(...rollPts);
      markers.push({ key: "roll-in", label: "Roll-in", x: rollPts[0].x, y: rollPts[0].y, z: rollPts[0].z });
      tCursor = rollPts[rollPts.length - 1].t;
    }

    // Track Point (DTOS) -> Dive Track to Toss Point
    if (deliveryMode === "DTOS") {
      tTrackPoint = tCursor;
      const trackAgl = (pub.trackPointAltitudeMslFt ?? pub.resolvedInitialAltitudeMslFt) - elevation;
      const pupAglTarget = (pub.pupAltitudeMslFt ?? result.diveTrack?.endAltitudeMslFt ?? pub.trackPointAltitudeMslFt) - elevation;
      markers.push({ key: "track", label: "Track Point", x: 0, y: -groundRangeFt, z: trackAgl });
      const dtSamples = result.diveTrack?.samples ?? [];
      if (dtSamples.length >= 2) {
        dtSamples.forEach((pt, idx) => {
          if (idx === 0 && samples.length > 0) return;
          const z = pt.altitudeMslFt - elevation;
          samples.push({
            t: tCursor + pt.timeSec,
            x: 0,
            y: -groundRangeFt + pt.downRangeFt,
            z,
            headingDeg: 0,
            fpaDeg: -(input.diveAngleDeg ?? 0),
            bankDeg: 0,
            loadFactor: Math.cos((input.diveAngleDeg ?? 0) * DEG),
            kcas: pt.casKt ?? tasToCas(pt.tasKt, pt.altitudeMslFt),
            phase: "tracking",
          });
        });
        tCursor += dtSamples[dtSamples.length - 1].timeSec;
      } else {
        const trackSec = Math.max(0, result.diveTrack?.timeSec ?? pub.trackingTimeSec ?? 0);
        const startKcas = samples.length
          ? samples[samples.length - 1].kcas
          : (result.diveTrack?.startTasKt ? tasToCas(result.diveTrack.startTasKt, trackAgl + elevation) : (pub.resolvedInitialSpeedKcas ?? 400));
        const endKcas = result.diveTrack?.endKcas ?? pub.pupSpeedKcas ?? startKcas;
        if (trackSec > 1e-4) {
          const steps = Math.max(4, Math.ceil(trackSec / 0.25));
          for (let i = 0; i <= steps; i += 1) {
            if (i === 0 && samples.length > 0) continue;
            const frac = i / steps;
            samples.push({
              t: tCursor + trackSec * frac,
              x: 0,
              y: -groundRangeFt + (-loftDistFt - (-groundRangeFt)) * frac,
              z: trackAgl + (pupAglTarget - trackAgl) * frac,
              headingDeg: 0,
              fpaDeg: -(input.diveAngleDeg ?? 0),
              bankDeg: 0,
              loadFactor: Math.cos((input.diveAngleDeg ?? 0) * DEG),
              kcas: startKcas + (endKcas - startKcas) * frac,
              phase: "tracking",
            });
          }
          tCursor += trackSec;
        } else if (samples.length === 0) {
          samples.push({
            t: tCursor,
            x: 0,
            y: -groundRangeFt,
            z: trackAgl,
            headingDeg: 0,
            fpaDeg: -(input.diveAngleDeg ?? 0),
            bankDeg: 0,
            loadFactor: 1,
            kcas: endKcas,
            phase: "tracking",
          });
        }
      }
    }

    // Loft Point / Toss Point -> Pull-up to Release
    tLoftOrTossPoint = tCursor;
    const pupAgl = pub.pupAltitudeMslFt - elevation;
    markers.push({
      key: deliveryMode === "DTOS" ? "toss-point" : "loft-point",
      label: deliveryMode === "DTOS" ? "Toss Point" : "Loft Point",
      x: 0,
      y: -loftDistFt,
      z: pupAgl,
    });

    const pullSamples = result.visualization?.pullUpTrajectorySamples ?? result.pullUp?.samples ?? [];
    pullSamples.forEach((pt, idx) => {
      if (idx === 0 && samples.length > 0) return;
      samples.push({
        t: tCursor + pt.timeSec,
        x: 0,
        y: -loftDistFt + pt.groundFt,
        z: pt.altitudeAglFt ?? (pt.altitudeMslFt - elevation),
        headingDeg: 0,
        fpaDeg: pt.fpaDeg,
        bankDeg: 0,
        loadFactor: pt.loadFactorG ?? 1,
        kcas: pt.casKt ?? pub.releaseSpeedKcas,
        phase: "pull-up",
      });
    });
    if (result.pullUp?.pullUpBottom) {
      const bot = result.pullUp.pullUpBottom;
      tPullUpBottom = tCursor + bot.timeSec;
      markers.push({
        key: "pull-up-bottom",
        label: "Pull-Up Bottom",
        x: 0,
        y: -loftDistFt + bot.groundFt,
        z: bot.altitudeAglFt,
      });
    }
    tRelease = tCursor + (pub.pullUpTimeSec ?? (pullSamples.length ? pullSamples[pullSamples.length - 1].timeSec : 0));
    const releasePt = samples[samples.length - 1];
    markers.push({ key: "release", label: "Release", x: releasePt.x, y: releasePt.y, z: releasePt.z });

    // Bomb trajectory (from Release to Target)
    const rawBomb = result.visualization?.bombTrajectorySamples ?? result.bomb?.samples ?? [];
    const bombTof = pub.bombTofSec ?? 0;
    tBombImpact = tRelease + bombTof;
    bombSamples = rawBomb.map((b) => ({
      t: tRelease + b.t,
      x: b.crossDriftFt ?? 0,
      y: releasePt.y + b.xFt,
      z: Math.max(0, b.altitudeAglFt ?? (b.altitudeMslFt - elevation)),
      fpaDeg: b.fpaDeg ?? 0,
      headingDeg: 0,
    }));
    if (result.bomb?.apex) {
      markers.push({
        key: "bomb-apex",
        label: "Bomb Apex",
        x: 0,
        y: releasePt.y + result.bomb.apex.downRangeNm * FT_PER_NM,
        z: result.bomb.apex.altitudeAglFt,
      });
    }

    // SEM Egress clipped to Concept end (SEM turn end + 3 s, or CSEM target FPA + 3 s)
    const semSamples = result.visualization?.semPathSamples ?? result.sem?.samples ?? [];
    const conceptCutSec = result.sem?.conceptSemEndTimeSec ?? ((result.sem?.semEnd?.timeSec ?? 8) + CONCEPT_POST_SEM_SEC);
    semSamples.forEach((pt, idx) => {
      if (idx === 0) return;
      if (pt.timeSec > conceptCutSec + 0.05) return;
      samples.push({
        t: tRelease + pt.timeSec,
        x: pt.crossRangeFt,
        y: releasePt.y + pt.downRangeFt,
        z: pt.altitudeAglFt ?? (pt.altitudeMslFt - elevation),
        headingDeg: pt.headingChangeDeg ?? 0,
        fpaDeg: pt.fpaDeg ?? 0,
        bankDeg: pt.bankDeg ?? 0,
        loadFactor: pt.loadFactorG ?? 1,
        kcas: pt.casKt ?? pub.releaseSpeedKcas,
        phase: "sem",
      });
    });
    tSemEnd = samples[samples.length - 1].t;
    const apexPt = result.sem?.aircraftApex;
    if (apexPt) {
      markers.push({
        key: "aircraft-apex",
        label: deliveryMode === "DTOS" ? "Toss Apex" : "Loft Apex",
        x: apexPt.crossRangeNm * FT_PER_NM,
        y: releasePt.y + apexPt.downRangeNm * FT_PER_NM,
        z: apexPt.altitudeAglFt,
      });
    }
  } else {
    // DIVE or LEVEL
    const groundRangeFt = (pub.groundRangeNm ?? pub.bombRangeNm) * FT_PER_NM;
    const initialAglFt = pub.resolvedInitialAltitudeMslFt - elevation;
    const rollVis = result.visualization?.rollInTrajectorySamples ?? [];
    let tCursor = 0;

    if (rollVis.length >= 2 && (input.angleOffDeg ?? 0) > 0) {
      const rollPts = transformRollInToTargetFrame(rollVis, input.angleOffDeg, rollDirection, initialAglFt, groundRangeFt, elevation);
      tRollIn = rollPts[0].t;
      samples.push(...rollPts);
      markers.push({ key: "roll-in", label: "Roll-in", x: rollPts[0].x, y: rollPts[0].y, z: rollPts[0].z });
      tCursor = rollPts[rollPts.length - 1].t;
    }

    const trackAgl = (pub.trackPointAltitudeMslFt ?? pub.resolvedInitialAltitudeMslFt) - elevation;
    const releaseAgl = pub.effectiveReleaseAltitudeMslFt - elevation;
    const downRangeFt = (pub.downRangeTravelNm ?? 0) * FT_PER_NM;
    const trackTime = Math.max(0, pub.trackingTimeSec ?? 0);
    tTrackPoint = tCursor;
    if (deliveryMode === "DIVE") {
      markers.push({ key: "track", label: "Track Point", x: 0, y: -groundRangeFt, z: trackAgl });
    }

    if (samples.length === 0) {
      samples.push({
        t: tCursor,
        x: 0,
        y: -groundRangeFt,
        z: trackAgl,
        headingDeg: 0,
        fpaDeg: -(input.diveAngleDeg ?? 0),
        bankDeg: 0,
        loadFactor: 1,
        kcas: pub.resolvedInitialSpeedKcas ?? input.releaseSpeedKcas ?? 450,
        phase: "tracking",
      });
    }

    if (trackTime > 1e-4) {
      const steps = Math.max(6, Math.ceil(trackTime / 0.2));
      const startKcas = samples[samples.length - 1].kcas;
      const endKcas = input.releaseSpeedKcas ?? startKcas;
      for (let i = 1; i <= steps; i += 1) {
        const f = i / steps;
        samples.push({
          t: tCursor + trackTime * f,
          x: 0,
          y: -groundRangeFt + downRangeFt * f,
          z: lerp(trackAgl, releaseAgl, f),
          headingDeg: 0,
          fpaDeg: -(input.diveAngleDeg ?? 0),
          bankDeg: 0,
          loadFactor: Math.cos((input.diveAngleDeg ?? 0) * DEG),
          kcas: lerp(startKcas, endKcas, f),
          phase: "tracking",
        });
      }
      tCursor += trackTime;
    }

    tRelease = tCursor;
    const releasePt = samples[samples.length - 1];
    markers.push({ key: "release", label: "Release", x: releasePt.x, y: releasePt.y, z: releasePt.z });
    tBombImpact = tRelease + (pub.bombTofSec ?? 0);
    bombSamples = buildDiveBombSamples(result, releasePt, tRelease);

    // SEM samples for Dive (Concept: turn end or CSEM target FPA + 3 s straight carry)
    const semVis = result.visualization?.semPathSamples ?? [];
    if (semVis.length >= 2) {
      // Find end of active SEM maneuver (before long level/climb carry)
      const isCsem = input.semEnd === "CLIMB";
      let coreEndTime = semVis[semVis.length - 1].timeSec;
      const nonCarry = semVis.filter((pt) => pt.phase !== "level" && pt.phase !== "climb");
      if (nonCarry.length > 0) {
        coreEndTime = nonCarry[nonCarry.length - 1].timeSec;
      }
      const conceptCut = coreEndTime + CONCEPT_POST_SEM_SEC;

      semVis.forEach((pt, idx) => {
        if (idx === 0) return;
        if (pt.timeSec > conceptCut + 0.05) return;
        samples.push({
          t: tRelease + pt.timeSec,
          x: (pt.crossRangeNm ?? 0) * FT_PER_NM,
          y: releasePt.y + (pt.downRangeNm ?? 0) * FT_PER_NM,
          z: pt.altitudeAglFt ?? (pt.altitudeMslFt - elevation),
          headingDeg: pt.headingChangeDeg ?? 0,
          fpaDeg: pt.fpaDeg ?? 0,
          bankDeg: pt.bankDeg ?? 0,
          loadFactor: pt.loadFactorG ?? 1,
          kcas: pt.tasKt ? tasToCas(pt.tasKt, (pt.altitudeAglFt ?? 0) + elevation) : releasePt.kcas,
          phase: "sem",
        });
      });

      // Ensure full +3 s straight extension after core SEM end (even if BE stopped at CSEM FPA)
      const lastSem = samples[samples.length - 1];
      const remaining = (tRelease + conceptCut) - lastSem.t;
      if (remaining > 0.1) {
        const lastTas = semVis[semVis.length - 1].tasKt ?? (lastSem.kcas * 1.15);
        samples.push(...extendStraightSegment(lastSem, remaining, isCsem ? "sem" : "sem", lastTas));
      }
    } else {
      // LEVEL mode without recovery pull: straight 3 s past release
      samples.push(...extendStraightSegment(releasePt, CONCEPT_POST_SEM_SEC, "sem", releasePt.kcas * 1.15));
    }
    tSemEnd = samples[samples.length - 1].t;
  }

  // Prepend 3 s straight approach before start of Roll-in (or Loft/Toss Point / Release)
  const fullSamples = prependStraightApproach(samples, PRE_ROLL_IN_SEC);
  tRollInStart = fullSamples[0].t;

  // Shift timeline so Roll-in -3 s = 0 s (clean positive time axis for Simultaneous / Sequential play!)
  const tShift = -tRollInStart;
  fullSamples.forEach((p) => { p.t += tShift; });
  bombSamples.forEach((b) => { b.t += tShift; });

  const semTime = Math.max(tSemEnd + tShift, tRelease + tShift);
  const impactTime = tBombImpact + tShift;
  const latestTime = Math.max(semTime, impactTime);
  const events = {
    [BDP_DESIGN_EVENTS.ROLL_IN_MINUS_3]: 0,
    [BDP_DESIGN_EVENTS.BOMB_RELEASE]: tRelease + tShift,
    [BDP_DESIGN_EVENTS.BOMB_IMPACT]: impactTime,
    [BDP_DESIGN_EVENTS.SEM]: semTime,
    [BDP_DESIGN_EVENTS.LATEST]: latestTime,
    rollIn: tRollIn + tShift,
    trackPoint: tTrackPoint + tShift,
    loftOrTossPoint: tLoftOrTossPoint === null ? null : tLoftOrTossPoint + tShift,
    pullUpBottom: tPullUpBottom === null ? null : tPullUpBottom + tShift,
  };

  return {
    model: { ...BDP_FLIGHT_PATH_V1_1B },
    deliveryMode,
    rollDirection,
    elevationMslFt: elevation,
    samples: fullSamples,
    bombSamples,
    markers,
    events,
    durationSec: latestTime,
    side,
  };
}

export function aircraftStateAtV1_1b(path, t) {
  return sampleAtTime(path.samples, t);
}

export function bombStateAtV1_1b(path, t) {
  if (!path.bombSamples?.length) return null;
  const first = path.bombSamples[0];
  const last = path.bombSamples[path.bombSamples.length - 1];
  if (t < first.t - 1e-6 || t > last.t + 1e-6) return null;
  return sampleAtTime(path.bombSamples, Math.min(last.t, Math.max(first.t, t)));
}

/**
 * Resolve [startSec, endSec] drawing/playback clip for one condition path.
 */
export function resolveDesignWindow(path, startEvent = BDP_DESIGN_EVENTS.ROLL_IN_MINUS_3, endEvent = BDP_DESIGN_EVENTS.LATEST) {
  const t0 = path.events[startEvent] ?? 0;
  let t1 = endEvent === BDP_DESIGN_EVENTS.LATEST
    ? Math.max(path.events.BOMB_IMPACT ?? 0, path.events.SEM ?? 0)
    : (path.events[endEvent] ?? path.durationSec);
  if (!(t1 > t0)) t1 = Math.max(t0 + 0.5, path.durationSec);
  return { startSec: t0, endSec: t1, spanSec: t1 - t0 };
}

function clipTimeSeries(samples, t0, t1, interp) {
  if (!samples?.length) return [];
  const first = samples[0].t;
  const last = samples[samples.length - 1].t;
  const a = Math.max(first, t0);
  const b = Math.min(last, t1);
  if (b < a - 1e-6) return [];
  const out = [];
  out.push(interp(a));
  for (const s of samples) {
    if (s.t > a + 1e-5 && s.t < b - 1e-5) out.push({ ...s });
  }
  if (b > a + 1e-5) out.push(interp(b));
  return out;
}

/**
 * Adapt a BDP v1.1b unified path into the exact path object consumed by Offset's
 * renderBdp3dView (bdp-3d-view-v1.1.mjs), clipped to [startEvent, endEvent] and
 * shifted by timeOffsetSec (for Simultaneous or Sequential multi-condition play).
 */
export function toOffset3dPathV1_1b(pathV11b, {
  result = null,
  startEvent = BDP_DESIGN_EVENTS.ROLL_IN_MINUS_3,
  endEvent = BDP_DESIGN_EVENTS.LATEST,
  timeOffsetSec = 0,
} = {}) {
  const win = resolveDesignWindow(pathV11b, startEvent, endEvent);
  const shift = (t) => t - win.startSec + timeOffsetSec;

  // Clip aircraft samples to [win.startSec, win.endSec]
  let clippedAc = clipTimeSeries(pathV11b.samples, win.startSec, win.endSec, (t) => aircraftStateAtV1_1b(pathV11b, t));
  if (clippedAc.length < 2) {
    const p0 = aircraftStateAtV1_1b(pathV11b, win.startSec);
    clippedAc = [{ ...p0, t: win.startSec }, { ...p0, t: win.startSec + 0.5 }];
  }

  // Separate pre-roll-in approach vs main samples (bdp-3d-view draws approach + samples seamlessly)
  const approach = [];
  const mainSamples = [];
  for (const s of clippedAc) {
    const mapped = {
      ...s,
      t: shift(s.t),
      phase: s.phase === "pull-up" ? "popup-pull-up" : s.phase,
    };
    if (s.phase === "approach") approach.push(mapped);
    else mainSamples.push(mapped);
  }
  if (mainSamples.length < 2) {
    // If window is entirely inside approach or single point, promote approach into mainSamples
    const combined = [...approach, ...mainSamples];
    approach.length = 0;
    mainSamples.length = 0;
    for (const s of combined) mainSamples.push({ ...s, phase: s.phase === "approach" ? "tracking" : s.phase });
  } else if (approach.length > 0) {
    // Join approach cleanly to first mainSample
    approach.push({ ...mainSamples[0], phase: "approach" });
  }

  // Clip bomb trajectory to [win.startSec, win.endSec]
  const rawBomb = clipTimeSeries(pathV11b.bombSamples, win.startSec, win.endSec, (t) => bombStateAtV1_1b(pathV11b, t))
    .filter(Boolean)
    .map((b) => ({ ...b, t: shift(b.t) }));

  const relT = pathV11b.events.BOMB_RELEASE;
  const trackT = pathV11b.events.loftOrTossPoint ?? pathV11b.events.trackPoint ?? win.startSec;
  const relState = aircraftStateAtV1_1b(pathV11b, relT);
  const trackState = aircraftStateAtV1_1b(pathV11b, trackT);
  const pub = result?.public ?? null;
  const fragRaw = pub?.fragment;
  const impactT = shift(pathV11b.events.BOMB_IMPACT);
  const fragment = fragRaw && Number.isFinite(fragRaw.radiusFt) && Number.isFinite(fragRaw.heightAglFt)
    ? {
        radiusFt: fragRaw.radiusFt,
        heightAglFt: fragRaw.heightAglFt,
        timeSec: fragRaw.timeSec ?? 25,
        peakAfterImpactSec: fragRaw.peakAfterImpactSec ?? 1,
        impactT,
        impact: { x: rawBomb.at(-1)?.x ?? 0, y: rawBomb.at(-1)?.y ?? 0, z: 0 },
      }
    : null;

  // Aim-off point for Dive mode
  let aim = null;
  if (pathV11b.deliveryMode === "DIVE" && result?.local?.aimOffDistanceFt > 0) {
    aim = { x: 0, y: -result.local.aimOffDistanceFt, z: 0 };
  }

  const startT = timeOffsetSec;
  const endT = timeOffsetSec + win.spanSec;

  // Key reference points inside [win.startSec, win.endSec] for thin vertical dashed drop lines in Design 3D view.
  const keyReferencePoints = [];
  const inWindow = (rawT) => Number.isFinite(rawT) && rawT >= win.startSec - 0.05 && rawT <= win.endSec + 0.05;
  const addRefPoint = (key, label, pt, color) => {
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y) || !Number.isFinite(pt.z) || pt.z <= 1) return;
    const dup = keyReferencePoints.some((q) => Math.hypot(q.x - pt.x, q.y - pt.y, q.z - pt.z) < 60);
    if (dup) return;
    keyReferencePoints.push({ key, label, x: pt.x, y: pt.y, z: pt.z, color });
  };
  const hasRollIn = pathV11b.samples.some((s) => s.phase === "roll-in");
  if (hasRollIn && inWindow(pathV11b.events.rollIn)) {
    addRefPoint("rollIn", "Roll-in", aircraftStateAtV1_1b(pathV11b, pathV11b.events.rollIn), "#c247c2");
  }
  if ((pathV11b.deliveryMode === "DIVE" || pathV11b.deliveryMode === "DTOS") && inWindow(pathV11b.events.trackPoint)) {
    addRefPoint("track", "Track", aircraftStateAtV1_1b(pathV11b, pathV11b.events.trackPoint), "#176dac");
  }
  if ((pathV11b.deliveryMode === "LOFT" || pathV11b.deliveryMode === "DTOS") && inWindow(pathV11b.events.loftOrTossPoint)) {
    const isDtoss = pathV11b.deliveryMode === "DTOS";
    addRefPoint(
      isDtoss ? "toss" : "loft",
      isDtoss ? "Toss Pt" : "Loft Pt",
      aircraftStateAtV1_1b(pathV11b, pathV11b.events.loftOrTossPoint),
      "#c9a227",
    );
  }
  if (pathV11b.events.pullUpBottom != null && inWindow(pathV11b.events.pullUpBottom)) {
    addRefPoint("pullUpBottom", "Pull-Up Bot", aircraftStateAtV1_1b(pathV11b, pathV11b.events.pullUpBottom), "#b45309");
  }
  if (inWindow(relT)) {
    addRefPoint("release", "Release", relState, "#087b4c");
  }
  const bombApexMarker = pathV11b.markers?.find((m) => m.key === "bomb-apex");
  const bombApexRawT = relT + (result?.bomb?.apex?.timeSec ?? 0);
  if (bombApexMarker && inWindow(bombApexRawT)) {
    addRefPoint("bombApex", "Bomb Apex", bombApexMarker, "#087b4c");
  }
  const acApexMarker = pathV11b.markers?.find((m) => m.key === "aircraft-apex");
  const acApexRawT = relT + (result?.sem?.aircraftApex?.timeSec ?? 0);
  if (acApexMarker && inWindow(acApexRawT)) {
    addRefPoint("aircraftApex", acApexMarker.label, acApexMarker, "#7048b6");
  }
  if (
    pathV11b.deliveryMode !== "LEVEL"
    && Number.isFinite(pathV11b.events.SEM)
    && pathV11b.events.SEM > relT + 0.05
    && inWindow(pathV11b.events.SEM)
  ) {
    addRefPoint("semEnd", "SEM End", aircraftStateAtV1_1b(pathV11b, pathV11b.events.SEM), "#7048b6");
  }

  return {
    deliveryMode: pathV11b.deliveryMode,
    rollDirection: pathV11b.rollDirection,
    elevationMslFt: pathV11b.elevationMslFt,
    approach,
    samples: mainSamples,
    bomb: rawBomb,
    target: { x: 0, y: 0, z: 0 },
    aim,
    trackPoint: { ...trackState, t: shift(trackT) },
    trackPointT: shift(trackT),
    release: { ...relState, t: shift(relT) },
    releaseT: shift(relT),
    fragment,
    sem: pub?.sem ?? result?.sem ?? null,
    keyReferencePoints,
    startT,
    endT,
    window: win,
    events: {
      start: startT,
      rollIn: pathV11b.events.rollIn != null ? shift(pathV11b.events.rollIn) : null,
      track: pathV11b.events.trackPoint != null ? shift(pathV11b.events.trackPoint) : null,
      loftOrToss: pathV11b.events.loftOrTossPoint != null ? shift(pathV11b.events.loftOrTossPoint) : null,
      pullUpBottom: pathV11b.events.pullUpBottom != null ? shift(pathV11b.events.pullUpBottom) : null,
      release: shift(relT),
      impact: impactT,
      sem: shift(pathV11b.events.SEM),
      latest: shift(pathV11b.events.LATEST),
    },
  };
}

