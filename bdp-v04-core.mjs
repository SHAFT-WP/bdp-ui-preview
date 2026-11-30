// BDP modular UI calculation core — AG BDP v0.4 (owner 2026-11-30: "홈의 bdp를 최신버전으로 갈아끼기만").
//
// Replaces the Rev1.9 FIX7 extraction (bdp-v2-core.js, kept unchanged in this directory for its tests) as the page's
// `window.BDPV2Core`. The global name and its API stay, so the adapter, provider and renderers are unchanged in
// shape. Calculation, solved values and units are AG BDP v0.4's (AG/bombing/bomb-delivery-planner/SPEC.md); this
// file only reattaches the few fields the page reads that v0.4 names differently or does not return:
//   - canonicalInputs.attackHeadingDeg  the page's absolute Attack Heading (v0.4 works in the attack frame);
//   - public.rollInLateralSeparationNm  = v0.4 public.baseDistanceNm (same definition, |target turn-side| / ft per NM);
//   - local.fighter…AtBombImpact        the SEM path flown by v0.4, sampled at the Bomb TOF (null without a SEM path).
// No below-10° level-turn Roll-in exists in v0.4 (BDP SPEC §6.9, v0.4.4): `isLevelTurnRollIn` is always false and
// the Roll-in Bank Angle is a v0.4 result (technique B), never an input.
import {
  BOMB_DELIVERY_PLANNER_MODEL_V0_4,
  calculateBombDeliveryV0_4Full,
} from "./AG/bombing/bomb-delivery-planner/bomb-delivery-planner-v0.4.mjs";
import { getWeaponById } from "./AG/bombing/bomb-delivery-planner/weapon-data-v0.1.mjs";

export const BDP_MODULAR_V04_CORE = Object.freeze({
  id: "bdp-modular-ui-v0.4-core",
  version: "0.1.0",
  calculationModel: BOMB_DELIVERY_PLANNER_MODEL_V0_4.id,
  calculationVersion: BOMB_DELIVERY_PLANNER_MODEL_V0_4.version,
});

// Inputs the Rev1.9 page still carries that BDP v0.4 does not take.
const PAGE_ONLY_KEYS = Object.freeze(["attackHeadingDeg", "levelMapNm", "levelTurnEnabled", "rollInBankAngleDeg", "windSpeedMps"]);

function v04Input(input) {
  const out = {};
  for (const [key, value] of Object.entries(input)) if (!PAGE_ONLY_KEYS.includes(key)) out[key] = value;
  return out;
}

// The fighter on the v0.4 SEM path at the Bomb TOF (time measured from the Release, as in semPathSamples).
function fighterAtBombImpact(raw) {
  const samples = raw.visualization.semPathSamples || [];
  const tof = raw.public.bombTofSec;
  if (!samples.length || !Number.isFinite(tof)) return null;
  const last = samples[samples.length - 1];
  if (tof > last.timeSec) {
    // Impact after the SEM path ends: straight, constant-TAS flight from its last sample (as the Rev1.9 readout).
    return {
      altitudeMslFt: last.altitudeMslFt,
      downRangeNm: last.downRangeNm + (last.tasKt * (tof - last.timeSec)) / 3600,
      phase: "LEVEL",
    };
  }
  const i = samples.findIndex((sample) => sample.timeSec >= tof);
  const b = samples[i];
  const a = samples[Math.max(0, i - 1)];
  const span = b.timeSec - a.timeSec;
  const f = span > 0 ? Math.min(1, Math.max(0, (tof - a.timeSec) / span)) : 0;
  const lerp = (key) => a[key] + (b[key] - a[key]) * f;
  return {
    altitudeMslFt: lerp("altitudeMslFt"),
    downRangeNm: lerp("downRangeNm"),
    phase: (f < 1 ? a : b).phase === "level" ? "LEVEL" : "RECOVERING",
  };
}

function calculate(input) {
  const raw = calculateBombDeliveryV0_4Full(v04Input(input));
  const fighter = fighterAtBombImpact(raw);
  return {
    ...raw,
    canonicalInputs: { ...raw.canonicalInputs, attackHeadingDeg: input.attackHeadingDeg },
    public: { ...raw.public, rollInLateralSeparationNm: raw.public.baseDistanceNm },
    local: {
      ...raw.local,
      fighterAltitudeAtBombImpactMslFt: fighter ? fighter.altitudeMslFt : null,
      fighterDistanceToTargetAtBombImpactNm: fighter ? Math.abs(raw.public.bombRangeNm - fighter.downRangeNm) : null,
      fighterPhaseAtBombImpact: fighter ? fighter.phase : null,
    },
  };
}

function profileTitle(result) {
  const angle = result.canonicalInputs.diveAngleDeg;
  const weapon = getWeaponById(result.canonicalInputs.weaponId);
  const suffix = angle === 0 ? "VLD" : angle > 30 ? "HADB" : angle === 30 ? "DB" : weapon.drag >= 1 ? "LAHD" : "LALD";
  return Math.round(angle) + "° " + suffix;
}

// Kept only so the page's existing level-turn helpers load; inert while isLevelTurnRollIn is false.
function levelTurnBankDeg(rollInG) {
  if (!(rollInG > 1)) throw new RangeError("Level-turn Roll-in G must be greater than 1");
  return (Math.acos(1 / rollInG) * 180) / Math.PI;
}
function levelTurnRollInG(rollInBankAngleDeg) {
  if (!(rollInBankAngleDeg > 0 && rollInBankAngleDeg < 90)) throw new RangeError("Level-turn Roll-in Bank Angle must be between 0 and 90 deg");
  return 1 / Math.cos((rollInBankAngleDeg * Math.PI) / 180);
}

window.BDPV2Core = Object.freeze({
  id: BOMB_DELIVERY_PLANNER_MODEL_V0_4.id,
  version: BOMB_DELIVERY_PLANNER_MODEL_V0_4.version,
  rollInLowAngleBoundaryDeg: 0,
  isLevelTurnRollIn: () => false,
  rollInBankIsResult: true,
  levelTurnBankDeg,
  levelTurnRollInG,
  sourceArtifact: "AG/bombing/bomb-delivery-planner/bomb-delivery-planner-v0.4.mjs",
  sourceSha256: null,
  calculate,
  profileTitle,
});
