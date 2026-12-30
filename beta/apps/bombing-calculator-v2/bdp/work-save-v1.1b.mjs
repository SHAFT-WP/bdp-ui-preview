import { readWorkRecord, writeWorkRecord } from "../shared/save-store-v1.1.mjs?v=1.1";

// Atomic whole-session Save/Load store for BDP Beta (v1.1.b).
// Reuses bombing app shared save-store-v1.1.mjs without touching Offset keys.

export const BDP_BETA_SAVE_KEY = "flight-sim-tools.bdp.v1.1b.conditions.v1";
export const BDP_BETA_SCHEMA_VERSION = 1;

export function isBdpBetaRecord(record) {
  return Boolean(
    record
    && typeof record === "object"
    && Number.isInteger(record.schemaVersion)
    && record.schemaVersion >= 1
    && record.schemaVersion <= BDP_BETA_SCHEMA_VERSION
    && record.conditions
    && typeof record.conditions === "object"
    && record.conditions[1],
  );
}

export function createBdpBetaSaveStore(storage = globalThis.localStorage) {
  return {
    read() {
      if (!storage) return { ok: false, record: null };
      const res = readWorkRecord(storage, BDP_BETA_SAVE_KEY, {
        schemaVersion: BDP_BETA_SCHEMA_VERSION,
        valid: isBdpBetaRecord,
      });
      return { ok: Boolean(res.record), ...res };
    },
    write(snapshot) {
      if (!storage) throw new Error("Storage unavailable");
      return writeWorkRecord(storage, BDP_BETA_SAVE_KEY, {
        schemaVersion: BDP_BETA_SCHEMA_VERSION,
        build: () => snapshot,
      });
    },
  };
}

export function buildBdpBetaSnapshot({ count, editCondition, shownConditions, conditions, designState }) {
  return {
    schemaVersion: BDP_BETA_SCHEMA_VERSION,
    tool: "bdp-beta-v1.1b",
    savedAt: new Date().toISOString(),
    count: Math.min(4, Math.max(1, Number(count) || 1)),
    editCondition: Math.min(4, Math.max(1, Number(editCondition) || 1)),
    shownConditions: Array.isArray(shownConditions) && shownConditions.length ? shownConditions : [1],
    conditions: {
      1: { ...conditions[1] },
      2: { ...conditions[2] },
      3: { ...conditions[3] },
      4: { ...conditions[4] },
    },
    designState: designState ? { ...designState } : null,
  };
}
