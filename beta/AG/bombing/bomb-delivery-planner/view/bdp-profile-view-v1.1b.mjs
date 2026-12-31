import {
  appendHorizontalDimension,
  appendText,
  SVG_DIAGRAM_COLORS_V0_1,
  svgNode,
} from "../../../../common/diagram/svg-primitives-v1.1.mjs?v=1.1";
import { formatDeg, formatFt, formatNm, formatSec } from "../../../../common/ui/display-precision-v1.1.mjs?v=1.1";
import { appendF16SideProfile, renderBdpProfileView } from "./bdp-profile-view-v1.1.mjs?v=1.1";
import { BDP_VIEW_COLORS as C } from "./bdp-view-style-v1.1.mjs?v=1.1";

// BDP v1.1.b Unified 2D Profile View (LEVEL / DIVE / LOFT / DTOS)
// - DIVE: delegates directly to Official v1.1 renderBdpProfileView (unchanged).
// - LEVEL / LOFT / DTOS: renders a crisp 2D side-elevation profile (ground range vs altitude AGL)
//   with chained bottom ground dimensions and structured bottom metrics (owner 2026-12-29).
// Pure display module: no calculation beyond visual scaling and formatting BE values.

const FT_PER_NM = 6076.11549;
const WIDTH = 900;
const PLOT_LEFT = 86;
const PLOT_RIGHT = 844;
const PLOT_TOP = 64;
const MAX_PLOT_H = 310;

export const BDP_PROFILE_VIEW_V1_1B = Object.freeze({
  id: "bdp-profile-view-v1.1b",
  version: "1.1b",
});

function formatSignedSec(sec) {
  if (!Number.isFinite(sec)) return "-";
  const r = Math.round(sec);
  return `${r} s`;
}

function formatPowerText(p) {
  if (!p.releaseSpeedLocked) return "MIL";
  if (p.powerRegime === "AB") return `AB ${Math.round((p.requiredAbFraction ?? 0) * 100)}%`;
  if (p.powerRegime === "PARTIAL_MIL") return `THR ${Math.round((p.requiredThrottleNorm ?? 1) * 100)}%`;
  return p.powerRegime ?? "LOCK";
}

/**
 * Structured 2-column bottom summary metrics for each mode (owner 2026-12-29).
 */
export function buildProfileBottomMetricsV1_1b(result) {
  const p = result.public;
  const input = result.canonicalInputs;
  const mode = p.deliveryMode ?? result.deliveryMode ?? (input.diveAngleDeg === 0 ? "LEVEL" : "DIVE");

  if (mode === "LOFT") {
    return {
      mode,
      left: [
        { label: "Loft Point Alt / Speed", value: `${formatFt(p.pupAltitudeMslFt)} ft MSL · ${Math.round(p.pupSpeedKcas)} KCAS` },
        { label: "Loft Angle / Actual FPA", value: `${formatDeg(p.targetLoftAngleDeg)}° / ${formatDeg(p.actualReleaseLoftAngleDeg)}°` },
        { label: "Loft Hold Time / Loft G", value: `${formatSignedSec(p.loftHoldTimeSec)} · ${(p.loftG ?? 4).toFixed(1)} G` },
        { label: "Release Alt / Speed", value: `${formatFt(p.effectiveReleaseAltitudeMslFt)} ft MSL · ${Math.round(p.releaseSpeedKcas)} KCAS (${formatPowerText(p)})` },
      ],
      right: [
        { label: "Loft Distance", value: `${formatNm(p.loftDistanceNm)} NM (Pull-up ${formatNm(p.pullUpGroundNm)} + Bomb ${formatNm(p.bombRangeNm)})` },
        { label: "Bomb Range / TOF", value: `${formatNm(p.bombRangeNm)} NM · ${formatSec(p.bombTofSec)} s` },
        { label: "Bomb Apex / Loft Apex", value: `${formatFt(p.bombApexAltitudeMslFt)} ft / ${formatFt(p.loftApexAltitudeMslFt)} ft MSL` },
        { label: "Min Target Range (S) / MINALT", value: `${formatNm(p.minTargetRangeSlantNm)} NM · ${formatFt(p.minAltMslFt)} ft MSL` },
      ],
    };
  }

  if (mode === "DTOS") {
    return {
      mode,
      left: [
        { label: "Track Alt / Dive / Track Time", value: `${formatFt(p.trackPointAltitudeMslFt)} ft MSL · ${formatDeg(input.diveAngleDeg)}° · ${formatSec(p.trackingTimeSec)} s` },
        { label: "Toss Point / Pull-Up Bottom", value: `${formatFt(p.pupAltitudeMslFt)} ft / ${p.pullUpBottomAltitudeMslFt != null ? `${formatFt(p.pullUpBottomAltitudeMslFt)} ft MSL` : "-"}` },
        { label: "Toss Angle / Hold / Toss G", value: `${formatDeg(p.targetLoftAngleDeg)}° · ${formatSignedSec(p.tossHoldTimeSec)} · ${(p.tossG ?? 4).toFixed(1)} G` },
        { label: "Release Alt / Speed", value: `${formatFt(p.effectiveReleaseAltitudeMslFt)} ft MSL · ${Math.round(p.releaseSpeedKcas)} KCAS (${formatPowerText(p)})` },
      ],
      right: [
        { label: "MAP / Toss Distance", value: `${formatNm(p.groundRangeNm)} NM · Toss Dist ${formatNm(p.tossDistanceNm)} NM` },
        { label: "Bomb Range / TOF", value: `${formatNm(p.bombRangeNm)} NM · ${formatSec(p.bombTofSec)} s` },
        { label: "Bomb Apex / Toss Apex", value: `${formatFt(p.bombApexAltitudeMslFt)} ft / ${formatFt(p.tossApexAltitudeMslFt)} ft MSL` },
        { label: "Min Target Range (S) / MINALT", value: `${formatNm(p.minTargetRangeSlantNm)} NM · ${formatFt(p.minAltMslFt)} ft MSL` },
      ],
    };
  }

  if (mode === "LEVEL") {
    return {
      mode,
      left: [
        { label: "Release Altitude", value: `${formatFt(p.effectiveReleaseAltitudeMslFt)} ft MSL` },
        { label: "Release Speed", value: `${Math.round(p.releaseSpeedKcas ?? input.releaseSpeedKcas)} KCAS` },
      ],
      right: [
        { label: "Bomb Range / TOF", value: `${formatNm(p.bombRangeNm)} NM · ${formatSec(p.bombTofSec)} s` },
        { label: "MINALT", value: `${formatFt(p.minAltMslFt)} ft MSL` },
      ],
    };
  }

  return {
    mode: "DIVE",
    left: [
      { label: "Track / Release Alt", value: `${formatFt(p.trackPointAltitudeMslFt)} ft / ${formatFt(p.effectiveReleaseAltitudeMslFt)} ft MSL` },
      { label: "Dive Angle / Tracking Time", value: `${formatDeg(input.diveAngleDeg)}° · ${formatSec(p.trackingTimeSec)} s` },
    ],
    right: [
      { label: "MAP / Bomb Range / TOF", value: `${formatNm(p.groundRangeNm)} NM · ${formatNm(p.bombRangeNm)} NM · ${formatSec(p.bombTofSec)} s` },
      { label: "NLT Release / MINALT", value: `${p.nltReleaseMslFt != null ? `${formatFt(p.nltReleaseMslFt)} ft` : "N/A"} / ${formatFt(p.minAltMslFt)} ft MSL` },
    ],
  };
}

function drawPath(root, pts, attrs) {
  if (!pts || pts.length < 2) return;
  const d = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  root.append(svgNode("path", { d, fill: "none", ...attrs }));
}

function drawDot(root, x, y, color, label, dy = -12, anchor = "middle") {
  root.append(svgNode("circle", { cx: x, cy: y, r: 4.5, fill: color, stroke: "#ffffff", "stroke-width": 1.6 }));
  if (label) {
    appendText(root, x, y + dy, label, { anchor, size: 11.5, weight: 800, color });
  }
}

export function renderBdpProfileViewV1_1b(svg, result, options = {}) {
  if (!(svg instanceof SVGElement)) throw new TypeError("svg must be an SVGElement");
  if (!result?.public || !result?.canonicalInputs) throw new TypeError("BDP result is required");
  const p = result.public;
  const input = result.canonicalInputs;
  const mode = p.deliveryMode ?? result.deliveryMode ?? (input.diveAngleDeg === 0 ? "LEVEL" : "DIVE");
  const showSem = options.showSem === true;
  const metrics = buildProfileBottomMetricsV1_1b(result);

  if (mode === "DIVE") {
    const out = renderBdpProfileView(svg, result, { layout: "OFFSET", bombDashed: true, ...options, semDetail: options.semDetail ?? showSem });
    return { ...out, metrics };
  }

  const elevation = input.targetElevationMslFt ?? 0;
  const accent = options.color ?? C.flightPath;

  // Build world-coordinate (xFt from start -> Target at targetXFt, zFt = AGL) series
  const groundRangeFt = (p.groundRangeNm ?? p.loftDistanceNm ?? p.bombRangeNm) * FT_PER_NM;
  const trackDownFt = mode === "DTOS" ? (p.trackingDownRangeNm ?? 0) * FT_PER_NM : 0;
  const pullUpPts = [];
  const bombPts = [];
  const semPts = [];
  let targetXFt = groundRangeFt;

  if (mode === "LOFT" || mode === "DTOS") {
    const pullSamples = result.visualization?.pullUpTrajectorySamples ?? result.pullUp?.samples ?? [];
    for (const s of pullSamples) {
      pullUpPts.push({ xFt: trackDownFt + s.groundFt, zFt: s.altitudeAglFt ?? (s.altitudeMslFt - elevation) });
    }
    const relX = pullUpPts.length ? pullUpPts[pullUpPts.length - 1].xFt : trackDownFt;
    const rawBomb = result.visualization?.bombTrajectorySamples ?? result.bomb?.samples ?? [];
    for (const b of rawBomb) {
      bombPts.push({ xFt: relX + b.xFt, zFt: Math.max(0, b.altitudeAglFt ?? (b.altitudeMslFt - elevation)) });
    }
    if (showSem) {
      const semSamples = result.visualization?.semPathSamples ?? result.sem?.samples ?? [];
      const conceptCut = result.sem?.conceptSemEndTimeSec ?? ((result.sem?.semEnd?.timeSec ?? 8) + 3);
      for (const s of semSamples) {
        if (s.timeSec > conceptCut + 0.05) break;
        semPts.push({ xFt: relX + s.downRangeFt, zFt: Math.max(0, s.altitudeAglFt ?? (s.altitudeMslFt - elevation)) });
      }
    }
  } else {
    // LEVEL: ensure a visible horizontal lead-in before Release
    const relAgl = p.effectiveReleaseAltitudeMslFt - elevation;
    const bombFt = p.bombRangeNm * FT_PER_NM;
    const leadFt = Math.max(groundRangeFt - bombFt, Math.min(3000, bombFt * 0.22));
    pullUpPts.push({ xFt: 0, zFt: relAgl }, { xFt: leadFt, zFt: relAgl });
    const relX = leadFt;
    targetXFt = leadFt + bombFt;
    for (let i = 0; i <= 24; i += 1) {
      const f = i / 24;
      bombPts.push({ xFt: relX + bombFt * f, zFt: Math.max(0, relAgl * (1 - f * f)) });
    }
  }

  let xMaxFt = Math.max(targetXFt, 1000);
  let yMaxFt = Math.max(p.resolvedInitialAltitudeMslFt - elevation, p.effectiveReleaseAltitudeMslFt - elevation, 1000);
  for (const pt of [...pullUpPts, ...bombPts, ...semPts]) {
    if (pt.xFt > xMaxFt) xMaxFt = pt.xFt;
    if (pt.zFt > yMaxFt) yMaxFt = pt.zFt;
  }

  const plotW = PLOT_RIGHT - PLOT_LEFT;
  // Use gentle vertical readability floor (never flatter than 1:4) so low-altitude 1,000 ft Lofts stay readable
  const scaleX = plotW / (xMaxFt * 1.04);
  const scaleY = Math.min(MAX_PLOT_H / (yMaxFt * 1.12), scaleX * 3.2);
  const plotH = Math.max(170, Math.min(MAX_PLOT_H, yMaxFt * 1.12 * scaleY));
  const groundY = PLOT_TOP + plotH;
  const xs = (xFt) => PLOT_LEFT + xFt * scaleX;
  const ys = (zFt) => groundY - zFt * scaleY;

  const lane1Y = groundY + 34;
  const lane2Y = groundY + 66;
  const HEIGHT = Math.round(lane2Y + 32);

  svg.replaceChildren();
  svg.setAttribute("viewBox", `0 0 ${WIDTH} ${HEIGHT}`);
  svg.style.aspectRatio = `${WIDTH} / ${HEIGHT}`;

  const root = svgNode("g", { "data-view": BDP_PROFILE_VIEW_V1_1B.id });
  svg.append(root);
  root.append(svgNode("rect", { x: 0, y: 0, width: WIDTH, height: HEIGHT, fill: SVG_DIAGRAM_COLORS_V0_1.background }));

  // Header title
  const condPrefix = options.aircraftNumber ? `#${options.aircraftNumber} · ` : "";
  const modeTitle = mode === "DTOS" ? "DTOS Profile" : mode === "LOFT" ? "Loft Profile" : "Level Profile";
  appendText(root, PLOT_LEFT, 32, `${condPrefix}${modeTitle}`, { anchor: "start", size: 15, weight: 900, color: "#0f172a" });

  // Horizontal altitude reference ticks
  const altStep = yMaxFt > 12000 ? 5000 : yMaxFt > 5000 ? 2000 : 1000;
  for (let z = altStep; z <= yMaxFt * 1.05; z += altStep) {
    const py = ys(z);
    if (py < PLOT_TOP - 8) continue;
    root.append(svgNode("line", { x1: PLOT_LEFT, y1: py, x2: PLOT_RIGHT, y2: py, stroke: "#e2e8f0", "stroke-width": 1 }));
    appendText(root, PLOT_LEFT - 10, py + 4, `${Math.round(z + elevation).toLocaleString()} ft`, { anchor: "end", size: 10.5, weight: 600, color: "#64748b" });
  }

  // Ground line
  root.append(svgNode("line", { x1: PLOT_LEFT - 16, y1: groundY, x2: PLOT_RIGHT + 16, y2: groundY, stroke: C.ground, "stroke-width": 2 }));

  // DTOS Dive Track segment
  if (mode === "DTOS") {
    const trackAgl = p.trackPointAltitudeMslFt - elevation;
    const pupAgl = p.pupAltitudeMslFt - elevation;
    drawPath(root, [{ x: xs(0), y: ys(trackAgl) }, { x: xs(trackDownFt), y: ys(pupAgl) }], {
      stroke: "#0284c7", "stroke-width": 3, "stroke-linecap": "round",
    });
    drawDot(root, xs(0), ys(trackAgl), "#0284c7", `Track ${formatFt(p.trackPointAltitudeMslFt)} ft`, -12, "start");
  }

  // Pull-up / Level segment
  const pullScreenPts = pullUpPts.map((pt) => ({ x: xs(pt.xFt), y: ys(pt.zFt) }));
  drawPath(root, pullScreenPts, {
    stroke: accent, "stroke-width": 3.2, "stroke-linecap": "round",
  });

  // SEM egress projection (only when SEM option is enabled)
  const semScreenPts = semPts.map((pt) => ({ x: xs(pt.xFt), y: ys(pt.zFt) }));
  if (showSem && semScreenPts.length >= 2) {
    drawPath(root, semScreenPts, {
      stroke: C.verticalTracking, "stroke-width": 2.4, "stroke-dasharray": "6 4", "stroke-linecap": "round", "data-profile-role": "sem-path",
    });
  }

  // Bomb trajectory (dashed per owner 2026-12-30)
  drawPath(root, bombPts.map((pt) => ({ x: xs(pt.xFt), y: ys(pt.zFt) })), {
    stroke: C.bomb, "stroke-width": 2.6, "stroke-dasharray": "6 5", "stroke-linecap": "round",
  });

  // Attach half-size (0.75× label font height) F-16 3D side view at maneuver end ONLY when SEM is checked (owner 2026-12-31).
  if (showSem) {
    const activeAcPts = semScreenPts.length >= 2 ? semScreenPts : pullScreenPts;
    if (activeAcPts.length >= 1) {
      const end = activeAcPts[activeAcPts.length - 1];
      let dx = 1;
      let dy = 0;
      for (let i = activeAcPts.length - 2; i >= 0; i -= 1) {
        const ddx = end.x - activeAcPts[i].x;
        const ddy = end.y - activeAcPts[i].y;
        if (Math.hypot(ddx, ddy) >= 0.5) { dx = ddx; dy = ddy; break; }
      }
      appendF16SideProfile(root, { x: end.x, y: end.y, dx, dy, fontSizePx: 11.5, heightRatio: 0.75 });
    }
  }

  // Target marker
  const tgtX = xs(targetXFt);
  root.append(svgNode("circle", { cx: tgtX, cy: groundY, r: 5.5, fill: "#dc2626", stroke: "#ffffff", "stroke-width": 1.6 }));
  appendText(root, tgtX, groundY - 12, "Target", { anchor: "middle", size: 11.5, weight: 800, color: "#dc2626" });

  // Station dots
  if (mode === "LOFT" || mode === "DTOS") {
    const pupAgl = p.pupAltitudeMslFt - elevation;
    const relPt = pullUpPts[pullUpPts.length - 1];
    drawDot(root, xs(trackDownFt), ys(pupAgl), "#d97706", mode === "DTOS" ? "Toss Pt" : "Loft Pt", 18, "middle");
    if (result.pullUp?.pullUpBottom) {
      const bot = result.pullUp.pullUpBottom;
      drawDot(root, xs(trackDownFt + bot.groundFt), ys(bot.altitudeAglFt), "#b45309", `Bottom ${formatFt(bot.altitudeMslFt)}`, 18, "middle");
    }
    if (relPt) {
      drawDot(root, xs(relPt.xFt), ys(relPt.zFt), accent, `Rel ${formatFt(p.effectiveReleaseAltitudeMslFt)}`, -12, "middle");
    }
    if (result.bomb?.apex && relPt) {
      const bx = xs(relPt.xFt + result.bomb.apex.downRangeNm * FT_PER_NM);
      const by = ys(result.bomb.apex.altitudeAglFt);
      drawDot(root, bx, by, C.bomb, `Bomb Apex ${formatFt(p.bombApexAltitudeMslFt)}`, -11, "middle");
    }
    if (showSem && result.sem?.aircraftApex && relPt) {
      const ax = xs(relPt.xFt + result.sem.aircraftApex.downRangeNm * FT_PER_NM);
      const ay = ys(result.sem.aircraftApex.altitudeAglFt);
      const apexName = mode === "DTOS" ? "Toss Apex" : "Loft Apex";
      drawDot(root, ax, ay, C.verticalTracking, `${apexName} ${formatFt(result.sem.aircraftApex.altitudeMslFt)}`, -11, "end");
    }
  } else {
    const relPt = pullUpPts[pullUpPts.length - 1];
    if (relPt) drawDot(root, xs(relPt.xFt), ys(relPt.zFt), accent, `Rel ${formatFt(p.effectiveReleaseAltitudeMslFt)}`, -18, "middle");
  }

  // Bottom chained ground dimensions
  if (mode === "LOFT") {
    const relX = pullUpPts.length ? xs(pullUpPts[pullUpPts.length - 1].xFt) : PLOT_LEFT;
    appendHorizontalDimension(root, { x1: xs(0), x2: relX, y: lane1Y, title: `Pull-up ${formatNm(p.pullUpGroundNm)} NM`, color: accent, titleSize: 11 });
    appendHorizontalDimension(root, { x1: relX, x2: tgtX, y: lane1Y, title: `Bomb Range ${formatNm(p.bombRangeNm)} NM`, color: C.bomb, titleSize: 11 });
    appendHorizontalDimension(root, { x1: xs(0), x2: tgtX, y: lane2Y, title: `Loft Distance ${formatNm(p.loftDistanceNm)} NM · Min Target Range (S) ${formatNm(p.minTargetRangeSlantNm)} NM`, color: "#0f172a", titleSize: 11.5 });
  } else if (mode === "DTOS") {
    const pupX = xs(trackDownFt);
    const relX = pullUpPts.length ? xs(pullUpPts[pullUpPts.length - 1].xFt) : pupX;
    appendHorizontalDimension(root, { x1: xs(0), x2: pupX, y: lane1Y, title: `Track ${formatNm(p.trackingDownRangeNm)} NM`, color: "#0284c7", titleSize: 10.5 });
    appendHorizontalDimension(root, { x1: pupX, x2: relX, y: lane1Y, title: `Pull-up ${formatNm(p.pullUpGroundNm)} NM`, color: accent, titleSize: 10.5 });
    appendHorizontalDimension(root, { x1: relX, x2: tgtX, y: lane1Y, title: `Bomb ${formatNm(p.bombRangeNm)} NM`, color: C.bomb, titleSize: 10.5 });
    appendHorizontalDimension(root, { x1: xs(0), x2: tgtX, y: lane2Y, title: `MAP ${formatNm(p.groundRangeNm)} NM · Toss Dist ${formatNm(p.tossDistanceNm)} NM · Min Target Range (S) ${formatNm(p.minTargetRangeSlantNm)} NM`, color: "#0f172a", titleSize: 11 });
  } else {
    const relX = pullUpPts.length ? xs(pullUpPts[pullUpPts.length - 1].xFt) : PLOT_LEFT;
    appendHorizontalDimension(root, { x1: relX, x2: tgtX, y: lane1Y, title: `Bomb Range ${formatNm(p.bombRangeNm)} NM`, color: C.bomb, titleSize: 11.5 });
  }

  const legend = [
    ...(mode === "DTOS" ? [{ label: "Dive Tracking", color: "#0284c7" }] : []),
    { label: mode === "LEVEL" ? "Level Path" : "Pull-up / Delivery", color: accent },
    { label: "Bomb trajectory", color: C.bomb, dashed: true },
    ...(showSem && semPts.length >= 2 ? [{ label: "SEM egress", color: C.verticalTracking, dashed: true }] : []),
  ];
  const legendNotes = [
    ...metrics.left.map((it) => `${it.label}: ${it.value}`),
    ...metrics.right.map((it) => `${it.label}: ${it.value}`),
  ];

  return { mode, showSem, metrics, legend, legendNotes, legendColumns: 2 };
}

function extractTargetAlignedProfile(entry, showSem) {
  const result = entry.result;
  const p = result.public;
  const input = result.canonicalInputs;
  const mode = p.deliveryMode ?? result.deliveryMode ?? (input.diveAngleDeg === 0 ? "LEVEL" : "DIVE");
  const elevation = input.targetElevationMslFt ?? 0;

  const deliveryPts = [];
  const bombPts = [];
  const semPts = [];
  const stations = [];
  let releasePt = null;

  if (mode === "DIVE") {
    const groundRangeFt = (p.groundRangeNm ?? p.bombRangeNm) * FT_PER_NM;
    const downRangeFt = (p.downRangeTravelNm ?? 0) * FT_PER_NM;
    const relX = -groundRangeFt + downRangeFt;
    const trackPt = { xFt: -groundRangeFt, zFt: p.trackPointAltitudeMslFt - elevation };
    releasePt = { xFt: relX, zFt: p.effectiveReleaseAltitudeMslFt - elevation };
    deliveryPts.push(trackPt, releasePt);
    stations.push({ ...trackPt, kind: "track" });
    const rawBomb = result.visualization?.bombTrajectorySamples ?? [];
    for (const s of rawBomb) {
      bombPts.push({ xFt: relX + s.downRangeNm * FT_PER_NM, zFt: Math.max(0, s.altitudeAglFt) });
    }
    if (showSem && (input.diveAngleDeg ?? 0) > 10) {
      const rawSem = result.visualization?.semPathSamples ?? [];
      const fragment = p.fragment;
      const levelOff = rawSem.filter((s) => s.phase === "pull").at(-1) ?? null;
      const semLimitFromTrack = fragment
        ? Math.max(groundRangeFt + fragment.radiusFt * 1.15, levelOff ? downRangeFt + levelOff.downRangeNm * FT_PER_NM : 0)
        : Infinity;
      const semLimitX = semLimitFromTrack - groundRangeFt;
      for (let i = 0; i < rawSem.length; i += 1) {
        const xFt = relX + rawSem[i].downRangeNm * FT_PER_NM;
        const zFt = Math.max(0, rawSem[i].altitudeAglFt);
        if (xFt <= semLimitX) {
          semPts.push({ xFt, zFt });
          continue;
        }
        if (i > 0) {
          const prev = rawSem[i - 1];
          const px = relX + prev.downRangeNm * FT_PER_NM;
          const pz = Math.max(0, prev.altitudeAglFt);
          const k = Math.abs(xFt - px) > 1e-6 ? (semLimitX - px) / (xFt - px) : 0;
          semPts.push({ xFt: semLimitX, zFt: pz + (zFt - pz) * k });
        }
        break;
      }
    }
  } else if (mode === "LOFT" || mode === "DTOS") {
    const groundRangeFt = (p.groundRangeNm ?? p.loftDistanceNm) * FT_PER_NM;
    const trackDownFt = mode === "DTOS" ? (p.trackingDownRangeNm ?? 0) * FT_PER_NM : 0;
    if (mode === "DTOS") {
      const trackPt = { xFt: -groundRangeFt, zFt: p.trackPointAltitudeMslFt - elevation };
      deliveryPts.push(trackPt);
      stations.push({ ...trackPt, kind: "track" });
    }
    const pupPt = { xFt: -groundRangeFt + trackDownFt, zFt: p.pupAltitudeMslFt - elevation };
    stations.push({ ...pupPt, kind: mode === "DTOS" ? "toss" : "loft" });
    const pullSamples = result.visualization?.pullUpTrajectorySamples ?? result.pullUp?.samples ?? [];
    for (const s of pullSamples) {
      deliveryPts.push({ xFt: -groundRangeFt + trackDownFt + s.groundFt, zFt: s.altitudeAglFt ?? (s.altitudeMslFt - elevation) });
    }
    if (!pullSamples.length) deliveryPts.push(pupPt);
    releasePt = deliveryPts[deliveryPts.length - 1];
    const relX = releasePt.xFt;
    const rawBomb = result.visualization?.bombTrajectorySamples ?? result.bomb?.samples ?? [];
    for (const b of rawBomb) {
      bombPts.push({ xFt: relX + b.xFt, zFt: Math.max(0, b.altitudeAglFt ?? (b.altitudeMslFt - elevation)) });
    }
    if (showSem) {
      const semSamples = result.visualization?.semPathSamples ?? result.sem?.samples ?? [];
      const conceptCut = result.sem?.conceptSemEndTimeSec ?? ((result.sem?.semEnd?.timeSec ?? 8) + 3);
      for (const s of semSamples) {
        if (s.timeSec > conceptCut + 0.05) break;
        semPts.push({ xFt: relX + s.downRangeFt, zFt: Math.max(0, s.altitudeAglFt ?? (s.altitudeMslFt - elevation)) });
      }
    }
  } else {
    // LEVEL
    const bombFt = (p.bombRangeNm ?? 0) * FT_PER_NM;
    const relAgl = p.effectiveReleaseAltitudeMslFt - elevation;
    const leadFt = Math.max((p.groundRangeNm ?? p.bombRangeNm ?? 0) * FT_PER_NM - bombFt, Math.min(3000, bombFt * 0.22));
    releasePt = { xFt: -bombFt, zFt: relAgl };
    deliveryPts.push({ xFt: -bombFt - leadFt, zFt: relAgl }, releasePt);
    const rawBomb = result.visualization?.bombTrajectorySamples ?? [];
    if (rawBomb.length >= 2) {
      for (const b of rawBomb) {
        const dx = b.downRangeNm != null ? b.downRangeNm * FT_PER_NM : (b.xFt ?? 0);
        bombPts.push({ xFt: -bombFt + dx, zFt: Math.max(0, b.altitudeAglFt ?? (b.altitudeMslFt - elevation)) });
      }
    } else {
      for (let i = 0; i <= 24; i += 1) {
        const f = i / 24;
        bombPts.push({ xFt: -bombFt + bombFt * f, zFt: Math.max(0, relAgl * (1 - f * f)) });
      }
    }
  }

  return { entry, mode, elevation, deliveryPts, bombPts, semPts, stations, releasePt };
}

/**
 * Target-aligned multi-condition 2D Profile Overlap View (owner 2026-12-31).
 * Uses per-condition aircraft colors (#1-#4); solid = delivery path, dashed = bomb trajectory,
 * short-dashed = SEM egress (only when showSem is true, with half-size 0.75x F-16 at maneuver end).
 */
export function renderBdpOverlapProfileViewV1_1b(svg, entries, options = {}) {
  if (!(svg instanceof SVGElement)) throw new TypeError("svg must be an SVGElement");
  const showSem = options.showSem === true;
  const validEntries = Array.isArray(entries)
    ? entries.filter((e) => e?.result?.public && e?.result?.canonicalInputs)
    : [];

  if (!validEntries.length) {
    const emptyH = 220;
    svg.replaceChildren();
    svg.setAttribute("viewBox", `0 0 ${WIDTH} ${emptyH}`);
    svg.style.aspectRatio = `${WIDTH} / ${emptyH}`;
    const root = svgNode("g", { "data-view": "bdp-profile-overlap-v1.1b" });
    root.append(svgNode("rect", { x: 0, y: 0, width: WIDTH, height: emptyH, fill: SVG_DIAGRAM_COLORS_V0_1.background }));
    appendText(root, WIDTH / 2, emptyH / 2, "표시할 조건(#1–#4)을 선택하세요", { anchor: "middle", size: 14, weight: 700, color: "#64748b" });
    svg.append(root);
    return { entryCount: 0, showSem, legend: [], legendNotes: [], legendColumns: 2 };
  }

  const series = validEntries.map((entry) => extractTargetAlignedProfile(entry, showSem));

  let xMinFt = -1000;
  let xMaxFt = 0;
  let yMaxFt = 1000;
  for (const s of series) {
    for (const pt of [...s.deliveryPts, ...s.bombPts, ...s.semPts]) {
      if (pt.xFt < xMinFt) xMinFt = pt.xFt;
      if (pt.xFt > xMaxFt) xMaxFt = pt.xFt;
      if (pt.zFt > yMaxFt) yMaxFt = pt.zFt;
    }
  }

  const rawSpanX = Math.max(1000, xMaxFt - xMinFt);
  const padLeft = rawSpanX * 0.05;
  const padRight = Math.max(rawSpanX * 0.05, 450);
  const xStartFt = xMinFt - padLeft;
  const xEndFt = xMaxFt + padRight;
  const xSpanFt = xEndFt - xStartFt;

  const plotW = PLOT_RIGHT - PLOT_LEFT;
  const allDive = series.every((s) => s.mode === "DIVE");
  const scaleX = plotW / xSpanFt;
  const maxStretch = allDive ? 1.0 : 3.2;
  const scaleY = Math.min(MAX_PLOT_H / (yMaxFt * 1.15), scaleX * maxStretch);
  const plotH = Math.max(190, Math.min(MAX_PLOT_H, yMaxFt * 1.15 * scaleY));
  const groundY = PLOT_TOP + plotH;
  const xs = (xFt) => PLOT_LEFT + (xFt - xStartFt) * scaleX;
  const ys = (zFt) => groundY - zFt * scaleY;
  const HEIGHT = Math.round(groundY + 56);

  svg.replaceChildren();
  svg.setAttribute("viewBox", `0 0 ${WIDTH} ${HEIGHT}`);
  svg.style.aspectRatio = `${WIDTH} / ${HEIGHT}`;

  const root = svgNode("g", { "data-view": "bdp-profile-overlap-v1.1b", "data-show-sem": String(showSem) });
  svg.append(root);
  root.append(svgNode("rect", { x: 0, y: 0, width: WIDTH, height: HEIGHT, fill: SVG_DIAGRAM_COLORS_V0_1.background }));

  const condListText = series.map((s) => `#${s.entry.number}`).join(" · ");
  const titleSuffix = showSem ? " · SEM On" : "";
  appendText(root, PLOT_LEFT, 32, `2D Profile Overlap (${condListText}${titleSuffix})`, {
    anchor: "start", size: 15, weight: 900, color: "#0f172a",
  });
  const ratio = scaleY / scaleX;
  if (ratio > 1.05) {
    appendText(root, PLOT_RIGHT, 32, `Target-aligned · Vertical ${ratio.toFixed(1)}×`, {
      anchor: "end", size: 11, weight: 700, color: "#64748b",
    });
  } else {
    appendText(root, PLOT_RIGHT, 32, "Target-aligned · 1:1 true angles", {
      anchor: "end", size: 11, weight: 700, color: "#64748b",
    });
  }

  // Elevation handling: MSL when all selected conditions share Target elevation, else AGL
  const refElev = series[0].elevation;
  const sharedElev = series.every((s) => Math.abs(s.elevation - refElev) <= 1);
  const altStep = yMaxFt > 14000 ? 5000 : yMaxFt > 6000 ? 2000 : 1000;
  for (let z = altStep; z <= yMaxFt * 1.08; z += altStep) {
    const py = ys(z);
    if (py < PLOT_TOP - 8) continue;
    root.append(svgNode("line", { x1: PLOT_LEFT, y1: py, x2: PLOT_RIGHT, y2: py, stroke: "#e2e8f0", "stroke-width": 1 }));
    const labelAlt = sharedElev ? `${Math.round(z + refElev).toLocaleString()} ft` : `+${Math.round(z).toLocaleString()} ft`;
    appendText(root, PLOT_LEFT - 10, py + 4, labelAlt, { anchor: "end", size: 10.5, weight: 600, color: "#64748b" });
  }

  // Vertical NM range grid ticks relative to Target (x = 0)
  const spanNm = xSpanFt / FT_PER_NM;
  const nmSteps = [0.25, 0.5, 1, 2, 5, 10];
  const stepNm = nmSteps.find((st) => spanNm / st <= 8) ?? 10;
  const stepFt = stepNm * FT_PER_NM;
  const firstTick = Math.ceil(xStartFt / stepFt) * stepFt;
  for (let xFt = firstTick; xFt <= xEndFt; xFt += stepFt) {
    if (Math.abs(xFt) < 1) continue;
    const px = xs(xFt);
    if (px < PLOT_LEFT + 6 || px > PLOT_RIGHT - 6) continue;
    root.append(svgNode("line", { x1: px, y1: PLOT_TOP, x2: px, y2: groundY, stroke: "#f1f5f9", "stroke-width": 1 }));
    const distNm = Math.abs(xFt) / FT_PER_NM;
    const lbl = `${Number.isInteger(distNm) ? distNm : distNm.toFixed(1)} NM`;
    appendText(root, px, groundY + 18, lbl, { anchor: "middle", size: 10.5, weight: 600, color: "#64748b" });
  }

  // Ground line
  root.append(svgNode("line", { x1: PLOT_LEFT - 16, y1: groundY, x2: PLOT_RIGHT + 16, y2: groundY, stroke: C.ground, "stroke-width": 2 }));

  // Draw each selected condition in its aircraft color
  const placedTags = [];
  for (const s of series) {
    const color = s.entry.color ?? C.flightPath;
    const num = s.entry.number;
    const delScreen = s.deliveryPts.map((pt) => ({ x: xs(pt.xFt), y: ys(pt.zFt) }));
    const bombScreen = s.bombPts.map((pt) => ({ x: xs(pt.xFt), y: ys(pt.zFt) }));
    const semScreen = s.semPts.map((pt) => ({ x: xs(pt.xFt), y: ys(pt.zFt) }));

    // Delivery path (solid bold)
    drawPath(root, delScreen, {
      stroke: color, "stroke-width": 2.8, "stroke-linecap": "round",
      "data-overlap-role": "delivery", "data-cond": String(num),
    });

    // Bomb trajectory (dashed)
    drawPath(root, bombScreen, {
      stroke: color, "stroke-width": 2.0, "stroke-dasharray": "6 5", "stroke-opacity": 0.88, "stroke-linecap": "round",
      "data-overlap-role": "bomb", "data-cond": String(num),
    });

    // SEM egress (short-dashed, only when showSem is true)
    if (showSem && semScreen.length >= 2) {
      drawPath(root, semScreen, {
        stroke: color, "stroke-width": 2.2, "stroke-dasharray": "3 3", "stroke-opacity": 0.82, "stroke-linecap": "round",
        "data-overlap-role": "sem", "data-cond": String(num),
      });
    }

    // Track / Loft / Toss station dots
    for (const st of s.stations) {
      root.append(svgNode("circle", {
        cx: xs(st.xFt).toFixed(1), cy: ys(st.zFt).toFixed(1), r: 3.3,
        fill: "#ffffff", stroke: color, "stroke-width": 1.8, "data-cond": String(num),
      }));
    }

    // Release dot & condition tag #n (with vertical anti-collision stagger)
    if (s.releasePt) {
      const rx = xs(s.releasePt.xFt);
      const ry = ys(s.releasePt.zFt);
      root.append(svgNode("circle", {
        cx: rx.toFixed(1), cy: ry.toFixed(1), r: 4.4,
        fill: color, stroke: "#ffffff", "stroke-width": 1.6,
        "data-overlap-role": "release", "data-cond": String(num),
      }));
      let ty = ry - 10;
      for (const prev of placedTags) {
        if (Math.abs(prev.x - rx) < 28 && Math.abs(prev.y - ty) < 14) {
          ty = prev.y - 14;
        }
      }
      if (ty < PLOT_TOP + 8) ty = ry + 16;
      placedTags.push({ x: rx, y: ty });
      const tag = svgNode("text", {
        x: rx.toFixed(1), y: ty.toFixed(1),
        "text-anchor": "middle", "font-size": 11.5, "font-weight": 850,
        "font-family": "system-ui, sans-serif",
        fill: color, stroke: "#ffffff", "stroke-width": 3, "paint-order": "stroke",
        "data-overlap-role": "cond-tag", "data-cond": String(num),
      }, `#${num}`);
      root.append(tag);
    }

    // Half-size F-16 at maneuver end ONLY when showSem is true
    if (showSem) {
      const activeAcPts = semScreen.length >= 2 ? semScreen : delScreen;
      if (activeAcPts.length >= 1) {
        const end = activeAcPts[activeAcPts.length - 1];
        let dx = 1;
        let dy = 0;
        for (let i = activeAcPts.length - 2; i >= 0; i -= 1) {
          const ddx = end.x - activeAcPts[i].x;
          const ddy = end.y - activeAcPts[i].y;
          if (Math.hypot(ddx, ddy) >= 0.5) { dx = ddx; dy = ddy; break; }
        }
        const f16 = appendF16SideProfile(root, { x: end.x, y: end.y, dx, dy, fontSizePx: 11.5, heightRatio: 0.75 });
        if (f16) f16.setAttribute("data-cond", String(num));
      }
    }
  }

  // Target marker at x = 0 on ground
  const tgtX = xs(0);
  root.append(svgNode("circle", { cx: tgtX.toFixed(1), cy: groundY.toFixed(1), r: 5.5, fill: "#dc2626", stroke: "#ffffff", "stroke-width": 1.6 }));
  appendText(root, tgtX, groundY + 18, "Target", { anchor: "middle", size: 11.5, weight: 800, color: "#dc2626" });

  const legend = [
    ...series.map((s) => ({
      label: `#${s.entry.number} ${s.entry.modeLabel ?? s.mode}`,
      color: s.entry.color ?? C.flightPath,
    })),
    { label: "Solid: Flight path · Dashed: Bomb", color: "#475569", dashed: true },
    ...(showSem ? [{ label: "Dotted: SEM egress + F-16", color: "#475569", dashed: true }] : []),
  ];
  const legendNotes = series.map((s) => {
    const p = s.entry.result.public;
    const dist = s.mode === "LOFT" ? `Loft ${formatNm(p.loftDistanceNm)} NM`
      : s.mode === "DTOS" ? `MAP ${formatNm(p.groundRangeNm)} NM`
      : s.mode === "DIVE" ? `MAP ${formatNm(p.groundRangeNm)} NM`
      : `Bomb ${formatNm(p.bombRangeNm)} NM`;
    return `#${s.entry.number} ${s.entry.modeLabel ?? s.mode}: Rel ${formatFt(p.effectiveReleaseAltitudeMslFt)} ft · Bomb ${formatNm(p.bombRangeNm)} NM · ${dist}`;
  });

  return { entryCount: series.length, showSem, legend, legendNotes, legendColumns: 2 };
}
