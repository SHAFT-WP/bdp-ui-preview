import { installResultPanel } from "./common/ui/result-panel-v1.1.mjs?v=2b29cdc6d71c";
import { installSvgLegend } from "./common/diagram/svg-legend-v1.1.mjs?v=2b29cdc6d71c";
import {
  SVG_DIAGRAM_PRIMITIVES_V0_1,
  SVG_NS,
  appendGrid,
  createOpenArrowMarker,
  svgNode,
  trimPolylineAtNodes,
} from "./common/diagram/svg-primitives-v1.1.mjs?v=2b29cdc6d71c";
import {
  SVG_PNG_EXPORT_V0_1,
  saveSvgAsPng,
} from "./common/diagram/svg-png-export-v1.1.mjs?v=2b29cdc6d71c";

window.BDPCommonDiagram = Object.freeze({
  primitivesModel: SVG_DIAGRAM_PRIMITIVES_V0_1,
  pngExportModel: SVG_PNG_EXPORT_V0_1,
  SVG_NS,
  appendGrid,
  createOpenArrowMarker,
  saveSvgAsPng,
  svgNode,
  trimPolylineAtNodes,
});

window.BDPResultPanel = installResultPanel(document.querySelector('[data-result-panel]'));
installSvgLegend(document.getElementById('profile-legend'), [
  { label: 'Tracking', color: '#176dac' },
  { label: 'Bomb trajectory', color: '#087b4c' },
  { label: 'AoD', color: '#a35d00' },
  { label: 'MAP', color: '#d64b4b' },
]);
const topLegendNotes = [];
const topLegend = installSvgLegend(document.getElementById('top-legend'), [
  { label: 'Initial track', color: '#2f6fc2' },
  { label: 'Roll-in', color: '#c85ac8' },
  { label: 'MAP', color: '#d59400' },
  { label: 'Roll-in / Target', color: '#d64b4b' },
], topLegendNotes);
window.BDPTopLegend = Object.freeze({
  update(notes) {
    topLegendNotes.splice(0, topLegendNotes.length, ...notes);
    topLegend.render();
  },
});

await import("./bdp-graph-renderers.js?v=2b29cdc6d71c");
await import("./bdp-top-view-visibility.js?v=2b29cdc6d71c");
// Core before adapter: the adapter reads BDPV2Core's capabilities at startup. The core is AG BDP v0.4
// (bdp-core-v1.1.mjs, owner 2026-11-30); the Rev1.9 extraction bdp-v2-core.js stays in this directory for its tests.
await import("./bdp-core-v1.1.mjs?v=2b29cdc6d71c");
await import("./bdp-ui-adapter.js?v=2b29cdc6d71c");
await import("./bdp-v2-provider.js?v=2b29cdc6d71c");
