/**
 * U1 SwapOpt — 5-Pass Exact Multi-Toolhead G-Code Optimizer for Snapmaker U1
 *
 * Pass 1 (DP Tool Order):       Exact layered shortest-path DP minimizing toolchanges across layers
 *                               with provable adhesion, support-order, and prime-tower safety locks.
 * Pass 2 (4! Slot Remap):       Exhaustive nozzle-class-preserving permutation over T0..T3 minimizing
 *                               total rear-dock travel distance (mm).
 * Pass 3 (Startup Prune):       Prunes unused-toolhead SM_PRINT_AUTO_FEED / SM_PRINT_FLOW_CALIBRATE
 *                               in stock OrcaSlicer machine_start_gcode.
 * Pass 4 (Last-Use Shutdown):   Immediately powers off permanently finished toolheads (M104 S0 T<n> A0),
 *                               directly solving Snapmaker Forum #42246.
 * Pass 5 (Lookahead & Sleep):   CoreXY kinematics-timed lookahead M104 preheating + long-gap deep sleep
 *                               with PSU concurrent-heater budget & zero-cost M109 fail-safe preservation.
 */

import { U1_SPECS, DEFAULT_OPTIONS } from './constants.mjs';
import { parseGcode, parseGcodeLine } from './parser.mjs';
import { simulateU1Execution, computeDockTravelMm } from './kinematics.mjs';

function bboxesOverlap(a, b, margin = 0.5) {
  if (!Number.isFinite(a.minX) || !Number.isFinite(b.minX)) return false;
  return !(
    a.maxX + margin < b.minX ||
    b.maxX + margin < a.minX ||
    a.maxY + margin < b.minY ||
    b.maxY + margin < a.minY
  );
}

/**
 * Determine whether a layer can be safely reordered across its tool blocks.
 */
function classifyLayerReorderSafety(layer, reorderMode) {
  if (reorderMode === 'off') {
    return { safe: false, reason: 'reorder_disabled' };
  }
  if (layer.index === 0) {
    return { safe: false, reason: 'layer_0_adhesion_lock' };
  }
  const activeBlocks = layer.blocks.filter((b) => b.extrudingMoves > 0);
  if (activeBlocks.length < 2) {
    return { safe: false, reason: 'single_tool_layer' };
  }
  // Check if any tool appears in multiple separated blocks (interleaved within same layer)
  const seen = new Set();
  for (const b of activeBlocks) {
    if (seen.has(b.tool)) {
      return { safe: false, reason: 'interleaved_same_tool' };
    }
    seen.add(b.tool);
  }
  if (layer.hasSkirtOrBrim) {
    return { safe: false, reason: 'skirt_or_brim_lock' };
  }
  if (layer.hasInterlockedTower) {
    return { safe: false, reason: 'empty_grid_prime_tower_lock' };
  }
  if (reorderMode === 'safe' && layer.hasPrimeTower) {
    return { safe: false, reason: 'prime_tower_safe_lock' };
  }
  // Check same-layer support/model XY overlap: if support & model overlap on same layer, lock order in safe mode
  for (let i = 0; i < activeBlocks.length; i++) {
    for (let j = i + 1; j < activeBlocks.length; j++) {
      const bi = activeBlocks[i];
      const bj = activeBlocks[j];
      const oneIsSupport =
        (bi.hasSupport || bi.hasSupportInterface) !== (bj.hasSupport || bj.hasSupportInterface);
      if (oneIsSupport && bboxesOverlap(bi.bbox, bj.bbox, 1.0)) {
        return { safe: false, reason: 'xy_support_overlap_lock' };
      }
    }
  }
  return { safe: true, reason: 'safe_independent_blocks' };
}

/**
 * Generate all permutations of an array.
 */
function permutations(arr) {
  if (arr.length <= 1) return [arr.slice()];
  const out = [];
  for (let i = 0; i < arr.length; i++) {
    const rest = arr.slice(0, i).concat(arr.slice(i + 1));
    for (const p of permutations(rest)) {
      out.push([arr[i], ...p]);
    }
  }
  return out;
}

/**
 * Strip leading toolchange macro & trailing standby M104 from a block's raw lines
 * so the printing payload can be cleanly relocated with regenerated U1 toolchange G-code.
 */
function extractBlockPayload(rawLines, block) {
  const lines = rawLines.slice(block.startLine, block.endLine + 1);
  // Find where the leading toolchange macro ends (last T<n>, SM_PRINT_PREEXTRUDE_FILAMENT, or G90 before first print move)
  let payloadStart = 0;
  let sawToolCmd = false;
  for (let i = 0; i < lines.length; i++) {
    const tr = lines[i].trim();
    const p = parseGcodeLine(lines[i]);
    if (/^T[0-3]$/.test(p.cmd || '')) {
      sawToolCmd = true;
      payloadStart = i + 1;
      continue;
    }
    if (sawToolCmd) {
      if (
        p.cmd === 'SM_PRINT_PREEXTRUDE_FILAMENT' ||
        p.cmd === 'SET_VELOCITY_LIMIT' ||
        p.cmd === 'G90' ||
        p.cmd === 'M400' ||
        tr === '' ||
        tr === '; CP TOOLCHANGE END'
      ) {
        payloadStart = i + 1;
        continue;
      }
      break;
    }
    // If we hit an extruding move before seeing T<n>, there was no leading toolchange header
    if ((p.cmd === 'G0' || p.cmd === 'G1') && p.params.E !== undefined && p.params.E > 0) {
      payloadStart = 0;
      break;
    }
  }

  // Also trim trailing standby M104 S<standby> T<block.tool> at the very end of the block (will be re-emitted on swap)
  let payloadEnd = lines.length;
  while (payloadEnd > payloadStart) {
    const last = lines[payloadEnd - 1].trim();
    const p = parseGcodeLine(last);
    if (
      p.cmd === 'M104' &&
      (p.params.T === undefined || p.params.T === block.tool) &&
      p.params.S !== undefined &&
      p.params.S <= 185
    ) {
      payloadEnd--;
      continue;
    }
    if (last === '; [U1-Standby]' || last === '; standby') {
      payloadEnd--;
      continue;
    }
    break;
  }

  return lines.slice(payloadStart, payloadEnd);
}

/**
 * Emit official Snapmaker U1 change_filament_gcode sequence (exact syntax from Snapmaker U1 (0.4 nozzle).json).
 */
function buildU1ToolchangeBlock(prevTool, nextTool, layerIndex, layerZ, meta, isFirstLayer) {
  const nextTemp = isFirstLayer ? meta.firstLayerTemps[nextTool] : meta.printTemps[nextTool];
  const prevIdle = meta.idleTemps[prevTool];
  const lines = [];
  if (prevIdle > 0 && prevIdle < meta.printTemps[prevTool]) {
    lines.push(`M104 S${prevIdle} T${prevTool} ; standby previous tool`);
  }
  lines.push(`; Change Tool${prevTool} -> Tool${nextTool} (layer ${layerIndex})`);
  lines.push('G91');
  lines.push('G1 Z1.5 F600');
  lines.push('G90');
  lines.push(`G1 F${Math.round(U1_SPECS.motion.toolchangeSpeed * 60)}`);
  lines.push(`; ${layerIndex}`);
  lines.push(`M109 S${nextTemp} T${nextTool}`);
  lines.push('M400');
  lines.push(`T${nextTool}`);
  if (String(meta.filamentTypes[nextTool] || '').toUpperCase().includes('PVA')) {
    lines.push('SET_VELOCITY_LIMIT ACCEL=3000');
  }
  lines.push(`SM_PRINT_PREEXTRUDE_FILAMENT INDEX=${nextTool}`);
  lines.push('G90');
  if (Number.isFinite(layerZ) && layerZ > 0) {
    lines.push(`G1 Z${layerZ.toFixed(3).replace(/\.?0+$/, '')} F600`);
  }
  return lines;
}

/**
 * Pass 1: Exact Layered DP Tool-Order Optimizer
 */
function runDpToolOrderPass(parsed, opts) {
  const { rawLines, layers, meta } = parsed;
  if (!opts.enableDpToolOrder || opts.reorderMode === 'off' || layers.length === 0) {
    return {
      lines: rawLines.slice(),
      stats: {
        enabled: false,
        layersTotal: layers.length,
        layersReordered: 0,
        layersLocked: layers.length,
        lockReasons: {},
        swapsBefore: parsed.toolchanges.length,
        swapsAfter: parsed.toolchanges.length,
        swapsSaved: 0,
      },
      layerDecisions: layers.map((l) => ({
        layer: l.index,
        safe: false,
        reason: 'reorder_disabled',
        beforeOrder: l.toolsOrder,
        afterOrder: l.toolsOrder,
      })),
    };
  }

  const lockReasons = {};
  const layerCandidates = [];

  for (const layer of layers) {
    const activeBlocks = layer.blocks.filter((b) => b.extrudingMoves > 0);
    const safety = classifyLayerReorderSafety(layer, opts.reorderMode);
    if (!safety.safe) {
      lockReasons[safety.reason] = (lockReasons[safety.reason] || 0) + 1;
      layerCandidates.push({
        layer,
        safe: false,
        reason: safety.reason,
        candidates: [
          {
            order: activeBlocks,
            startTool: activeBlocks.length > 0 ? activeBlocks[0].tool : null,
            endTool: activeBlocks.length > 0 ? activeBlocks[activeBlocks.length - 1].tool : null,
            internalSwaps: Math.max(0, activeBlocks.length - 1),
            internalTravel: 0,
          },
        ],
      });
    } else {
      // Enumerate all <= 24 permutations of activeBlocks (since toolCount <= 4)
      const perms = permutations(activeBlocks);
      const candidates = perms.map((order) => {
        let travel = 0;
        for (let i = 0; i < order.length - 1; i++) {
          travel += Math.hypot(order[i + 1].startX - order[i].endX, order[i + 1].startY - order[i].endY);
        }
        return {
          order,
          startTool: order[0].tool,
          endTool: order[order.length - 1].tool,
          internalSwaps: order.length - 1,
          internalTravel: travel,
        };
      });
      layerCandidates.push({ layer, safe: true, reason: safety.reason, candidates });
    }
  }

  // Forward DP: dp[L][candIdx] = { cost, travel, prevCandIdx }
  // Cost prioritizes minimizing total toolchanges (weight 1e6), tie-broken by XY travel (weight 1)
  const dp = [];
  for (let L = 0; L < layerCandidates.length; L++) {
    const lc = layerCandidates[L];
    const row = [];
    for (let c = 0; c < lc.candidates.length; c++) {
      const cand = lc.candidates[c];
      if (L === 0) {
        const initSwap = cand.startTool !== null && cand.startTool !== meta.initialTool ? 1 : 0;
        const swaps = initSwap + cand.internalSwaps;
        row.push({ swaps, travel: cand.internalTravel, prevIdx: -1 });
      } else {
        let bestSwaps = Infinity;
        let bestTravel = Infinity;
        let bestPrev = 0;
        const prevLc = layerCandidates[L - 1];
        for (let p = 0; p < prevLc.candidates.length; p++) {
          const prevCand = prevLc.candidates[p];
          const prevDp = dp[L - 1][p];
          const boundarySwap =
            prevCand.endTool !== null && cand.startTool !== null && prevCand.endTool !== cand.startTool
              ? 1
              : 0;
          const totalSwaps = prevDp.swaps + boundarySwap + cand.internalSwaps;
          const boundaryTravel =
            prevCand.order.length > 0 && cand.order.length > 0
              ? Math.hypot(
                  cand.order[0].startX - prevCand.order[prevCand.order.length - 1].endX,
                  cand.order[0].startY - prevCand.order[prevCand.order.length - 1].endY
                )
              : 0;
          const totalTravel = prevDp.travel + boundaryTravel + cand.internalTravel;
          if (totalSwaps < bestSwaps || (totalSwaps === bestSwaps && totalTravel < bestTravel)) {
            bestSwaps = totalSwaps;
            bestTravel = totalTravel;
            bestPrev = p;
          }
        }
        row.push({ swaps: bestSwaps, travel: bestTravel, prevIdx: bestPrev });
      }
    }
    dp.push(row);
  }

  // Backtrack optimal candidate per layer
  const lastRow = dp[dp.length - 1];
  let bestEndIdx = 0;
  for (let c = 1; c < lastRow.length; c++) {
    if (
      lastRow[c].swaps < lastRow[bestEndIdx].swaps ||
      (lastRow[c].swaps === lastRow[bestEndIdx].swaps && lastRow[c].travel < lastRow[bestEndIdx].travel)
    ) {
      bestEndIdx = c;
    }
  }

  const chosenCand = new Array(layerCandidates.length);
  let idx = bestEndIdx;
  for (let L = layerCandidates.length - 1; L >= 0; L--) {
    chosenCand[L] = layerCandidates[L].candidates[idx];
    idx = dp[L][idx].prevIdx;
  }

  // Reconstruct G-code cleanly
  const outLines = [];
  for (let i = 0; i <= parsed.preambleEndLine; i++) outLines.push(rawLines[i]);

  let currentActiveTool = meta.initialTool;
  let layersReordered = 0;
  let swapsBefore = 0;
  let swapsAfter = 0;
  const layerDecisions = [];

  // Compute exact baseline swaps across layers
  {
    let tPrev = meta.initialTool;
    for (const l of layers) {
      for (const t of l.toolsOrder) {
        if (t !== tPrev) {
          swapsBefore++;
          tPrev = t;
        }
      }
    }
  }

  for (let L = 0; L < layers.length; L++) {
    const layer = layers[L];
    const lc = layerCandidates[L];
    const chosen = chosenCand[L];
    const origOrder = layer.blocks.filter((b) => b.extrudingMoves > 0).map((b) => b.tool);
    const newOrder = chosen.order.map((b) => b.tool);
    const changedOrder = JSON.stringify(origOrder) !== JSON.stringify(newOrder);

    // Check if layer enters on a tool that matches currentActiveTool even when original had a boundary swap!
    const prevLayerEndOriginal =
      L === 0
        ? meta.initialTool
        : layers[L - 1].toolsOrder.length > 0
          ? layers[L - 1].toolsOrder[layers[L - 1].toolsOrder.length - 1]
          : meta.initialTool;
    const origBoundaryHadSwap = origOrder.length > 0 && origOrder[0] !== prevLayerEndOriginal;
    const newBoundaryHasSwap = newOrder.length > 0 && newOrder[0] !== currentActiveTool;
    const needsRebuild = changedOrder || origBoundaryHadSwap !== newBoundaryHasSwap;

    if (changedOrder) layersReordered++;

    layerDecisions.push({
      layer: layer.index,
      z: layer.z,
      safe: lc.safe,
      reason: lc.reason,
      changedOrder,
      beforeOrder: origOrder,
      afterOrder: newOrder,
    });

    if (!needsRebuild) {
      // Emit original layer verbatim — zero touch!
      for (let i = layer.startLine; i <= layer.endLine; i++) {
        outLines.push(rawLines[i]);
      }
      for (const t of newOrder) {
        if (t !== currentActiveTool) {
          swapsAfter++;
          currentActiveTool = t;
        }
      }
      continue;
    }

    // Emit layer preamble (CHANGE_LAYER, BEFORE_LAYER_CHANGE, G92 E0, TIMELAPSE_TAKE_FRAME, AFTER_LAYER_CHANGE, SET_PRINT_STATS_INFO)
    // Strip any stale standby M104 S<standby> from the old layer-boundary toolchange so a continuing tool never gets cooled!
    for (let i = layer.startLine; i <= layer.preambleEndLine; i++) {
      const lp = parseGcodeLine(rawLines[i]);
      const lt = lp.params.T !== undefined ? Math.round(lp.params.T) : currentActiveTool;
      if (lp.cmd === 'M104' && lp.params.S !== undefined && lp.params.S <= Math.min(185, (meta.printTemps[lt] || 220) - 15)) {
        continue;
      }
      outLines.push(rawLines[i]);
    }
    if (changedOrder) {
      outLines.push(
        `; [U1-SwapOpt] Layer ${layer.index} DP tool order: [${origOrder.map((t) => 'T' + t).join('->')}] -> [${newOrder.map((t) => 'T' + t).join('->')}]`
      );
    }

    for (let bIdx = 0; bIdx < chosen.order.length; bIdx++) {
      const blk = chosen.order[bIdx];
      const payload = extractBlockPayload(rawLines, blk);

      if (blk.tool !== currentActiveTool) {
        swapsAfter++;
        const tcLines = buildU1ToolchangeBlock(
          currentActiveTool,
          blk.tool,
          layer.index,
          layer.z,
          meta,
          layer.index === 0
        );
        for (const l of tcLines) outLines.push(l);
        currentActiveTool = blk.tool;
      } else {
        // Same tool seamlessly continues across layer boundary — ensure modal state & exact Z!
        outLines.push(`; [U1-SwapOpt] Eliminated redundant toolchange at layer ${layer.index} (staying on T${blk.tool})`);
        outLines.push('G90');
        outLines.push(blk.entryRelE ? 'M83' : 'M82');
        if (Number.isFinite(layer.z) && layer.z > 0) {
          outLines.push(`G1 Z${layer.z.toFixed(3).replace(/\.?0+$/, '')} F600`);
        }
      }

      // Restore block entry feedrate safely before payload if first move lacks F
      outLines.push(`G1 F${Math.round(blk.entryF)}`);
      for (const l of payload) outLines.push(l);
    }
  }

  // Emit postamble verbatim
  for (let i = parsed.postambleStartLine; i < rawLines.length; i++) {
    outLines.push(rawLines[i]);
  }

  return {
    lines: outLines,
    stats: {
      enabled: true,
      layersTotal: layers.length,
      layersReordered,
      layersLocked: layers.length - layerCandidates.filter((x) => x.safe).length,
      lockReasons,
      swapsBefore,
      swapsAfter,
      swapsSaved: Math.max(0, swapsBefore - swapsAfter),
    },
    layerDecisions,
  };
}

/**
 * Pass 2: Exhaustive Nozzle-Class-Preserving 4! Dock-Geometry Slot Assignment
 */
function computeOptimalSlotAssignment(parsed) {
  // Partition tools 0..3 by hardware compatibility class: (nozzleDiameter, nozzleVolumeType)
  const classes = new Map();
  for (let t = 0; t < 4; t++) {
    const key = `${parsed.meta.nozzleDiameters[t]}|${parsed.meta.nozzleVolumeTypes[t]}`;
    if (!classes.has(key)) classes.set(key, []);
    classes.get(key).push(t);
  }

  // Generate Cartesian product of permutations within each nozzle class
  const classLists = [...classes.values()];
  let validPerms = [[0, 1, 2, 3]];
  const classPermSets = classLists.map((cls) => {
    const ps = permutations(cls);
    return { cls, ps };
  });

  function buildPerms(idx, current) {
    if (idx === classPermSets.length) {
      return [current.slice()];
    }
    const { cls, ps } = classPermSets[idx];
    const results = [];
    for (const p of ps) {
      const next = current.slice();
      for (let i = 0; i < cls.length; i++) {
        next[cls[i]] = p[i]; // oldTool cls[i] -> newPhysicalSlot p[i]
      }
      results.push(...buildPerms(idx + 1, next));
    }
    return results;
  }
  validPerms = buildPerms(0, [0, 1, 2, 3]);

  // Extract toolchange XY transition pairs from parsed layers
  const transitions = [];
  let prevTool = parsed.meta.initialTool;
  let prevXY = [U1_SPECS.docks[prevTool].x, U1_SPECS.docks[prevTool].y];
  for (const layer of parsed.layers) {
    for (const blk of layer.blocks) {
      if (blk.extrudingMoves === 0) continue;
      if (blk.tool !== prevTool) {
        transitions.push({
          fromTool: prevTool,
          toTool: blk.tool,
          fromX: prevXY[0],
          fromY: prevXY[1],
          toX: Number.isFinite(blk.bbox.minX) ? (blk.bbox.minX + blk.bbox.maxX) / 2 : blk.startX,
          toY: Number.isFinite(blk.bbox.minY) ? (blk.bbox.minY + blk.bbox.maxY) / 2 : blk.startY,
        });
      }
      prevTool = blk.tool;
      prevXY = [blk.endX, blk.endY];
    }
  }

  function evalPerm(perm) {
    let dist = 0;
    for (const tr of transitions) {
      dist += computeDockTravelMm(tr.fromTool, tr.toTool, tr.fromX, tr.fromY, tr.toX, tr.toY, perm);
    }
    return dist;
  }

  const identityDist = evalPerm([0, 1, 2, 3]);
  let bestPerm = [0, 1, 2, 3];
  let bestDist = identityDist;

  for (const perm of validPerms) {
    const d = evalPerm(perm);
    if (d + 1e-3 < bestDist) {
      bestDist = d;
      bestPerm = perm;
    }
  }

  const isIdentity = bestPerm.every((v, i) => v === i);
  const savedDistMm = Math.max(0, identityDist - bestDist);
  const savedTimeSec = savedDistMm / U1_SPECS.motion.toolchangeSpeed;

  const spoolChecklist = [0, 1, 2, 3].map((oldT) => ({
    logicalTool: oldT,
    physicalSlot: bestPerm[oldT],
    material: parsed.meta.filamentTypes[oldT],
    color: parsed.meta.filamentColors[oldT],
    nozzleDiameter: parsed.meta.nozzleDiameters[oldT],
    used: parsed.tools[oldT].used,
  }));

  return {
    evaluatedPermutations: validPerms.length,
    nozzleClasses: [...classes.entries()].map(([k, v]) => ({ classKey: k, tools: v })),
    mapping: bestPerm, // mapping[oldTool] = newPhysicalSlot
    isIdentity,
    currentDockTravelMm: Math.round(identityDist * 10) / 10,
    optimalDockTravelMm: Math.round(bestDist * 10) / 10,
    savedDockTravelMm: Math.round(savedDistMm * 10) / 10,
    savedDockTimeSec: Math.round(savedTimeSec * 10) / 10,
    spoolChecklist,
  };
}

/**
 * Atomically apply a permutation perm[oldTool] = newSlot across every G-code command & config array.
 */
function applySlotRemapToLines(lines, perm) {
  if (perm.every((v, i) => v === i)) return lines.slice();

  // Inverse mapping inv[newSlot] = oldTool (for reordering 4-element config arrays)
  const inv = [0, 1, 2, 3];
  for (let oldT = 0; oldT < 4; oldT++) inv[perm[oldT]] = oldT;

  const arrayConfigKeys = new Set([
    'filament_type',
    'filament_colour',
    'extruder_colour',
    'nozzle_temperature',
    'nozzle_temperature_initial_layer',
    'idle_temperature',
    'filament_volume_type',
    'nozzle_diameter',
  ]);

  const out = [];
  out.push(
    `; [U1-SwapOpt] Physical Toolhead Slot Remap Applied: ${[0, 1, 2, 3].map((t) => `orig T${t} -> slot T${perm[t]}`).join(', ')}`
  );

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.startsWith(';')) {
      // Remap "; Change ToolA -> ToolB" comments
      if (trimmed.startsWith('; Change Tool')) {
        out.push(
          raw.replace(/Tool([0-3])\s*->\s*Tool([0-3])/g, (_, a, b) => `Tool${perm[Number(a)]} -> Tool${perm[Number(b)]}`)
        );
        continue;
      }
      // Remap 4-element slicer config arrays
      const eq = trimmed.indexOf('=');
      if (eq > 1) {
        const key = trimmed.slice(1, eq).trim().toLowerCase();
        if (arrayConfigKeys.has(key)) {
          const valPart = trimmed.slice(eq + 1).trim();
          const sep = valPart.includes(';') ? ';' : ',';
          const arr = valPart.split(sep).map((s) => s.trim());
          if (arr.length >= 4) {
            const reordered = arr.slice();
            for (let newS = 0; newS < 4; newS++) reordered[newS] = arr[inv[newS]];
            out.push(`; ${key} = ${reordered.join(sep)}`);
            continue;
          }
        }
      }
      out.push(raw);
      continue;
    }

    const semi = raw.indexOf(';');
    let code = semi >= 0 ? raw.slice(0, semi) : raw;
    const comment = semi >= 0 ? raw.slice(semi) : '';

    // 1. Standalone T0..T3 toolchange command
    if (/^\s*T([0-3])\b/.test(code)) {
      code = code.replace(/^(\s*)T([0-3])\b/, (_, ws, t) => `${ws}T${perm[Number(t)]}`);
    }
    // 2. M104 / M109 ... T<n>
    else if (/^\s*M10[49]\b/.test(code)) {
      code = code.replace(/\bT([0-3])\b/g, (_, t) => `T${perm[Number(t)]}`);
    }
    // 3. Snapmaker U1 Klipper macros with EXTRUDER=<n> or INDEX=<n>
    else if (/\b(SM_PRINT_|PRINT_START)/.test(code)) {
      code = code.replace(/\b(EXTRUDER|INDEX|TOOL)=([0-3])\b/g, (_, k, t) => `${k}=${perm[Number(t)]}`);
    }

    out.push(code + comment);
  }
  return out;
}

/**
 * Pass 3: Unused-Toolhead Startup Calibration Pruning
 */
function runPruneUnusedStartupPass(lines, parsed, opts) {
  if (!opts.enablePruneUnusedStartup || parsed.unusedTools.length === 0) {
    return {
      lines: lines.slice(),
      prunedCount: 0,
      prunedTools: [],
      estimatedStartupSavedSec: 0,
    };
  }
  const unusedSet = new Set(parsed.unusedTools);
  const out = [];
  let prunedCount = 0;
  const prunedToolsSet = new Set();
  let reachedBody = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (trimmed === '; CHANGE_LAYER' || trimmed === ';BEFORE_LAYER_CHANGE') {
      reachedBody = true;
    }
    if (!reachedBody) {
      const p = parseGcodeLine(raw);
      if (
        (p.cmd === 'SM_PRINT_AUTO_FEED' ||
          p.cmd === 'SM_PRINT_FLOW_CALIBRATE' ||
          p.cmd === 'SM_PRINT_EXTRUDER_PREHEAT') &&
        Number.isInteger(p.params.EXTRUDER) &&
        unusedSet.has(p.params.EXTRUDER)
      ) {
        out.push(`; [U1-SwapOpt] Pruned unused T${p.params.EXTRUDER} startup step: ${trimmed}`);
        prunedCount++;
        prunedToolsSet.add(p.params.EXTRUDER);
        continue;
      }
    }
    out.push(raw);
  }

  const prunedTools = [...prunedToolsSet].sort();
  return {
    lines: out,
    prunedCount,
    prunedTools,
    estimatedStartupSavedSec: Math.round(prunedTools.length * U1_SPECS.motion.startupCalibPerToolSec),
  };
}

/**
 * Passes 4 & 5: Last-Use Immediate Shutdown + Long-Gap Deep Sleep + Kinematics-Timed Lookahead Preheat
 */
function runThermalOptimizationPass(lines, parsed, opts) {
  if (!opts.enableLastUseShutdown && !opts.enableLookaheadPreheat && !opts.enableDeepSleep) {
    return {
      lines: lines.slice(),
      shutdownEvents: [],
      deepSleepEvents: [],
      preheatEvents: [],
    };
  }

  // Run kinematics simulation on current G-code to get exact line timestamps & active tool trace
  const sim = simulateU1Execution(lines, parsed.meta, opts);
  const { timeAtLine } = sim;

  // Build exact tool activity timeline: for each line, record activeTool, lastExtrudeLine, and M109/T swaps
  const lastExtrudeLine = [-1, -1, -1, -1];
  const toolUseWindows = [[], [], [], []]; // Array of { startLine, endLine, startTime, endTime, swapLine, m109Line, targetTemp, layerIndex }
  let activeTool = parsed.meta.initialTool;
  let inBody = false;
  let inEnd = false;
  let relE = true;
  let curE = 0;
  let curLayer = -1;

  // Track where G91 relative mode is active so we NEVER inject M104 inside a G91 lift block
  const inRelativeXYZ = new Uint8Array(lines.length);
  let absXYZ = true;

  // Track every M109 S<temp> T<n> inside print body and match to its active tool window
  const pendingM109ForTool = [null, null, null, null];
  const standbyLinesAfterLastUse = new Set();

  let currentWindow = null;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === '; CHANGE_LAYER' || trimmed === ';BEFORE_LAYER_CHANGE') {
      if (!inBody || i > 0) {
        inBody = true;
        if (trimmed === '; CHANGE_LAYER') curLayer++;
      }
    }
    if (trimmed === 'PRINT_END') {
      inEnd = true;
      if (currentWindow) {
        currentWindow.endLine = i - 1;
        currentWindow.endTime = timeAtLine[Math.max(0, i - 1)];
        currentWindow = null;
      }
      break;
    }

    const p = parseGcodeLine(lines[i]);
    if (p.cmd === 'G90') absXYZ = true;
    else if (p.cmd === 'G91') absXYZ = false;
    inRelativeXYZ[i] = absXYZ ? 0 : 1;

    if (!p.cmd) continue;
    if (p.cmd === 'M82') relE = false;
    else if (p.cmd === 'M83') relE = true;
    else if (p.cmd === 'G92' && p.params.E !== undefined) curE = p.params.E;

    if (inBody && !inEnd) {
      if (p.cmd === 'M109') {
        const t = p.params.T !== undefined ? Math.round(p.params.T) : activeTool;
        const s = p.params.S ?? p.params.R;
        if (t >= 0 && t < 4 && Number.isFinite(s) && s >= U1_SPECS.thermal.minExtrudeTempC) {
          pendingM109ForTool[t] = { lineIndex: i, temp: s, layerIndex: curLayer };
        }
      } else if (/^T([0-3])$/.test(p.cmd)) {
        const nextTool = Number(p.cmd.slice(1));
        if (currentWindow && currentWindow.tool !== nextTool) {
          currentWindow.endLine = i - 1;
          currentWindow.endTime = timeAtLine[Math.max(0, i - 1)];
          currentWindow = null;
        }
        if (!currentWindow || currentWindow.tool !== nextTool) {
          const m109 = pendingM109ForTool[nextTool];
          currentWindow = {
            tool: nextTool,
            swapLine: i,
            m109Line: m109 ? m109.lineIndex : i,
            targetTemp: m109 ? m109.temp : parsed.meta.printTemps[nextTool],
            startLine: i,
            endLine: i,
            startTime: timeAtLine[m109 ? m109.lineIndex : i],
            endTime: timeAtLine[i],
            layerIndex: Math.max(0, curLayer),
            hasExtrusion: false,
          };
          toolUseWindows[nextTool].push(currentWindow);
          pendingM109ForTool[nextTool] = null;
        }
        activeTool = nextTool;
      } else if ((p.cmd === 'G0' || p.cmd === 'G1') && p.params.E !== undefined) {
        const dE = relE ? p.params.E : p.params.E - curE;
        curE = relE ? curE + p.params.E : p.params.E;
        if (dE > 0) {
          lastExtrudeLine[activeTool] = i;
          if (!currentWindow) {
            currentWindow = {
              tool: activeTool,
              swapLine: i,
              m109Line: i,
              targetTemp: parsed.meta.printTemps[activeTool],
              startLine: i,
              endLine: i,
              startTime: timeAtLine[i],
              endTime: timeAtLine[i],
              layerIndex: Math.max(0, curLayer),
              hasExtrusion: true,
            };
            toolUseWindows[activeTool].push(currentWindow);
          }
          currentWindow.hasExtrusion = true;
          currentWindow.endLine = i;
          currentWindow.endTime = timeAtLine[i];
        }
      }
    }
  }

  // Insertions map: lineIndex -> array of lines to insert BEFORE lineIndex
  const insertBefore = new Map();
  const insertAfter = new Map();
  const commentOutLine = new Set();

  function addBefore(lineIdx, arr) {
    if (!insertBefore.has(lineIdx)) insertBefore.set(lineIdx, []);
    insertBefore.get(lineIdx).push(...arr);
  }
  function addAfter(lineIdx, arr) {
    if (!insertAfter.has(lineIdx)) insertAfter.set(lineIdx, []);
    insertAfter.get(lineIdx).push(...arr);
  }

  const shutdownEvents = [];
  const deepSleepEvents = [];
  const preheatEvents = [];

  // Pass 4: Last-Use Immediate Heater Shutdown (M104 S0 T<n> A0)
  if (opts.enableLastUseShutdown) {
    const printEndLine = parsed.postambleStartLine < lines.length ? parsed.postambleStartLine : lines.length - 1;
    const printEndTime = timeAtLine[Math.min(printEndLine, timeAtLine.length - 1)] || sim.totalTimeSec;

    for (let t = 0; t < 4; t++) {
      if (lastExtrudeLine[t] < 0) continue;
      const lastTime = timeAtLine[lastExtrudeLine[t]];
      const remainingSec = Math.max(0, printEndTime - lastTime);
      // Only worth emitting explicit early shutdown if at least 15 seconds remain in print
      if (remainingSec < 15) continue;

      // Suppress any redundant standby M104 S>0 T<t> after lastExtrudeLine[t] before PRINT_END
      for (let i = lastExtrudeLine[t] + 1; i < printEndLine; i++) {
        const p = parseGcodeLine(lines[i]);
        if (p.cmd === 'M104' && p.params.T === t && p.params.S > 0) {
          commentOutLine.add(i);
          standbyLinesAfterLastUse.add(i);
        }
      }

      // Inject M104 S0 T<t> A0 immediately after lastExtrudeLine[t] (at first safe non-G91 line)
      let shutLine = lastExtrudeLine[t];
      while (shutLine + 1 < printEndLine && inRelativeXYZ[shutLine + 1]) shutLine++;

      addAfter(shutLine, [
        `; [U1-SwapOpt] T${t} finished permanently (saves ${(remainingSec / 60).toFixed(1)} min idle bake) — heater OFF`,
        `M104 S0 T${t} A0`,
      ]);
      shutdownEvents.push({
        tool: t,
        lineIndex: shutLine,
        atTimeSec: Math.round(lastTime * 10) / 10,
        remainingPrintSec: Math.round(remainingSec * 10) / 10,
        savedIdleMinutes: Math.round((remainingSec / 60) * 10) / 10,
      });
    }
  }

  // Pass 5: Long-Gap Deep Sleep & Kinematics-Timed Lookahead Preheat (with PSU concurrent heater budget)
  const scheduledHeatWindows = []; // { tool, startSec, endSec }

  function countConcurrentPreheats(tStart, tEnd, excludeTool) {
    let cnt = 0;
    for (const w of scheduledHeatWindows) {
      if (w.tool === excludeTool) continue;
      if (w.startSec < tEnd && tStart < w.endSec) cnt++;
    }
    return cnt;
  }

  const maxExtraPreheats = Math.max(1, (opts.maxConcurrentHeaters || 2) - 1); // 1 slot reserved for active extruder

  for (let t = 0; t < 4; t++) {
    const wins = toolUseWindows[t].filter((w) => w.hasExtrusion);
    for (let wIdx = 0; wIdx < wins.length; wIdx++) {
      const win = wins[wIdx];
      const prevWin = wIdx > 0 ? wins[wIdx - 1] : null;
      const prevEndLine = prevWin ? prevWin.endLine : 0;
      const prevEndTime = prevWin ? prevWin.endTime : 0;
      const swapTime = win.startTime;
      const idleGap = swapTime - prevEndTime;

      // Determine standby / deep-sleep floor temperature during this gap
      let floorTemp = parsed.meta.idleTemps[t];
      if (!prevWin) {
        // First time this non-initial tool is used in the print!
        if (t === parsed.meta.initialTool) continue;
        floorTemp = U1_SPECS.thermal.ambientTempC;
      } else if (opts.enableDeepSleep && idleGap >= opts.deepSleepThresholdSec) {
        floorTemp = Math.max(U1_SPECS.thermal.ambientTempC, opts.deepSleepTempC);
        // Inject deep sleep right after prevWin.endLine (and suppress standby M104 immediately after it)
        let sleepLine = prevWin.endLine;
        const maxScan = Math.min(win.m109Line - 1, prevWin.endLine + 12);
        for (let k = prevWin.endLine + 1; k <= maxScan; k++) {
          const pk = parseGcodeLine(lines[k]);
          if (pk.cmd === 'M104' && pk.params.T === t && pk.params.S > opts.deepSleepTempC) {
            commentOutLine.add(k);
          }
        }
        const sleepCmd = opts.deepSleepTempC === 0 ? `M104 S0 T${t} A0` : `M104 S${opts.deepSleepTempC} T${t}`;
        addAfter(sleepLine, [
          `; [U1-SwapOpt] T${t} idle gap ${Math.round(idleGap)}s >= ${opts.deepSleepThresholdSec}s — deep sleep`,
          sleepCmd,
        ]);
        deepSleepEvents.push({
          tool: t,
          fromLine: sleepLine,
          untilLine: win.m109Line,
          idleGapSec: Math.round(idleGap * 10) / 10,
          sleepTempC: opts.deepSleepTempC,
        });
      }

      if (!opts.enableLookaheadPreheat) continue;
      // Only need lookahead preheat if tool cools below targetTemp before swap
      const cooledDelta = Math.min(
        Math.max(0, win.targetTemp - floorTemp),
        idleGap * opts.coolRateCPerSec
      );
      if (cooledDelta < 5.0) continue;

      const estimatedStartTemp = Math.max(floorTemp, win.targetTemp - cooledDelta);
      const warmupSec = Math.ceil((win.targetTemp - estimatedStartTemp) / opts.heatRateCPerSec);
      const leadSec = warmupSec + opts.preheatSafetyMarginSec;

      // Desired injection time: leadSec before win.m109Line, strictly after prevEndTime
      let targetInjectTime = Math.max(prevEndTime + 2.0, swapTime - leadSec);

      // Enforce PSU concurrent-heater budget (don't exceed maxConcurrentHeaters simultaneously)
      while (
        targetInjectTime < swapTime - 3.0 &&
        countConcurrentPreheats(targetInjectTime, swapTime, t) >= maxExtraPreheats
      ) {
        targetInjectTime += 2.0;
      }

      if (swapTime - targetInjectTime < 2.0) continue;

      // Binary search timeAtLine in [prevEndLine + 1, win.m109Line - 1]
      let lo = Math.max(parsed.preambleEndLine + 1, prevEndLine + 1);
      let hi = win.m109Line - 1;
      if (lo >= hi) continue;

      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (timeAtLine[mid] < targetInjectTime) lo = mid + 1;
        else hi = mid;
      }
      let injectLine = lo;

      // Never inject inside a G91 relative lift block or inside a toolchange sequence
      while (injectLine > prevEndLine + 1 && inRelativeXYZ[injectLine]) injectLine--;
      // Never inject after m109Line
      if (injectLine >= win.m109Line) continue;

      const actualLeadSec = Math.max(0, swapTime - timeAtLine[injectLine]);
      if (actualLeadSec < 1.5) continue;

      addBefore(injectLine, [
        `; [U1-SwapOpt] Lookahead preheat T${t} -> ${win.targetTemp}C (${Math.round(actualLeadSec)}s before layer ${win.layerIndex} swap)`,
        `M104 S${win.targetTemp} T${t}`,
      ]);
      scheduledHeatWindows.push({ tool: t, startSec: timeAtLine[injectLine], endSec: swapTime });
      preheatEvents.push({
        tool: t,
        injectLine,
        m109Line: win.m109Line,
        layerIndex: win.layerIndex,
        targetTemp: win.targetTemp,
        leadSec: Math.round(actualLeadSec * 10) / 10,
      });
    }
  }

  // Reconstruct final lines cleanly
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (insertBefore.has(i)) {
      for (const l of insertBefore.get(i)) out.push(l);
    }
    if (commentOutLine.has(i)) {
      out.push(`; [U1-SwapOpt] Suppressed redundant standby: ${lines[i].trim()}`);
    } else {
      out.push(lines[i]);
    }
    if (insertAfter.has(i)) {
      for (const l of insertAfter.get(i)) out.push(l);
    }
  }

  return {
    lines: out,
    shutdownEvents,
    deepSleepEvents,
    preheatEvents,
  };
}

/**
 * Master 5-Pass Optimizer Entry Point
 */
export function optimizeGcode(gcodeText, filename = 'input.gcode', userOptions = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...userOptions };
  const baselineParsed = parseGcode(gcodeText, filename);
  const baselineSim = simulateU1Execution(baselineParsed.rawLines, baselineParsed.meta, opts);

  // Pass 1: DP Layer-Boundary Tool Order
  const dpResult = runDpToolOrderPass(baselineParsed, opts);
  let workingLines = dpResult.lines;

  // Re-parse after DP before slot assignment
  const postDpParsed = parseGcode(workingLines.join('\n'), filename);

  // Pass 2: Exhaustive Nozzle-Class-Preserving 4! Dock Slot Assignment
  const slotPlan = computeOptimalSlotAssignment(postDpParsed);
  let appliedSlotMapping = [0, 1, 2, 3];
  if (opts.enableSlotRemap && !slotPlan.isIdentity) {
    workingLines = applySlotRemapToLines(workingLines, slotPlan.mapping);
    appliedSlotMapping = slotPlan.mapping.slice();
  }

  // Re-parse after optional slot remap
  const postSlotParsed = parseGcode(workingLines.join('\n'), filename);

  // Pass 3: Unused-Toolhead Startup Calibration Pruning
  const pruneResult = runPruneUnusedStartupPass(workingLines, postSlotParsed, opts);
  workingLines = pruneResult.lines;

  // Re-parse before thermal scheduling
  const postPruneParsed = parseGcode(workingLines.join('\n'), filename);

  // Passes 4 & 5: Last-Use Heater Shutdown + Deep Sleep + Kinematics Lookahead Preheat
  const thermalResult = runThermalOptimizationPass(workingLines, postPruneParsed, opts);
  workingLines = thermalResult.lines;

  // Stamp header summary comment
  const headerBanner = [
    `; ======================================================================`,
    `; Optimized by U1 SwapOpt v1.0.0 (MIT) — Snapmaker U1 G-Code Optimizer`,
    `; Passes: DP-Order(${opts.enableDpToolOrder ? opts.reorderMode : 'off'}) | SlotRemap(${opts.enableSlotRemap ? 'applied' : 'advisory'}) | StartupPrune(${opts.enablePruneUnusedStartup}) | Shutdown(${opts.enableLastUseShutdown}) | Lookahead(${opts.enableLookaheadPreheat})`,
    `; ======================================================================`,
  ];
  const finalLines = [...headerBanner, ...workingLines];
  const optimizedText = finalLines.join('\n');

  const optimizedParsed = parseGcode(optimizedText, filename);
  const optimizedSim = simulateU1Execution(optimizedParsed.rawLines, optimizedParsed.meta, opts);

  const timeSavedSec = Math.max(0, baselineSim.totalTimeSec - optimizedSim.totalTimeSec);
  const timeSavedPct =
    baselineSim.totalTimeSec > 0 ? (timeSavedSec / baselineSim.totalTimeSec) * 100 : 0;
  const m109SavedSec = Math.max(0, baselineSim.m109WaitSec - optimizedSim.m109WaitSec);
  const deadIdleSavedSec = Math.max(0, baselineSim.totalDeadIdleHotSec - optimizedSim.totalDeadIdleHotSec);
  const totalIdleSavedSec = Math.max(0, baselineSim.totalIdleHotSec - optimizedSim.totalIdleHotSec);
  const energySavedWh = Math.max(0, baselineSim.idleEnergyWh - optimizedSim.idleEnergyWh);
  const dockSavedMm = Math.max(0, baselineSim.dockTravelMm - optimizedSim.dockTravelMm);

  return {
    filename,
    options: opts,
    baseline: {
      parsed: baselineParsed,
      sim: baselineSim,
    },
    optimized: {
      gcode: optimizedText,
      parsed: optimizedParsed,
      sim: optimizedSim,
    },
    passes: {
      dpOrder: dpResult.stats,
      layerDecisions: dpResult.layerDecisions,
      slotPlan,
      appliedSlotMapping,
      startupPrune: {
        prunedCount: pruneResult.prunedCount,
        prunedTools: pruneResult.prunedTools,
        estimatedStartupSavedSec: pruneResult.estimatedStartupSavedSec,
      },
      thermal: {
        shutdownEvents: thermalResult.shutdownEvents,
        deepSleepEvents: thermalResult.deepSleepEvents,
        preheatEvents: thermalResult.preheatEvents,
      },
    },
    savings: {
      totalTimeSavedSec: Math.round(timeSavedSec * 10) / 10,
      totalTimeSavedPct: Math.round(timeSavedPct * 10) / 10,
      m109WaitSavedSec: Math.round(m109SavedSec * 10) / 10,
      toolchangesSaved: Math.max(0, baselineSim.toolchangeCount - optimizedSim.toolchangeCount),
      startupSavedSec: Math.round(Math.max(0, baselineSim.startupCalibSec - optimizedSim.startupCalibSec) * 10) / 10,
      deadIdleSavedMin: Math.round((deadIdleSavedSec / 60) * 10) / 10,
      totalIdleHotSavedMin: Math.round((totalIdleSavedSec / 60) * 10) / 10,
      idleEnergySavedWh: Math.round(energySavedWh * 100) / 100,
      dockTravelSavedMm: Math.round(dockSavedMm * 10) / 10,
    },
  };
}
