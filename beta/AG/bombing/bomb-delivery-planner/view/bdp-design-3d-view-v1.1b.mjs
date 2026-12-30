import { svgNode } from "../../../../common/diagram/svg-primitives-v1.1.mjs?v=1.1";
import { BDP_F16_MESH_V0_1 as aircraftMesh } from "./bdp-f16-mesh-v1.1.mjs?v=1.1";
import {
  aircraftStateAtV1_1b,
  BDP_DESIGN_EVENTS,
  bombStateAtV1_1b,
  resolveDesignWindow,
} from "./bdp-flight-path-v1.1b.mjs?v=1.1";

// BDP v1.1.b Design 3D View (owner 2026-12-29):
// - Camera presets: SLANT (3D perspective, free orbit/zoom/pan), TOP (orthographic plan view),
//   SIDE (orthographic Attack-Heading side profile, true angles).
// - Overlays selected Conditions (#1..#4) aligned on shared Target (0, 0, 0) & Attack Heading (+y).
// - Clips drawing & playback strictly to [startEvent, endEvent] (Roll-in -3 s, Bomb Release, Bomb Impact, SEM).
// - Playback modes: SIMULTANEOUS (all start together at Start) and SEQUENTIAL (#1 -> #2 -> #3 -> #4,
//   retaining completed paths as overlap).
// Pure display renderer: no calculation beyond camera projection and time interpolation.

const FT_PER_NM = 6076.11549;
const DEG = Math.PI / 180;
const M_TO_FT = 3.280839895;

export const BDP_DESIGN_3D_V1_1B = Object.freeze({
  id: "bdp-design-3d-view-v1.1b",
  version: "1.1b",
  views: Object.freeze(["SLANT", "TOP", "SIDE"]),
  playModes: Object.freeze(["SIMULTANEOUS", "SEQUENTIAL"]),
  canvas: Object.freeze({ width: 920, height: 520 }),
  defaultOrbit: Object.freeze({ azimuthDeg: 55, elevationDeg: 18 }),
  elevationLimitsDeg: Object.freeze([0, 90]),
  unflownOpacity: 0.24,
});

export const CONDITION_COLORS = Object.freeze({
  1: "#2563eb",
  2: "#7c3aed",
  3: "#0f766e",
  4: "#c2410c",
});

function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function norm(a) { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; }

function clipSamplesByWindow(samples, t0, t1, interpolator) {
  if (!samples?.length) return [];
  const first = samples[0].t;
  const last = samples[samples.length - 1].t;
  const a = Math.max(first, t0);
  const b = Math.min(last, t1);
  if (b < a - 1e-6) return [];
  const out = [];
  if (interpolator) out.push(interpolator(a));
  for (const s of samples) {
    if (s.t > a + 1e-5 && s.t < b - 1e-5) out.push(s);
  }
  if (interpolator && b > a + 1e-5) out.push(interpolator(b));
  return out;
}

/**
 * Compute playback timeline & per-condition active local time for SIMULTANEOUS or SEQUENTIAL play.
 * Returns { totalDurationSec, items: [{ entry, window, startClock, endClock, localTime, state }] }
 */
export function computeDesignPlaybackState(entries, {
  startEvent = BDP_DESIGN_EVENTS.ROLL_IN_MINUS_3,
  endEvent = BDP_DESIGN_EVENTS.SEM,
  playMode = "SIMULTANEOUS",
  clockSec = null,
} = {}) {
  const valid = (entries ?? []).filter((e) => e?.path);
  let cursor = 0;
  let maxSpan = 0;
  const items = valid.map((entry) => {
    const win = resolveDesignWindow(entry.path, startEvent, endEvent);
    const startClock = playMode === "SEQUENTIAL" ? cursor : 0;
    const endClock = startClock + win.spanSec;
    if (playMode === "SEQUENTIAL") cursor = endClock;
    else maxSpan = Math.max(maxSpan, win.spanSec);

    let localTime = null;
    let status = "STATIC"; // STATIC | WAITING | ACTIVE | DONE
    if (clockSec !== null && Number.isFinite(clockSec)) {
      if (clockSec < startClock - 1e-6) {
        status = "WAITING";
        localTime = win.startSec;
      } else if (clockSec >= endClock - 1e-6) {
        status = "DONE";
        localTime = win.endSec;
      } else {
        status = "ACTIVE";
        localTime = win.startSec + (clockSec - startClock);
      }
    }
    return { entry, window: win, startClock, endClock, localTime, status };
  });
  const totalDurationSec = playMode === "SEQUENTIAL" ? cursor : maxSpan;
  return { totalDurationSec: Math.max(0.5, totalDurationSec), items };
}

function buildCamera({ viewMode, orbit, zoom = 1, pan = { x: 0, y: 0 }, bounds, width, height }) {
  const cx = (bounds.minX + bounds.maxX) / 2;
  const cy = (bounds.minY + bounds.maxY) / 2;
  const cz = (bounds.minZ + bounds.maxZ) / 2;
  const dx = Math.max(2500, bounds.maxX - bounds.minX);
  const dy = Math.max(4000, bounds.maxY - bounds.minY);
  const dz = Math.max(1500, bounds.maxZ - bounds.minZ);
  const radius = Math.max(3000, Math.hypot(dx, dy, dz) * 0.56);

  if (viewMode === "TOP") {
    // Orthographic Top View: +y (Attack Heading) points UP, +x points RIGHT
    const spanX = dx * 1.18;
    const spanY = dy * 1.18;
    const scale = Math.min((width - 90) / spanX, (height - 80) / spanY) * zoom;
    const proj = ([x, y]) => ({
      x: width / 2 + (x - cx) * scale + pan.x,
      y: height / 2 - (y - cy) * scale + pan.y,
      depth: 0,
    });
    return { proj, scale, radius, center: [cx, cy, cz], eye: [cx, cy, cz + radius * 3], ortho: true };
  }

  if (viewMode === "SIDE") {
    // Orthographic Side View: +y (Attack Heading) points LEFT -> RIGHT, +z (Altitude) points UP
    const spanY = dy * 1.16;
    const spanZ = Math.max(dz * 1.28, spanY * 0.12);
    const scale = Math.min((width - 100) / spanY, (height - 100) / spanZ) * zoom;
    const groundBiasY = height * 0.80;
    const proj = ([, y, z]) => ({
      x: width / 2 + (y - cy) * scale + pan.x,
      y: groundBiasY - (z - Math.max(0, bounds.minZ)) * scale + pan.y,
      depth: 0,
    });
    return { proj, scale, radius, center: [cx, cy, cz], eye: [cx + radius * 3, cy, cz], ortho: true };
  }

  // SLANT perspective camera (azimuth measured from -y toward +x, elevation in [0, 90])
  const az = (orbit?.azimuthDeg ?? BDP_DESIGN_3D_V1_1B.defaultOrbit.azimuthDeg) * DEG;
  const el = Math.max(0, Math.min(90, orbit?.elevationDeg ?? BDP_DESIGN_3D_V1_1B.defaultOrbit.elevationDeg)) * DEG;
  const dist = radius * 2.55;
  const eye = [
    cx + dist * Math.cos(el) * Math.sin(az),
    cy - dist * Math.cos(el) * Math.cos(az),
    cz + dist * Math.sin(el),
  ];
  const target = [cx, cy, cz];
  const forward = norm(sub(target, eye));
  const worldUp = Math.abs(forward[2]) > 0.99 ? [0, 1, 0] : [0, 0, 1];
  const right = norm(cross(forward, worldUp));
  const up = cross(right, forward);
  const fovDeg = 38;
  const focal = (height / 2 / Math.tan((fovDeg * DEG) / 2)) * zoom;

  const proj = (p) => {
    const d = sub(p, eye);
    const rx = dot(d, right);
    const ry = dot(d, up);
    const rz = dot(d, forward);
    if (rz < 50) return null;
    return {
      x: width / 2 + (focal * rx) / rz + pan.x,
      y: height / 2 - (focal * ry) / rz + pan.y,
      depth: rz,
    };
  };
  return { proj, scale: focal / dist, radius, center: target, eye, right, up, forward, ortho: false };
}

function aircraftWorldAxes(state) {
  const h = (state.headingDeg ?? 0) * DEG;
  const g = (state.fpaDeg ?? 0) * DEG;
  const b = (state.bankDeg ?? 0) * DEG;
  const fwd = [Math.cos(g) * Math.sin(h), Math.cos(g) * Math.cos(h), Math.sin(g)];
  const horizRight = [Math.cos(h), -Math.sin(h), 0];
  const upNoBank = cross(horizRight, fwd);
  const right = [
    horizRight[0] * Math.cos(b) - upNoBank[0] * Math.sin(b),
    horizRight[1] * Math.cos(b) - upNoBank[1] * Math.sin(b),
    horizRight[2] * Math.cos(b) - upNoBank[2] * Math.sin(b),
  ];
  const up = cross(right, fwd);
  return { fwd, right, up };
}

function drawF16Marker(layer, state, color, camera, number) {
  const p0 = [state.x, state.y, state.z];
  const { fwd, right, up } = aircraftWorldAxes(state);
  const scaleM = (camera.radius * 0.055 * 0.3048) / aircraftMesh.lengthM;
  const toWorld = ([mx, my, mz]) => [
    p0[0] + (fwd[0] * mx + right[0] * my + up[0] * mz) * scaleM * M_TO_FT,
    p0[1] + (fwd[1] * mx + right[1] * my + up[1] * mz) * scaleM * M_TO_FT,
    p0[2] + (fwd[2] * mx + right[2] * my + up[2] * mz) * scaleM * M_TO_FT,
  ];

  // Simplified crisp silhouette using F-16 nose, wingtips, tail, fin for fast 4-aircraft 30fps overlay
  const nose = toWorld([7.5, 0, 0]);
  const tail = toWorld([-7.5, 0, 0]);
  const lw = toWorld([-1.2, -4.9, 0]);
  const rw = toWorld([-1.2, 4.9, 0]);
  const lStab = toWorld([-6.5, -2.5, 0]);
  const rStab = toWorld([-6.5, 2.5, 0]);
  const fin = toWorld([-6.8, 0, 3.0]);

  const pts = [nose, rw, rStab, tail, lStab, lw].map((pt) => camera.proj(pt));
  const finP = camera.proj(fin);
  const tailP = camera.proj(tail);
  const centerP = camera.proj(p0);
  if (pts.some((p) => !p) || !centerP) return;

  const d = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ") + " Z";
  layer.append(svgNode("path", { d, fill: color, stroke: "#ffffff", "stroke-width": 1.6, "stroke-linejoin": "round" }));
  if (finP && tailP) {
    layer.append(svgNode("line", {
      x1: tailP.x.toFixed(1), y1: tailP.y.toFixed(1),
      x2: finP.x.toFixed(1), y2: finP.y.toFixed(1),
      stroke: "#ffffff", "stroke-width": 1.8, "stroke-linecap": "round",
    }));
  }
  const tag = svgNode("text", {
    x: (centerP.x + 11).toFixed(1),
    y: (centerP.y - 9).toFixed(1),
    "font-size": 12,
    "font-weight": 800,
    fill: color,
    stroke: "#ffffff",
    "stroke-width": 3,
    "paint-order": "stroke",
  });
  tag.textContent = `#${number}`;
  layer.append(tag);
}

function drawPolyline(layer, points, camera, attrs) {
  if (!points || points.length < 2) return;
  let d = "";
  let pen = false;
  for (const pt of points) {
    const s = camera.proj([pt.x, pt.y, pt.z]);
    if (!s) { pen = false; continue; }
    d += `${pen ? "L" : "M"}${s.x.toFixed(1)},${s.y.toFixed(1)} `;
    pen = true;
  }
  if (d) layer.append(svgNode("path", { d: d.trim(), fill: "none", ...attrs }));
}

function computeSceneBounds(items, startEvent, endEvent) {
  let minX = -3000;
  let maxX = 3000;
  let minY = -12000;
  let maxY = 3000;
  let minZ = 0;
  let maxZ = 2500;
  const include = (x, y, z) => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  };
  include(0, 0, 0);
  for (const item of items) {
    const path = item.entry.path;
    const win = resolveDesignWindow(path, startEvent, endEvent);
    for (const s of path.samples) {
      if (s.t >= win.startSec - 0.1 && s.t <= win.endSec + 0.1) include(s.x, s.y, s.z);
    }
    for (const b of path.bombSamples) {
      if (b.t >= win.startSec - 0.1 && b.t <= win.endSec + 0.1) include(b.x, b.y, b.z);
    }
  }
  return { minX, maxX, minY, maxY, minZ, maxZ };
}

function drawGroundGrid(layer, bounds, camera, viewMode) {
  const span = Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY, 6076);
  const stepNm = span / FT_PER_NM > 14 ? 2 : span / FT_PER_NM > 6 ? 1 : 0.5;
  const stepFt = stepNm * FT_PER_NM;

  if (viewMode === "SIDE") {
    // Ground line + altitude grid lines (every 2,000 ft or 5,000 ft)
    const altSpan = bounds.maxZ - Math.max(0, bounds.minZ);
    const altStep = altSpan > 14000 ? 5000 : altSpan > 6000 ? 2000 : 1000;
    const yStart = Math.floor(bounds.minY / stepFt) * stepFt;
    const yEnd = Math.ceil(bounds.maxY / stepFt) * stepFt;
    for (let z = 0; z <= bounds.maxZ + altStep; z += altStep) {
      const a = camera.proj([0, yStart, z]);
      const b = camera.proj([0, yEnd, z]);
      if (a && b) {
        layer.append(svgNode("line", {
          x1: a.x, y1: a.y, x2: b.x, y2: b.y,
          stroke: z === 0 ? "#64748b" : "#e2e8f0",
          "stroke-width": z === 0 ? 2 : 1,
        }));
        const lbl = svgNode("text", { x: 14, y: a.y + 4, "font-size": 10.5, fill: "#64748b", "font-weight": 600 });
        lbl.textContent = z === 0 ? "0 ft AGL" : `${z.toLocaleString()} ft`;
        layer.append(lbl);
      }
    }
    for (let y = yStart; y <= yEnd; y += stepFt) {
      const a = camera.proj([0, y, 0]);
      const b = camera.proj([0, y, bounds.maxZ]);
      if (a && b) {
        layer.append(svgNode("line", {
          x1: a.x, y1: a.y, x2: b.x, y2: b.y,
          stroke: Math.abs(y) < 1 ? "#cbd5e1" : "#f1f5f9",
          "stroke-width": 1,
          "stroke-dasharray": Math.abs(y) < 1 ? "4 4" : "",
        }));
        const nm = -y / FT_PER_NM;
        const lbl = svgNode("text", { x: a.x, y: a.y + 16, "text-anchor": "middle", "font-size": 10, fill: "#64748b" });
        lbl.textContent = Math.abs(nm) < 0.05 ? "TGT" : `${nm.toFixed(1)} NM`;
        layer.append(lbl);
      }
    }
    return;
  }

  // SLANT or TOP ground grid on z = 0
  const xStart = Math.floor(bounds.minX / stepFt) * stepFt;
  const xEnd = Math.ceil(bounds.maxX / stepFt) * stepFt;
  const yStart = Math.floor(bounds.minY / stepFt) * stepFt;
  const yEnd = Math.ceil(bounds.maxY / stepFt) * stepFt;
  for (let x = xStart; x <= xEnd; x += stepFt) {
    drawPolyline(layer, [{ x, y: yStart, z: 0 }, { x, y: yEnd, z: 0 }], camera, {
      stroke: Math.abs(x) < 1 ? "#94a3b8" : "#e2e8f0",
      "stroke-width": Math.abs(x) < 1 ? 1.4 : 0.9,
      "stroke-dasharray": Math.abs(x) < 1 ? "5 4" : "",
    });
  }
  for (let y = yStart; y <= yEnd; y += stepFt) {
    drawPolyline(layer, [{ x: xStart, y, z: 0 }, { x: xEnd, y, z: 0 }], camera, {
      stroke: Math.abs(y) < 1 ? "#94a3b8" : "#e2e8f0",
      "stroke-width": Math.abs(y) < 1 ? 1.4 : 0.9,
    });
  }
  // Range ticks along Attack Heading (-y)
  for (let y = yStart; y <= 0; y += stepFt) {
    const p = camera.proj([0, y, 0]);
    if (!p || Math.abs(y) < 1) continue;
    const lbl = svgNode("text", { x: p.x + 6, y: p.y + 4, "font-size": 10, fill: "#64748b", "font-weight": 600 });
    lbl.textContent = `${(-y / FT_PER_NM).toFixed(1)} NM`;
    layer.append(lbl);
  }
}

/**
 * Render the BDP Design 3D View into an <svg> element.
 */
export function renderBdpDesign3dView(svg, entries, options = {}) {
  if (!(svg instanceof SVGElement)) throw new TypeError("svg must be an SVGElement");
  const {
    viewMode = "SLANT",
    orbit = BDP_DESIGN_3D_V1_1B.defaultOrbit,
    zoom = 1,
    pan = { x: 0, y: 0 },
    startEvent = BDP_DESIGN_EVENTS.ROLL_IN_MINUS_3,
    endEvent = BDP_DESIGN_EVENTS.SEM,
    playMode = "SIMULTANEOUS",
    clockSec = null,
  } = options;

  const { width, height } = BDP_DESIGN_3D_V1_1B.canvas;
  svg.replaceChildren();
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.style.aspectRatio = `${width} / ${height}`;

  const playback = computeDesignPlaybackState(entries, { startEvent, endEvent, playMode, clockSec });
  const bg = svgNode("rect", { x: 0, y: 0, width, height, fill: "#f8fafc" });
  svg.append(bg);

  if (!playback.items.length) {
    const msg = svgNode("text", { x: width / 2, y: height / 2, "text-anchor": "middle", "font-size": 15, fill: "#64748b", "font-weight": 700 });
    msg.textContent = "표시할 조건(#1–#4)을 선택하세요";
    svg.append(msg);
    return { playback };
  }

  const bounds = computeSceneBounds(playback.items, startEvent, endEvent);
  const camera = buildCamera({ viewMode, orbit, zoom, pan, bounds, width, height });

  const gridLayer = svgNode("g", { "data-layer": "grid" });
  const shadowLayer = svgNode("g", { "data-layer": "shadow" });
  const pathLayer = svgNode("g", { "data-layer": "paths" });
  const markerLayer = svgNode("g", { "data-layer": "markers" });
  const actorLayer = svgNode("g", { "data-layer": "actors" });
  const hudLayer = svgNode("g", { "data-layer": "hud" });
  svg.append(gridLayer, shadowLayer, pathLayer, markerLayer, actorLayer, hudLayer);

  drawGroundGrid(gridLayer, bounds, camera, viewMode);

  // Target marker at (0, 0, 0)
  const tgtP = camera.proj([0, 0, 0]);
  if (tgtP) {
    markerLayer.append(
      svgNode("circle", { cx: tgtP.x, cy: tgtP.y, r: 6.5, fill: "#dc2626", stroke: "#ffffff", "stroke-width": 2 }),
      svgNode("line", { x1: tgtP.x - 11, y1: tgtP.y, x2: tgtP.x + 11, y2: tgtP.y, stroke: "#dc2626", "stroke-width": 1.6 }),
      svgNode("line", { x1: tgtP.x, y1: tgtP.y - 11, x2: tgtP.x, y2: tgtP.y + 11, stroke: "#dc2626", "stroke-width": 1.6 }),
    );
    const tLbl = svgNode("text", {
      x: tgtP.x + 10, y: tgtP.y + 16,
      "font-size": 11.5, "font-weight": 800, fill: "#dc2626",
      stroke: "#ffffff", "stroke-width": 3, "paint-order": "stroke",
    });
    tLbl.textContent = "TARGET";
    markerLayer.append(tLbl);
  }

  // Draw each selected condition
  for (const item of playback.items) {
    const { entry, window: win, localTime, status } = item;
    const color = entry.color ?? CONDITION_COLORS[entry.number] ?? "#2563eb";
    const path = entry.path;
    const acClip = clipSamplesByWindow(path.samples, win.startSec, win.endSec, (t) => aircraftStateAtV1_1b(path, t));
    const bombClip = clipSamplesByWindow(path.bombSamples, win.startSec, win.endSec, (t) => bombStateAtV1_1b(path, t));

    // Ground shadow (SLANT view only)
    if (viewMode === "SLANT" && acClip.length >= 2) {
      drawPolyline(shadowLayer, acClip.map((p) => ({ x: p.x, y: p.y, z: 0 })), camera, {
        stroke: color,
        "stroke-width": 1.2,
        opacity: 0.16,
        "stroke-dasharray": "4 4",
      });
    }

    const isAnimated = clockSec !== null && Number.isFinite(clockSec);
    if (!isAnimated || status === "DONE") {
      // Full drawn trajectory within [Start, End]
      drawPolyline(pathLayer, acClip, camera, { stroke: color, "stroke-width": 2.8, "stroke-linecap": "round" });
      drawPolyline(pathLayer, bombClip, camera, { stroke: color, "stroke-width": 1.9, "stroke-dasharray": "6 4", opacity: 0.9 });
    } else if (status === "WAITING") {
      // Faint preview of unflown path
      drawPolyline(pathLayer, acClip, camera, { stroke: color, "stroke-width": 2.2, opacity: BDP_DESIGN_3D_V1_1B.unflownOpacity });
      drawPolyline(pathLayer, bombClip, camera, { stroke: color, "stroke-width": 1.6, "stroke-dasharray": "6 4", opacity: BDP_DESIGN_3D_V1_1B.unflownOpacity });
    } else {
      // Active playback: faint full path + bold flown segment up to localTime
      drawPolyline(pathLayer, acClip, camera, { stroke: color, "stroke-width": 2.2, opacity: BDP_DESIGN_3D_V1_1B.unflownOpacity });
      drawPolyline(pathLayer, bombClip, camera, { stroke: color, "stroke-width": 1.6, "stroke-dasharray": "6 4", opacity: BDP_DESIGN_3D_V1_1B.unflownOpacity });
      const acFlown = clipSamplesByWindow(path.samples, win.startSec, localTime, (t) => aircraftStateAtV1_1b(path, t));
      const bombFlown = clipSamplesByWindow(path.bombSamples, win.startSec, localTime, (t) => bombStateAtV1_1b(path, t));
      drawPolyline(pathLayer, acFlown, camera, { stroke: color, "stroke-width": 3.0, "stroke-linecap": "round" });
      drawPolyline(pathLayer, bombFlown, camera, { stroke: color, "stroke-width": 2.1, "stroke-dasharray": "6 4" });
    }

    // Key station dots (Release, Loft/Toss Point, Pull-Up Bottom)
    for (const mk of path.markers) {
      if (mk.key === "target") continue;
      if (mk.key === "release" || mk.key === "loft-point" || mk.key === "toss-point" || mk.key === "pull-up-bottom") {
        const sp = camera.proj([mk.x, mk.y, mk.z]);
        if (!sp) continue;
        markerLayer.append(svgNode("circle", {
          cx: sp.x, cy: sp.y, r: mk.key === "release" ? 4.5 : 3.5,
          fill: mk.key === "release" ? color : "#ffffff",
          stroke: color,
          "stroke-width": 1.8,
        }));
      }
    }

    // Aircraft & Bomb markers at active playback time (or Release when static)
    const showAtTime = isAnimated ? localTime : Math.min(win.endSec, Math.max(win.startSec, path.events.BOMB_RELEASE));
    if (!isAnimated || status === "ACTIVE" || status === "DONE") {
      const acState = aircraftStateAtV1_1b(path, showAtTime);
      if (acState) drawF16Marker(actorLayer, acState, color, camera, entry.number);
    }
    if (isAnimated && (status === "ACTIVE" || status === "DONE")) {
      const bState = bombStateAtV1_1b(path, localTime);
      if (bState) {
        const bp = camera.proj([bState.x, bState.y, bState.z]);
        if (bp) {
          actorLayer.append(
            svgNode("circle", { cx: bp.x, cy: bp.y, r: 5, fill: "#111827", stroke: "#ffffff", "stroke-width": 1.8 }),
            svgNode("circle", { cx: bp.x, cy: bp.y, r: 2, fill: color }),
          );
        }
      }
    }
  }

  // View badge + legend strip at top-left
  const badgeText = viewMode === "TOP"
    ? "Top View · Orthographic (Attack Heading ↑)"
    : viewMode === "SIDE"
      ? "Side View · Orthographic (Attack Heading →)"
      : `Slant View · Az ${Math.round(orbit?.azimuthDeg ?? 55)}° El ${Math.round(orbit?.elevationDeg ?? 18)}°`;
  const badge = svgNode("text", { x: 14, y: 22, "font-size": 12, "font-weight": 800, fill: "#1e293b" });
  badge.textContent = badgeText;
  hudLayer.append(badge);

  let lx = 14;
  for (const item of playback.items) {
    const { entry } = item;
    const color = entry.color ?? CONDITION_COLORS[entry.number] ?? "#2563eb";
    hudLayer.append(svgNode("rect", { x: lx, y: 31, width: 12, height: 4, rx: 2, fill: color }));
    const label = svgNode("text", { x: lx + 16, y: 37, "font-size": 11, "font-weight": 700, fill: "#334155" });
    label.textContent = entry.label ?? `#${entry.number} ${entry.deliveryMode}`;
    hudLayer.append(label);
    lx += Math.max(96, label.textContent.length * 6.8 + 26);
  }

  return { playback, camera, bounds };
}
