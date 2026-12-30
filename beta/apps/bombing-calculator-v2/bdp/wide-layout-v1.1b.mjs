import "../shared/speed-readout-v1.1.mjs?v=1.1";
import { mountWideWorkspace } from "../shared/wide-workspace-v1.1.mjs?v=1.1";
import { bdpBetaUi } from "./controller-v1.1b.mjs";
import { mountBdpDesignTab } from "./bdp-design-tab-v1.1b.mjs";

// BDP Beta (v1.1.b) Wide Workspace & Condition Adapter wiring (owner 2026-12-29):
// - Left: Edit Condition (#1..#4) + BDP / Save/Load (NO Offset, NO Formation, NO S&R, NO BMS .ini)
// - Centre: Design (default: 3D View + Comparison Table + 2D Profiles + Designer Rec) / BDP
// - Right: Result / Z-Diagram (NO DED)

const app = document.getElementById("bdp-beta-calculator");
const followers = document.getElementById("flight-followers");
const flightSizeSelect = document.getElementById("flight-size");
let designTab = null;

const workspace = mountWideWorkspace({
  app,
  followers,
  flightSize: flightSizeSelect,
  eyebrow: "FLIGHT SIM TOOLS  /  BDP BETA (v1.1b)",
  standardHref: "#",
  inputTabs: [
    ["bdp", "BDP"],
    ["save", "Save/Load"],
  ],
  centerTabs: [
    ["design", "Design", { title: "Design · 3D · Comparison · 2D Profile", host: true }],
    ["bdp", "BDP", { title: "BDP · Individual Views", blocks: true }],
  ],
  reviewTabs: [
    ["result", "Result"],
    ["z", "Z-Diagram"],
  ],
  statePill: (number) => document.getElementById(number === 1 ? "state-pill" : `flight-state-pill-${number}`),
  statusMessage: (number) => document.getElementById(number === 1 ? "constraint-message" : `flight-status-${number}`),
  statusSelector: "#state-pill, [id^='flight-state-pill-'], #constraint-message, [id^='flight-status-']",
  ui: bdpBetaUi,
  fullBdpOnEditLine: false,
  resizable: true,
  onShown(visible, centerTab) {
    if (centerTab === "bdp") bdpBetaUi.showBdpViews(visible);
  },
  onCenterTab(key, previous, shown) {
    if (key === "bdp" || previous === "bdp") {
      bdpBetaUi.showBdpViews(key === "bdp" ? shown : []);
    }
    if (key === "design") designTab?.activate();
    else designTab?.deactivate();
  },
  onEditAircraft(number) {
    bdpBetaUi.getState().editCondition = number;
    const lbl = app.querySelector(".wide-selected-label");
    if (lbl) lbl.textContent = `CONDITION #${number}`;
  },
});

// Condition Adapter UI wording: relabel shared Flight controls to Condition wording without modifying shared/
const editLabel = app.querySelector(".wide-edit-nav .wide-control-label");
if (editLabel) editLabel.textContent = "Edit Condition";
app.querySelectorAll("[data-edit-aircraft]").forEach((btn) => {
  btn.setAttribute("aria-label", `Edit Condition #${btn.dataset.editAircraft}`);
});
app.querySelectorAll(".top-view-aircraft .diagram-control-label").forEach((el) => {
  el.textContent = "Show Conditions";
});
// Hide redundant shared Show Conditions bar inside Design panel (Design has dedicated Overlap & Table toggles)
const designPanel = app.querySelector('[data-center-panel="design"]');
designPanel?.querySelector(".top-view-aircraft")?.setAttribute("hidden", "");

designTab = mountBdpDesignTab({
  host: workspace.centerHost("design"),
  getState: () => bdpBetaUi.getState(),
  onApplyRecommendedAngle: (condNum, angleDeg) => bdpBetaUi.applyRecommendedAngle(condNum, angleDeg),
});
bdpBetaUi.setDesignTab(designTab);
globalThis.bdpBetaDesign = designTab;
globalThis.bdpBetaUi = bdpBetaUi;

workspace.start({ input: "bdp", center: "design", review: "result" });
const lbl = app.querySelector(".wide-selected-label");
if (lbl) lbl.textContent = `CONDITION #${workspace.editAircraft()}`;
