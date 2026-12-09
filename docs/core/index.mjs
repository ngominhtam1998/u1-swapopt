/**
 * U1 SwapOpt — Unified Public API (Browser ES Modules + Node.js CLI)
 */

export { U1_SPECS, MATERIAL_DB, DEFAULT_OPTIONS, normalizeMaterial } from './constants.mjs';
export { parseGcode, parseGcodeLine, extract3mfGcode } from './parser.mjs';
export { simulateU1Execution, trapezoidalMoveTime, computeDockTravelMm } from './kinematics.mjs';
export { optimizeGcode } from './optimizer.mjs';
export { runU1PreflightAudit, verifyOptimization } from './verifier.mjs';

import { extract3mfGcode } from './parser.mjs';
import { optimizeGcode } from './optimizer.mjs';
import { verifyOptimization } from './verifier.mjs';

/**
 * End-to-end analyze, optimize, and fail-closed verify on raw G-code text.
 */
export function runSwapOpt(gcodeText, filename = 'input.gcode', options = {}) {
  const result = optimizeGcode(gcodeText, filename, options);
  const verification = verifyOptimization(result);
  return {
    ...result,
    verification,
  };
}

/**
 * End-to-end analyze, optimize, and fail-closed verify on a `.3mf` ArrayBuffer/Uint8Array.
 */
export async function runSwapOpt3mf(arrayBuffer, filename = 'project.3mf', options = {}) {
  const extracted = await extract3mfGcode(arrayBuffer, filename);
  if (!extracted.hasSlicedGcode) {
    return {
      isUnsliced3mf: true,
      extracted,
      error:
        'This .3mf contains CAD/project settings only (no sliced Metadata/plate_*.gcode). Slice it in Snapmaker Orca first or export as sliced .gcode.3mf / .gcode.',
    };
  }
  const res = runSwapOpt(extracted.gcodeText, `${filename} :: ${extracted.gcodeEntryName}`, options);
  return {
    ...res,
    isUnsliced3mf: false,
    extractedMeta: {
      gcodeEntryName: extracted.gcodeEntryName,
      entriesCount: extracted.entries.length,
      hasProjectSettings: Boolean(extracted.projectSettings),
    },
  };
}

export function formatDuration(sec) {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m ${String(r).padStart(2, '0')}s`;
  if (m > 0) return `${m}m ${String(r).padStart(2, '0')}s`;
  return `${r}s`;
}
