/**
 * Snapmaker U1 CoreXY Kinematics & 4-Toolhead Thermal Timeline Simulator
 * Computes exact per-line timestamps, M109 thermal wait stalls, idle heater-minutes,
 * energy consumption (Wh), dock travel distance (mm), and thermal chart traces.
 */

import { U1_SPECS, DEFAULT_OPTIONS } from './constants.mjs';
import { parseGcodeLine } from './parser.mjs';

/**
 * Exact trapezoidal velocity profile duration (seconds) for distance d (mm),
 * target speed v (mm/s), and acceleration a (mm/s^2).
 */
export function trapezoidalMoveTime(distMm, speedMmPerSec, accelMmPerSec2) {
  if (distMm <= 1e-6) return 0;
  const v = Math.max(1.0, speedMmPerSec);
  const a = Math.max(50.0, accelMmPerSec2);
  const rampDist = (v * v) / a; // 2 * (0.5 * v^2 / a)
  if (distMm >= rampDist) {
    return (2 * v) / a + (distMm - rampDist) / v;
  }
  return 2 * Math.sqrt(distMm / a);
}

/**
 * Dock-to-print Euclidean distance for a toolchange event.
 */
export function computeDockTravelMm(fromTool, toTool, fromX, fromY, toX, toY, slotMap = [0, 1, 2, 3]) {
  const dFrom = U1_SPECS.docks[slotMap[fromTool] ?? fromTool];
  const dTo = U1_SPECS.docks[slotMap[toTool] ?? toTool];
  const parkDist = Math.hypot(dFrom.x - fromX, dFrom.y - fromY);
  const railDist = Math.hypot(dTo.x - dFrom.x, dTo.y - dFrom.y);
  const returnDist = Math.hypot(toX - dTo.x, toY - dTo.y);
  return parkDist + railDist + returnDist;
}

/**
 * Simulate full U1 execution of raw G-code lines to obtain exact baseline or optimized metrics.
 */
export function simulateU1Execution(rawLines, parsedMeta, options = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const heatRate = Math.max(0.5, opts.heatRateCPerSec);
  const coolRate = Math.max(0.2, opts.coolRateCPerSec);
  const amb = U1_SPECS.thermal.ambientTempC;

  let absXYZ = true;
  let relE = true;
  let curX = 0, curY = 0, curZ = 0, curE = 0, curF = 18000;
  let activeTool = parsedMeta?.initialTool ?? 0;
  let elapsedSec = 0;
  let motionTimeSec = 0;
  let toolchangeMechanicalSec = 0;
  let m109WaitSec = 0;
  let startupCalibSec = 0;
  let toolchangeCount = 0;
  let dockTravelMm = 0;
  let printTravelMm = 0;
  let extrusionTravelMm = 0;
  let totalExtrusionMm = [0, 0, 0, 0];
  let totalExtrudingMoves = 0;

  // Per-tool thermal state
  const temp = [amb, amb, amb, amb];
  const target = [0, 0, 0, 0];
  const activeHeaterSec = [0, 0, 0, 0];
  const idleHotSec = [0, 0, 0, 0];     // Time spent >= 120C while NOT actively printing
  const deadIdleHotSec = [0, 0, 0, 0]; // Time spent >= 120C AFTER tool's final extrusion!
  const toolWaitSec = [0, 0, 0, 0];
  const longSoakWarnings = [];

  // Pre-scan final extrusion line per tool (within print body) so we can attribute dead-idle bake accurately
  const lastExtrudeLine = [-1, -1, -1, -1];
  {
    let tScan = parsedMeta?.initialTool ?? 0;
    let rE = true;
    let cE = 0;
    let inBody = false;
    for (let i = 0; i < rawLines.length; i++) {
      const tr = rawLines[i].trim();
      if (tr === '; CHANGE_LAYER' || tr === ';BEFORE_LAYER_CHANGE') inBody = true;
      if (tr === 'PRINT_END') break;
      const p = parseGcodeLine(rawLines[i]);
      if (!p.cmd) continue;
      if (p.cmd === 'M82') rE = false;
      else if (p.cmd === 'M83') rE = true;
      else if (p.cmd === 'G92' && p.params.E !== undefined) cE = p.params.E;
      else if (/^T([0-3])$/.test(p.cmd)) tScan = Number(p.cmd.slice(1));
      else if (inBody && (p.cmd === 'G0' || p.cmd === 'G1') && p.params.E !== undefined) {
        const dE = rE ? p.params.E : p.params.E - cE;
        cE = rE ? cE + p.params.E : p.params.E;
        if (dE > 0) lastExtrudeLine[tScan] = i;
      }
    }
  }

  const timeAtLine = new Float64Array(rawLines.length);
  const thermalSamples = []; // Sampled timeline points for interactive chart
  let lastSampleSec = -10;
  let inBody = false;
  let inEnd = false;
  let pendingSwapFrom = null;
  let pendingSwapFromXY = [0, 0];

  const idleStreakStart = [null, null, null, null];
  const maxConcurrentHeatingSeen = { value: 0 };

  function advanceThermal(dt, lineIdx) {
    if (dt <= 0) return;
    let heatingNow = 0;
    for (let t = 0; t < 4; t++) {
      if (target[t] > amb + 5 && temp[t] < target[t] - 1) heatingNow++;
      if (target[t] > temp[t]) {
        temp[t] = Math.min(target[t], temp[t] + heatRate * dt);
      } else {
        const goal = Math.max(amb, target[t]);
        temp[t] = Math.max(goal, temp[t] - coolRate * dt);
      }
      if (inBody && !inEnd) {
        if (temp[t] >= 120) {
          if (t === activeTool) {
            activeHeaterSec[t] += dt;
            idleStreakStart[t] = null;
          } else {
            idleHotSec[t] += dt;
            if (lastExtrudeLine[t] >= 0 && lineIdx > lastExtrudeLine[t]) {
              deadIdleHotSec[t] += dt;
            }
            if (idleStreakStart[t] === null) idleStreakStart[t] = elapsedSec;
          }
        } else {
          idleStreakStart[t] = null;
        }
      }
    }
    if (heatingNow > maxConcurrentHeatingSeen.value) maxConcurrentHeatingSeen.value = heatingNow;
    elapsedSec += dt;

    if (elapsedSec - lastSampleSec >= 5.0 || thermalSamples.length === 0) {
      thermalSamples.push({
        t: Math.round(elapsedSec * 10) / 10,
        temps: temp.map((v) => Math.round(v * 10) / 10),
        targets: [...target],
        activeTool,
      });
      lastSampleSec = elapsedSec;
    }
  }

  const m109Events = [];

  for (let i = 0; i < rawLines.length; i++) {
    timeAtLine[i] = elapsedSec;
    const raw = rawLines[i];
    const trimmed = raw.trim();

    if (trimmed === '; CHANGE_LAYER' || trimmed === ';BEFORE_LAYER_CHANGE') {
      inBody = true;
    }
    if (trimmed === 'PRINT_END') {
      inEnd = true;
      for (let t = 0; t < 4; t++) target[t] = 0;
      continue;
    }

    const p = parseGcodeLine(raw);
    if (!p.cmd) continue;

    if (p.cmd === 'G90') absXYZ = true;
    else if (p.cmd === 'G91') absXYZ = false;
    else if (p.cmd === 'M82') relE = false;
    else if (p.cmd === 'M83') relE = true;
    else if (p.cmd === 'G92' && p.params.E !== undefined) curE = p.params.E;
    else if (p.cmd === 'SM_PRINT_AUTO_FEED' || p.cmd === 'SM_PRINT_FLOW_CALIBRATE') {
      const dt = U1_SPECS.motion.startupCalibPerToolSec / 2.0;
      startupCalibSec += dt;
      advanceThermal(dt, i);
    } else if (p.cmd === 'SM_PRINT_EXTRUDER_PREHEAT' && Number.isInteger(p.params.EXTRUDER)) {
      const t = p.params.EXTRUDER;
      if (t >= 0 && t < 4) target[t] = p.params.TEMP ?? 140;
    } else if (p.cmd === 'M104') {
      const t = p.params.T !== undefined ? Math.round(p.params.T) : activeTool;
      const s = p.params.S;
      if (t >= 0 && t < 4 && Number.isFinite(s)) {
        target[t] = s;
      }
    } else if (p.cmd === 'M109') {
      const t = p.params.T !== undefined ? Math.round(p.params.T) : activeTool;
      const s = p.params.S ?? p.params.R;
      if (t >= 0 && t < 4 && Number.isFinite(s)) {
        target[t] = s;
        if (s > temp[t] + 0.5) {
          const wait = (s - temp[t]) / heatRate;
          if (inBody && !inEnd) {
            m109WaitSec += wait;
            toolWaitSec[t] += wait;
            m109Events.push({
              lineIndex: i,
              tool: t,
              startTemp: Math.round(temp[t] * 10) / 10,
              targetTemp: s,
              waitSec: Math.round(wait * 10) / 10,
              atTimeSec: Math.round(elapsedSec * 10) / 10,
            });
          }
          advanceThermal(wait, i);
        } else if (inBody && !inEnd) {
          m109Events.push({
            lineIndex: i,
            tool: t,
            startTemp: Math.round(temp[t] * 10) / 10,
            targetTemp: s,
            waitSec: 0,
            atTimeSec: Math.round(elapsedSec * 10) / 10,
          });
        }
      }
    } else if (/^T([0-3])$/.test(p.cmd)) {
      const nextTool = Number(p.cmd.slice(1));
      if (inBody && !inEnd && nextTool !== activeTool) {
        toolchangeCount++;
        pendingSwapFrom = activeTool;
        pendingSwapFromXY = [curX, curY];
        toolchangeMechanicalSec += U1_SPECS.motion.toolchangeTimeSec;
        advanceThermal(U1_SPECS.motion.toolchangeTimeSec, i);
      }
      activeTool = nextTool;
    } else if (p.cmd === 'G0' || p.cmd === 'G1') {
      if (p.params.F !== undefined && p.params.F > 0) curF = p.params.F;
      const nx = p.params.X !== undefined ? (absXYZ ? p.params.X : curX + p.params.X) : curX;
      const ny = p.params.Y !== undefined ? (absXYZ ? p.params.Y : curY + p.params.Y) : curY;
      const nz = p.params.Z !== undefined ? (absXYZ ? p.params.Z : curZ + p.params.Z) : curZ;
      const dx = nx - curX;
      const dy = ny - curY;
      const dz = nz - curZ;
      const dXY = Math.hypot(dx, dy);
      const dZ = Math.abs(dz);

      let dE = 0;
      if (p.params.E !== undefined) {
        dE = relE ? p.params.E : p.params.E - curE;
        curE = relE ? curE + p.params.E : p.params.E;
      }

      if (pendingSwapFrom !== null && dXY > 0.1) {
        const dDock = computeDockTravelMm(pendingSwapFrom, activeTool, pendingSwapFromXY[0], pendingSwapFromXY[1], nx, ny);
        dockTravelMm += dDock;
        const dockMoveSec = trapezoidalMoveTime(dDock, U1_SPECS.motion.toolchangeSpeed, U1_SPECS.motion.maxAccelXY);
        toolchangeMechanicalSec += dockMoveSec;
        advanceThermal(dockMoveSec, i);
        pendingSwapFrom = null;
      }

      const feedMmPerSec = Math.min(
        dZ > 0 && dXY < 1e-4 ? U1_SPECS.motion.maxSpeedZ : U1_SPECS.motion.maxSpeedXY,
        curF / 60.0
      );
      let dt = 0;
      if (dXY > 1e-6) {
        const accel = dE > 0 ? U1_SPECS.motion.printAccel : U1_SPECS.motion.maxAccelXY;
        dt = Math.max(dt, trapezoidalMoveTime(dXY, feedMmPerSec, accel));
      }
      if (dZ > 1e-6) {
        dt = Math.max(dt, trapezoidalMoveTime(dZ, Math.min(U1_SPECS.motion.maxSpeedZ, feedMmPerSec), U1_SPECS.motion.maxAccelZ));
      }
      if (dXY < 1e-6 && dZ < 1e-6 && Math.abs(dE) > 1e-6) {
        dt = Math.abs(dE) / Math.min(U1_SPECS.motion.maxSpeedE, Math.max(5.0, curF / 60.0));
      }

      if (inBody && !inEnd) {
        motionTimeSec += dt;
        if (dE > 0) {
          extrusionTravelMm += dXY;
          totalExtrusionMm[activeTool] += dE;
          totalExtrudingMoves++;
        } else {
          printTravelMm += dXY;
        }
      }
      curX = nx;
      curY = ny;
      curZ = nz;
      advanceThermal(dt, i);
    }
  }

  // Final thermal sample
  thermalSamples.push({
    t: Math.round(elapsedSec * 10) / 10,
    temps: temp.map((v) => Math.round(v * 10) / 10),
    targets: [...target],
    activeTool,
  });

  // Compute heater energy in Wh
  const totalIdleHotSec = idleHotSec.reduce((a, b) => a + b, 0);
  const totalDeadIdleHotSec = deadIdleHotSec.reduce((a, b) => a + b, 0);
  const totalActiveHotSec = activeHeaterSec.reduce((a, b) => a + b, 0);
  const idleEnergyWh = (totalIdleHotSec / 3600) * U1_SPECS.thermal.standbyWattageW;
  const activeEnergyWh = (totalActiveHotSec / 3600) * U1_SPECS.thermal.activeWattageW;

  // Filament volume/mass calculation (1.75mm diameter => area = pi * 0.875^2 = 2.40528 mm^2)
  const crossSectionMm2 = Math.PI * Math.pow(opts.filamentDiameterMm / 2, 2);
  const totalExtrusionSumMm = totalExtrusionMm.reduce((a, b) => a + b, 0);
  const totalFilamentGrams = ((totalExtrusionSumMm * crossSectionMm2) / 1000) * opts.filamentDensityGPerCm3;

  return {
    totalTimeSec: elapsedSec,
    motionTimeSec,
    toolchangeMechanicalSec,
    m109WaitSec,
    startupCalibSec,
    toolchangeCount,
    dockTravelMm,
    printTravelMm,
    extrusionTravelMm,
    totalExtrusionMm,
    totalExtrusionSumMm,
    totalExtrudingMoves,
    totalFilamentGrams,
    idleHotSec,
    deadIdleHotSec,
    activeHeaterSec,
    toolWaitSec,
    totalIdleHotSec,
    totalDeadIdleHotSec,
    idleEnergyWh,
    totalEnergyWh: idleEnergyWh + activeEnergyWh,
    maxConcurrentHeatingSeen: maxConcurrentHeatingSeen.value,
    m109Events,
    timeAtLine,
    thermalSamples,
    longSoakWarnings,
  };
}
