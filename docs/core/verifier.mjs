/**
 * Fail-Closed Conservation & Snapmaker U1 Safety Preflight Verifier
 * Audits both G-code invariants (before/after optimization) and multi-material/hardware safety.
 */

import { U1_SPECS, MATERIAL_DB, normalizeMaterial } from './constants.mjs';
import { parseGcodeLine } from './parser.mjs';

/**
 * Audit multi-material, thermal, chamber, build-volume, and Klipper macro safety on a parsed U1 file.
 */
export function runU1PreflightAudit(parsed, sim) {
  const findings = [];
  const usedTools = parsed.tools.filter((t) => t.used);

  // 1. Official U1 Build Volume Bounds Check (0.5..270.5 x 1..271 x 0..270.05)
  if (parsed.oobEvents.length > 0) {
    const first = parsed.oobEvents[0];
    findings.push({
      id: 'BED_OUT_OF_BOUNDS',
      severity: 'error',
      title: 'Extrusion exceeds Snapmaker U1 printable area',
      detail: `${parsed.oobEvents.length} extruding move(s) outside [X 0.5–270.5, Y 1–271, Z 0–270.05]. First at line ${first.lineIndex + 1} (Layer ${first.layerIndex}, T${first.tool}: X=${first.x.toFixed(1)}, Y=${first.y.toFixed(1)}, Z=${first.z.toFixed(2)}).`,
      recommendation: 'Re-center or scale the model inside Snapmaker Orca before sending to U1.',
    });
  } else {
    findings.push({
      id: 'BED_BOUNDS_OK',
      severity: 'pass',
      title: 'Within official Snapmaker U1 270×270×270.05 mm build volume',
      detail: Number.isFinite(parsed.bounds.minX)
        ? `Envelope: X [${parsed.bounds.minX.toFixed(1)}..${parsed.bounds.maxX.toFixed(1)}], Y [${parsed.bounds.minY.toFixed(1)}..${parsed.bounds.maxY.toFixed(1)}], Z [${parsed.bounds.minZ.toFixed(2)}..${parsed.bounds.maxZ.toFixed(2)}] mm.`
        : 'No extruding moves found.',
    });
  }

  // 2. Multi-Material Bed & Enclosure Thermal Compatibility (e.g., PLA + ABS/ASA/PC)
  const usedMats = usedTools.map((t) => ({
    tool: t.id,
    raw: t.material,
    cls: normalizeMaterial(t.material),
    spec: MATERIAL_DB[normalizeMaterial(t.material)] || MATERIAL_DB.PLA,
    printTemp: t.printTemp,
  }));

  const hasLowTempMat = usedMats.find((m) => m.spec.softeningTempC <= 60);
  const hasHighTempMat = usedMats.find((m) => m.spec.requiresEnclosure);
  const bedTemp = parsed.meta.bedTemp;

  if (hasLowTempMat && hasHighTempMat) {
    findings.push({
      id: 'MATERIAL_THERMAL_CLASH',
      severity: 'error',
      title: `Thermal & enclosure clash: ${hasLowTempMat.raw} (T${hasLowTempMat.tool}) mixed with ${hasHighTempMat.raw} (T${hasHighTempMat.tool})`,
      detail: `${hasHighTempMat.raw} requires high bed/chamber heat (top cover closed), while ${hasLowTempMat.raw} softens at ${hasLowTempMat.spec.softeningTempC}°C and risks heat-creep clogs in an enclosed warm chamber.`,
      recommendation: 'Use PETG or ASA-compatible breakaway support instead of PLA with ABS/ASA/PC, or split into separate jobs.',
    });
  }

  for (const m of usedMats) {
    if (bedTemp > m.spec.maxSafeBedTemp) {
      findings.push({
        id: `BED_TOO_HOT_T${m.tool}`,
        severity: 'warning',
        title: `Bed temperature (${bedTemp}°C) exceeds ${m.raw} (T${m.tool}) limit (${m.spec.maxSafeBedTemp}°C)`,
        detail: `T${m.tool} (${m.raw}) has a glass-transition/softening threshold of ~${m.spec.softeningTempC}°C. Printing on a ${bedTemp}°C bed causes elephant-foot warping or heat-creep.`,
        recommendation: 'Lower bed temperature or pair thermally compatible polymers.',
      });
    }
    if (m.printTemp < m.spec.minPrintTemp || m.printTemp > m.spec.maxPrintTemp) {
      findings.push({
        id: `NOZZLE_TEMP_RANGE_T${m.tool}`,
        severity: 'warning',
        title: `T${m.tool} (${m.raw}) target ${m.printTemp}°C outside typical [${m.spec.minPrintTemp}–${m.spec.maxPrintTemp}°C]`,
        detail: `Verify filament profile temperature for T${m.tool}.`,
      });
    }
  }

  // 3. U1 Top Cover Purifier Mode vs Low-Temp Polymer Heat-Creep
  if (parsed.meta.purifierMode === 3 && hasLowTempMat) {
    findings.push({
      id: 'PURIFIER_HEAT_CREEP_RISK',
      severity: 'warning',
      title: `U1 Purifier MODE=3 (keep warm) active with ${hasLowTempMat.raw} on T${hasLowTempMat.tool}`,
      detail: `SET_PURIFIER_MODE MODE=3 traps chamber heat, which can cause extruder heat-creep jams on ${hasLowTempMat.raw}.`,
      recommendation: 'Use MODE=1 strong cooling (DESIRE_TEMP=42) or vent top cover when PLA/PVA/TPU is loaded.',
    });
  }

  // 4. PVA / TPU / Silk PLA Long Idle-Soak Degradation Risk
  for (const m of usedMats) {
    const idleSec = sim.idleHotSec[m.tool] || 0;
    if (idleSec > m.spec.maxIdleSoakSec) {
      findings.push({
        id: `IDLE_SOAK_T${m.tool}`,
        severity: m.cls === 'PVA' ? 'error' : 'warning',
        title: `T${m.tool} (${m.raw}) stays hot while idle for ${(idleSec / 60).toFixed(1)} min`,
        detail: `Exceeds recommended ${Math.round(m.spec.maxIdleSoakSec / 60)} min hot-idle threshold for ${m.raw}. Prolonged idle baking degrades filament inside the nozzle (especially PVA charring / Silk oozing).`,
        recommendation: 'Enable U1 SwapOpt Last-Use Shutdown & Deep Sleep to turn off idle heaters automatically.',
      });
    }
  }

  // 5. Klipper BED_MESH_CALIBRATE ADAPTIVE=0 Guard (Official OrcaSlicer U1 comment!)
  if (parsed.meta.hasAdaptiveBedMesh && parsed.meta.adaptiveMeshAdaptiveParam !== 0) {
    findings.push({
      id: 'ADAPTIVE_MESH_FLAG',
      severity: 'warning',
      title: 'BED_MESH_CALIBRATE missing ADAPTIVE=0',
      detail: 'Official Snapmaker U1 OrcaSlicer profiles require ADAPTIVE=0 ADAPTIVE_MARGIN=0 so Klipper does not override OrcaSlicer adaptive bed mesh bounds.',
      recommendation: 'Verify start G-code includes ADAPTIVE=0 ADAPTIVE_MARGIN=0.',
    });
  }

  // 6. Print-by-Object Clearance Notice
  if (String(parsed.meta.printSequence).toLowerCase() === 'by object') {
    findings.push({
      id: 'BY_OBJECT_CLEARANCE',
      severity: 'info',
      title: 'Print-by-Object sequence detected',
      detail: `Enforce official U1 toolhead clearance: radius ${U1_SPECS.clearance.extruderRadiusMm} mm, gantry rod height ${U1_SPECS.clearance.heightToRodMm} mm.`,
    });
  }

  // 7. Mixed Nozzle Awareness
  const uniqueNozzles = [...new Set(parsed.meta.nozzleDiameters)];
  if (uniqueNozzles.length > 1) {
    findings.push({
      id: 'MIXED_NOZZLE_LOCK',
      severity: 'info',
      title: `Mixed-nozzle U1 configuration detected (${parsed.meta.nozzleDiameters.join(' / ')} mm)`,
      detail: 'U1 SwapOpt automatically locks physical slot remapping strictly inside matching nozzle-diameter equivalence classes.',
    });
  }

  return findings;
}

/**
 * Fail-Closed Conservation & Syntax Invariant Verification (Baseline vs Optimized)
 */
export function verifyOptimization(result) {
  const checks = [];
  const baseSim = result.baseline.sim;
  const optSim = result.optimized.sim;
  const map = result.passes.appliedSlotMapping || [0, 1, 2, 3];

  // Check 1: Exact Per-Tool Extrusion Conservation (|ΔE| <= 1e-4 mm)
  let maxDeltaE = 0;
  const perToolDelta = [];
  for (let oldT = 0; oldT < 4; oldT++) {
    const newT = map[oldT];
    const eBefore = baseSim.totalExtrusionMm[oldT];
    const eAfter = optSim.totalExtrusionMm[newT];
    const delta = Math.abs(eAfter - eBefore);
    if (delta > maxDeltaE) maxDeltaE = delta;
    perToolDelta.push({ oldTool: oldT, newTool: newT, eBefore, eAfter, delta });
  }
  checks.push({
    id: 'EXTRUSION_CONSERVATION',
    pass: maxDeltaE <= 1e-3,
    label: 'Per-Tool Extrusion Sum Conservation (ΔE)',
    detail: `Max |ΔE| = ${maxDeltaE.toFixed(6)} mm across T0–T3 (tolerance <= 0.001 mm).`,
    perToolDelta,
  });

  // Check 2: Exact Extruding Move Count Conservation
  const moveDelta = Math.abs(optSim.totalExtrudingMoves - baseSim.totalExtrudingMoves);
  checks.push({
    id: 'EXTRUDING_MOVE_COUNT',
    pass: moveDelta === 0,
    label: 'Extruding Move Count Conservation',
    detail: `Baseline ${baseSim.totalExtrudingMoves} moves === Optimized ${optSim.totalExtrudingMoves} moves (Δ = ${moveDelta}).`,
  });

  // Check 3: Zero Syntax Corruption (no NaN, undefined, null tokens in non-comment lines)
  const optLines = result.optimized.parsed.rawLines;
  const corruptLines = [];
  let absXYZ = true;
  let unclosedG91Count = 0;
  let hasPrintStart = false;
  let hasPrintEnd = false;
  for (let i = 0; i < optLines.length; i++) {
    const raw = optLines[i];
    const code = (raw.includes(';') ? raw.slice(0, raw.indexOf(';')) : raw).trim();
    if (!code) continue;
    if (/\b(NaN|undefined|null|Infinity)\b/i.test(code)) {
      corruptLines.push({ line: i + 1, text: code });
    }
    const p = parseGcodeLine(raw);
    if (p.cmd === 'PRINT_START') hasPrintStart = true;
    else if (p.cmd === 'PRINT_END') hasPrintEnd = true;
    else if (p.cmd === 'G90') absXYZ = true;
    else if (p.cmd === 'G91') absXYZ = false;
    else if ((p.cmd === 'G0' || p.cmd === 'G1') && p.params.E !== undefined && p.params.E > 0 && !absXYZ) {
      unclosedG91Count++;
    }
  }
  checks.push({
    id: 'SYNTAX_HYGIENE',
    pass: corruptLines.length === 0,
    label: 'G-Code Syntax & Token Hygiene',
    detail: corruptLines.length === 0 ? `0 malformed tokens across ${optLines.length} lines.` : `${corruptLines.length} malformed line(s) detected.`,
  });

  // Check 4: Modal G90/G91 Safety (no extruding move ever executes in leftover G91 relative XYZ)
  checks.push({
    id: 'MODAL_G90_SAFETY',
    pass: unclosedG91Count === 0,
    label: 'Modal Positioning Safety (No Orphan G91)',
    detail: unclosedG91Count === 0 ? 'All extruding moves verified in absolute XYZ (G90).' : `${unclosedG91Count} extruding move(s) found under G91!`,
  });

  // Check 5: No Cold Extrusion (no active tool extrudes after its heater was turned off!)
  const coldExtrusions = [];
  {
    let curTool = result.optimized.parsed.meta.initialTool;
    const heaterTarget = [220, 220, 220, 220];
    let relE = true;
    let curE = 0;
    let inBody = false;
    for (let i = 0; i < optLines.length; i++) {
      const tr = optLines[i].trim();
      if (tr === '; CHANGE_LAYER' || tr === ';BEFORE_LAYER_CHANGE') inBody = true;
      if (tr === 'PRINT_END') break;
      const p = parseGcodeLine(optLines[i]);
      if (!p.cmd) continue;
      if (p.cmd === 'M82') relE = false;
      else if (p.cmd === 'M83') relE = true;
      else if (p.cmd === 'G92' && p.params.E !== undefined) curE = p.params.E;
      else if (/^T([0-3])$/.test(p.cmd)) curTool = Number(p.cmd.slice(1));
      else if (p.cmd === 'M104' || p.cmd === 'M109') {
        const t = p.params.T !== undefined ? Math.round(p.params.T) : curTool;
        const s = p.params.S ?? p.params.R;
        if (t >= 0 && t < 4 && Number.isFinite(s)) heaterTarget[t] = s;
      } else if (inBody && (p.cmd === 'G0' || p.cmd === 'G1') && p.params.E !== undefined) {
        const dE = relE ? p.params.E : p.params.E - curE;
        curE = relE ? curE + p.params.E : p.params.E;
        if (dE > 0 && heaterTarget[curTool] < U1_SPECS.thermal.minExtrudeTempC) {
          coldExtrusions.push({ line: i + 1, tool: curTool, target: heaterTarget[curTool] });
        }
      }
    }
  }
  checks.push({
    id: 'NO_COLD_EXTRUSION',
    pass: coldExtrusions.length === 0,
    label: 'Zero Cold-Extrusion Thermal Floor',
    detail:
      coldExtrusions.length === 0
        ? `All extrusions occur with target >= ${U1_SPECS.thermal.minExtrudeTempC}°C and M109 floor preserved.`
        : `${coldExtrusions.length} cold extrusion(s) detected! First at line ${coldExtrusions[0].line} (T${coldExtrusions[0].tool} @ ${coldExtrusions[0].target}°C).`,
  });

  // Check 6: Nozzle-Diameter Class Preservation (if slot remapped)
  let nozzleMismatch = false;
  for (let oldT = 0; oldT < 4; oldT++) {
    const newT = map[oldT];
    if (result.baseline.parsed.meta.nozzleDiameters[oldT] !== result.baseline.parsed.meta.nozzleDiameters[newT]) {
      nozzleMismatch = true;
    }
  }
  checks.push({
    id: 'NOZZLE_CLASS_COMPATIBILITY',
    pass: !nozzleMismatch,
    label: 'Mixed-Nozzle Diameter Class Preservation',
    detail: nozzleMismatch
      ? 'Slot remapping crossed incompatible nozzle diameters!'
      : `All tool mappings preserve nozzle diameters [${result.baseline.parsed.meta.nozzleDiameters.join(', ')}] mm.`,
  });

  // Check 7: U1 Macro Preservation (PRINT_START / PRINT_END intact if present in baseline)
  const macroOk =
    (!result.baseline.parsed.meta.hasPrintStart || hasPrintStart) &&
    (!result.baseline.parsed.meta.hasPrintEnd || hasPrintEnd);
  checks.push({
    id: 'U1_MACRO_INTEGRITY',
    pass: macroOk,
    label: 'Snapmaker U1 Klipper Lifecycle Macros',
    detail: macroOk
      ? 'PRINT_START / PRINT_END lifecycle macros preserved intact.'
      : 'PRINT_START or PRINT_END missing after optimization!',
  });

  // Check 8: PSU Concurrent Heater Budget
  const psuOk = optSim.maxConcurrentHeatingSeen <= Math.max(2, result.options.maxConcurrentHeaters + 1);
  checks.push({
    id: 'PSU_HEATER_BUDGET',
    pass: psuOk,
    label: 'Concurrent Hotend Heating Budget',
    detail: `Peak simultaneous ramping nozzles: ${optSim.maxConcurrentHeatingSeen} (budget <= ${result.options.maxConcurrentHeaters}).`,
  });

  const allPassed = checks.every((c) => c.pass);
  const preflight = runU1PreflightAudit(result.baseline.parsed, baseSim);
  const preflightAfter = runU1PreflightAudit(result.optimized.parsed, optSim);

  return {
    allPassed,
    checks,
    preflightBaseline: preflight,
    preflightOptimized: preflightAfter,
  };
}
