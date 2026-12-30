import { renderCommonZDiagram } from "../../../../common/diagram/z-diagram/z-diagram-v1.1.mjs?v=1.1";
import { formatDeg, formatFt, formatNm, formatSec } from "../../../../common/ui/display-precision-v1.1.mjs?v=1.1";
import { bdpZLowerColumns, buildBdpZDiagramData, renderBdpZDiagram } from "./bdp-z-diagram-v1.1.mjs?v=1.1";

const FT_PER_NM = 6076.11549;

export const BDP_Z_DIAGRAM_V1_1B = Object.freeze({
  id: "bdp-z-diagram-v1.1b",
  version: "1.1b",
  supportedModes: Object.freeze(["DIVE", "DTOS"]),
});

function renderUnavailable(svg, headingText, noteText) {
  const root = svg.querySelector("g") ?? svg;
  root.replaceChildren();
  svg.setAttribute("viewBox", "0 0 650 220");
  svg.style.aspectRatio = "650 / 220";
  const ns = "http://www.w3.org/2000/svg";
  const heading = document.createElementNS(ns, "text");
  heading.setAttribute("x", "325");
  heading.setAttribute("y", "82");
  heading.setAttribute("text-anchor", "middle");
  heading.setAttribute("font-size", "24");
  heading.setAttribute("font-weight", "900");
  heading.setAttribute("fill", "#0f172a");
  heading.textContent = headingText;
  const note = document.createElementNS(ns, "text");
  note.setAttribute("x", "325");
  note.setAttribute("y", "132");
  note.setAttribute("text-anchor", "middle");
  note.setAttribute("font-size", "16");
  note.setAttribute("font-weight", "750");
  note.setAttribute("fill", "#475569");
  note.textContent = noteText;
  root.append(heading, note);
}

/**
 * Build Z-Diagram data for any BDP v1.1b result:
 * - DIVE: exact Official v1.1 Z-Diagram
 * - DTOS: same Z-Diagram graphic (no extra drawing lines), Toss Start Altitude appended as final row
 * - LEVEL / LOFT: not applicable (Z-Diagram shown for Dive and DTOS only, owner 2026-12-29)
 */
export function buildBdpZDiagramDataV1_1b(result) {
  if (!result?.public || !result?.canonicalInputs) throw new TypeError("BDP result is required");
  const mode = result.public.deliveryMode ?? result.deliveryMode ?? (result.canonicalInputs.diveAngleDeg === 0 ? "LEVEL" : "DIVE");

  if (mode === "DIVE") {
    return { mode, ...buildBdpZDiagramData(result) };
  }
  if (mode !== "DTOS") {
    return {
      mode,
      supported: false,
      reason: mode === "LOFT" ? "LOFT_NO_Z_DIAGRAM" : "LEVEL_NO_Z_DIAGRAM",
      profileTitle: mode === "LOFT" ? `${Math.round(result.public.targetLoftAngleDeg ?? 0)}° Loft` : "Level",
    };
  }

  const input = result.canonicalInputs;
  const p = result.public;
  const initialAglFt = p.resolvedInitialAltitudeMslFt - input.targetElevationMslFt;
  const rollInRangeFt = (p.rollInRangeNm ?? p.groundRangeNm) * FT_PER_NM;
  const initialSlantFt = Math.hypot(initialAglFt, rollInRangeFt);

  return {
    mode: "DTOS",
    supported: true,
    profileTitle: `${Math.round(input.diveAngleDeg)}° DTOS`,
    beTitle: "",
    initialKcas: p.resolvedInitialSpeedKcas,
    initialMsl: p.resolvedInitialAltitudeMslFt,
    diveAngle: input.diveAngleDeg,
    rollInRangeFt,
    slantFt: initialSlantFt,
    groundFt: p.groundRangeNm * FT_PER_NM,
    releaseMsl: p.effectiveReleaseAltitudeMslFt,
    releaseKcas: p.releaseSpeedKcas,
    nltMsl: undefined,
    minAltMsl: p.minAltMslFt,
    rollInLead: p.leadAngleDeg ?? 0,
    rollInAngleOff: p.rollInAngleOffDeg ?? input.angleOffDeg ?? 0,
    labels: {
      rollInAngleOff: "Roll-in Angle Off",
      rollInRange: "Roll-in Range",
      groundRange: "MAP",
      aimOffAngle: "IAA",
      releaseAltitude: "Release Altitude",
      rollInLead: "Roll-in Lead Angle",
    },
    aimOffAngle: undefined,
    trackingTime: p.trackingTimeSec,
    rollInToImpactTime: (p.rollInTimeSec ?? 0) + (p.trackingTimeSec ?? 0) + (p.pullUpTimeSec ?? 0) + (p.bombTofSec ?? 0),
    tossStartAltitudeMslFt: p.pupAltitudeMslFt,
  };
}

export function dtosZLowerColumns(result) {
  const p = result.public;
  const input = result.canonicalInputs;
  return {
    left: [
      { label: "Angle Off", value: `${formatDeg(input.angleOffDeg ?? 0)}°` },
      ...(Number.isFinite(p.leadAngleDeg) ? [{ label: "Roll-in Lead Angle", value: `${formatDeg(p.leadAngleDeg)}°` }] : []),
      { label: "MAP", value: `${formatNm(p.groundRangeNm)} NM` },
      { label: "Toss Distance", value: `${formatNm(p.tossDistanceNm ?? p.loftDistanceNm)} NM` },
    ],
    right: [
      { label: "Tracking Time", value: `${formatSec(p.trackingTimeSec)} s` },
      { label: "Bomb TOF", value: `${formatSec(p.bombTofSec)} s` },
      // Owner 2026-12-29: append Toss Start Altitude as the final row of DTOS Z-Diagram
      { label: "Toss Start Altitude", value: `${formatFt(p.pupAltitudeMslFt)} ft MSL` },
    ],
  };
}

export function renderBdpZDiagramV1_1b(svg, result) {
  if (!(svg instanceof SVGElement)) throw new TypeError("svg must be an SVGElement");
  const mode = result?.public?.deliveryMode ?? result?.deliveryMode ?? (result?.canonicalInputs?.diveAngleDeg === 0 ? "LEVEL" : "DIVE");
  if (mode === "DIVE") {
    return renderBdpZDiagram(svg, result);
  }
  const data = buildBdpZDiagramDataV1_1b(result);
  if (!data.supported) {
    renderUnavailable(
      svg,
      data.profileTitle,
      mode === "LOFT" ? "Loft profile · Z-Diagram applies to Dive and DTOS only" : "Level profile · Z-Diagram applies to Dive and DTOS only",
    );
    return data;
  }
  // Keep Common Z graphic untouched; append Toss Start Altitude in the lower block's final row.
  renderCommonZDiagram(svg, {
    ...data,
    uniformBodyText: true,
    compactAngleLabels: false,
    lowerColumns: dtosZLowerColumns(result),
  });
  return data;
}

export { bdpZLowerColumns };
