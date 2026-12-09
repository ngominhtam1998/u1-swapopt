/**
 * Spec-Accurate Snapmaker U1 G-Code & .3MF Parser
 * Zero external dependencies — runs identically in browser ES modules & Node 20+.
 */

import { U1_SPECS, normalizeMaterial } from './constants.mjs';

const RE_NUM = /[+-]?(?:\d+\.?\d*|\.\d+)/;

/**
 * Parse G-code command words from a single line (stripping comments).
 */
export function parseGcodeLine(rawLine) {
  const semiIdx = rawLine.indexOf(';');
  const codePart = (semiIdx >= 0 ? rawLine.slice(0, semiIdx) : rawLine).trim();
  const comment = semiIdx >= 0 ? rawLine.slice(semiIdx + 1).trim() : '';

  if (!codePart) {
    return { cmd: null, params: {}, raw: rawLine, code: '', comment };
  }

  const tokens = codePart.split(/\s+/);
  const head = tokens[0].toUpperCase();

  // Klipper extended commands (PRINT_START, SM_PRINT_AUTO_FEED, SET_PURIFIER_MODE, etc.)
  if (head.includes('_') || (!/^[GMTN]\d/.test(head) && /^[A-Z]/.test(head))) {
    const params = {};
    for (let i = 1; i < tokens.length; i++) {
      const eq = tokens[i].indexOf('=');
      if (eq > 0) {
        const k = tokens[i].slice(0, eq).toUpperCase();
        const v = tokens[i].slice(eq + 1);
        const num = Number(v);
        params[k] = Number.isFinite(num) && v !== '' ? num : v;
      } else {
        params[tokens[i].toUpperCase()] = true;
      }
    }
    return { cmd: head, params, raw: rawLine, code: codePart, comment, isKlipperMacro: true };
  }

  // Standard G/M/T command
  const params = {};
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.length >= 2) {
      const letter = tok[0].toUpperCase();
      const valStr = tok.slice(1);
      if (RE_NUM.test(valStr)) {
        const num = Number(valStr);
        if (Number.isFinite(num)) params[letter] = num;
      }
    }
  }
  return { cmd: head, params, raw: rawLine, code: codePart, comment, isKlipperMacro: false };
}

/**
 * Parse semicolon-delimited or comma-delimited OrcaSlicer config values.
 */
function splitConfigArray(val) {
  if (!val) return [];
  const sep = val.includes(';') ? ';' : ',';
  return val
    .split(sep)
    .map((s) => s.trim().replace(/^"|"$/g, ''))
    .filter((s) => s.length > 0);
}

/**
 * Parse a full Snapmaker U1 G-code file into a structured AST with:
 *   - metadata (filaments, nozzle diameters, flow types, print/standby temps, bed temp)
 *   - preambleLines, layers[], postambleLines
 *   - per-layer tool blocks (cleanly segmented for DP reordering & thermal scheduling)
 *   - full move stream with coordinates, extrusions, feature types, and prime-tower flags
 */
export function parseGcode(text, filename = 'input.gcode') {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawLines = normalized.split('\n');

  const meta = {
    filename,
    lineCount: rawLines.length,
    printerModel: 'Snapmaker U1',
    slicer: 'Snapmaker Orca',
    printSequence: 'by layer',
    bedType: 'Textured PEI Plate',
    bedTemp: 60,
    purifierMode: null,
    purifierDesireTemp: null,
    purifierAlarmTemp: null,
    nozzleDiameters: [0.4, 0.4, 0.4, 0.4],
    nozzleVolumeTypes: ['standard', 'standard', 'standard', 'standard'],
    filamentTypes: ['PLA', 'PLA', 'PLA', 'PLA'],
    filamentColors: [...U1_SPECS.defaultColors],
    printTemps: [220, 220, 220, 220],
    firstLayerTemps: [220, 220, 220, 220],
    idleTemps: [150, 150, 150, 150],
    hasPrimeTower: false,
    hasEmptyGrid: false,
    hasAdaptiveBedMesh: false,
    adaptiveMeshAdaptiveParam: null,
    hasPrintStart: false,
    hasPrintEnd: false,
    startupCalibExtruders: new Set(),
    startupAutoFeedLines: [],
    startupFlowCalibLines: [],
    startupPreheatLines: [],
    initialTool: 0,
  };

  // First pass: extract OrcaSlicer config header/footer metadata & Klipper startup markers
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith(';')) {
      const c = trimmed.slice(1).trim();
      const eq = c.indexOf('=');
      if (eq > 0) {
        const key = c.slice(0, eq).trim().toLowerCase();
        const val = c.slice(eq + 1).trim();
        if (key === 'printer_model') meta.printerModel = val.replace(/^"|"$/g, '');
        else if (key === 'print_sequence') meta.printSequence = val.replace(/^"|"$/g, '');
        else if (key === 'curr_bed_type') meta.bedType = val.replace(/^"|"$/g, '');
        else if (key === 'filament_type') {
          const arr = splitConfigArray(val);
          for (let t = 0; t < Math.min(4, arr.length); t++) meta.filamentTypes[t] = arr[t];
        } else if (key === 'filament_colour' || key === 'extruder_colour') {
          const arr = splitConfigArray(val);
          for (let t = 0; t < Math.min(4, arr.length); t++) {
            if (/^#[0-9a-fA-F]{6}$/.test(arr[t])) meta.filamentColors[t] = arr[t];
          }
        } else if (key === 'nozzle_diameter') {
          const arr = splitConfigArray(val).map(Number);
          for (let t = 0; t < Math.min(4, arr.length); t++) {
            if (Number.isFinite(arr[t]) && arr[t] > 0) meta.nozzleDiameters[t] = arr[t];
          }
        } else if (key === 'filament_volume_type') {
          const arr = splitConfigArray(val);
          for (let t = 0; t < Math.min(4, arr.length); t++) meta.nozzleVolumeTypes[t] = arr[t];
        } else if (key === 'nozzle_temperature') {
          const arr = splitConfigArray(val).map(Number);
          for (let t = 0; t < Math.min(4, arr.length); t++) {
            if (Number.isFinite(arr[t]) && arr[t] > 0) meta.printTemps[t] = arr[t];
          }
        } else if (key === 'nozzle_temperature_initial_layer') {
          const arr = splitConfigArray(val).map(Number);
          for (let t = 0; t < Math.min(4, arr.length); t++) {
            if (Number.isFinite(arr[t]) && arr[t] > 0) meta.firstLayerTemps[t] = arr[t];
          }
        } else if (key === 'idle_temperature') {
          const arr = splitConfigArray(val).map(Number);
          for (let t = 0; t < Math.min(4, arr.length); t++) {
            if (Number.isFinite(arr[t]) && arr[t] > 0) meta.idleTemps[t] = arr[t];
          }
        } else if (
          key === 'bed_temperature' ||
          key === 'textured_plate_temp' ||
          key === 'hot_plate_temp' ||
          key === 'bed_temperature_initial_layer_single'
        ) {
          const arr = splitConfigArray(val).map(Number).filter((n) => Number.isFinite(n) && n > 0);
          if (arr.length > 0) meta.bedTemp = Math.max(meta.bedTemp, ...arr);
        }
      } else if (c.startsWith('generated by')) {
        meta.slicer = c.replace(/^generated by\s+/i, '').trim();
      } else if (c === 'WIPE_TOWER_START') {
        meta.hasPrimeTower = true;
      } else if (c === 'CP EMPTY GRID START') {
        meta.hasEmptyGrid = true;
      }
      continue;
    }

    const parsed = parseGcodeLine(line);
    if (!parsed.cmd) continue;
    if (parsed.cmd === 'PRINT_START') meta.hasPrintStart = true;
    else if (parsed.cmd === 'PRINT_END') meta.hasPrintEnd = true;
    else if (parsed.cmd === 'SET_PURIFIER_MODE') {
      meta.purifierMode = parsed.params.MODE ?? null;
      meta.purifierDesireTemp = parsed.params.DESIRE_TEMP ?? null;
      meta.purifierAlarmTemp = parsed.params.ALARM_TEMP ?? null;
    } else if (parsed.cmd === 'BED_MESH_CALIBRATE') {
      meta.hasAdaptiveBedMesh = true;
      meta.adaptiveMeshAdaptiveParam = parsed.params.ADAPTIVE ?? null;
    } else if (parsed.cmd === 'SM_PRINT_AUTO_FEED' && Number.isInteger(parsed.params.EXTRUDER)) {
      meta.startupCalibExtruders.add(parsed.params.EXTRUDER);
      meta.startupAutoFeedLines.push({ lineIndex: i, tool: parsed.params.EXTRUDER });
    } else if (parsed.cmd === 'SM_PRINT_FLOW_CALIBRATE' && Number.isInteger(parsed.params.EXTRUDER)) {
      meta.startupCalibExtruders.add(parsed.params.EXTRUDER);
      meta.startupFlowCalibLines.push({ lineIndex: i, tool: parsed.params.EXTRUDER });
    } else if (parsed.cmd === 'SM_PRINT_EXTRUDER_PREHEAT' && Number.isInteger(parsed.params.EXTRUDER)) {
      meta.startupPreheatLines.push({ lineIndex: i, tool: parsed.params.EXTRUDER, temp: parsed.params.TEMP });
    } else if ((parsed.cmd === 'M140' || parsed.cmd === 'M190') && parsed.params.S > 0) {
      meta.bedTemp = Math.max(meta.bedTemp, parsed.params.S);
    }
  }

  // Second pass: walk G-code statefully to segment preamble, layers, tool blocks, and postamble
  let absXYZ = true;
  let relE = true; // Snapmaker U1 uses M83 relative extrusion by default
  let curX = 0, curY = 0, curZ = 0, curE = 0, curF = 18000;
  let activeTool = 0;
  let initialToolSeen = false;
  let curFeature = 'Unknown';
  let inWipeTower = false;
  let inEmptyGrid = false;
  let inCpToolchange = false;
  let inExecutableBody = false;
  let endedBody = false;

  const toolUsed = [false, false, false, false];
  const toolExtrusionMm = [0, 0, 0, 0];
  const toolExtrudingMoves = [0, 0, 0, 0];
  const toolObservedPrintTemp = [null, null, null, null];
  const toolObservedStandbyTemp = [null, null, null, null];
  const toolFirstExtrudeLine = [-1, -1, -1, -1];
  const toolLastExtrudeLine = [-1, -1, -1, -1];
  const toolFirstLayer = [-1, -1, -1, -1];
  const toolLastLayer = [-1, -1, -1, -1];
  const bounds = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity, minZ: Infinity, maxZ: -Infinity };
  const oobEvents = [];
  const toolchanges = [];
  const tempEvents = [];
  const layers = [];
  let currentLayer = null;
  let currentBlock = null;
  let preambleEndLine = -1;
  let postambleStartLine = rawLines.length;

  function startNewLayer(zHeight, startLine) {
    if (currentLayer) {
      if (currentBlock) {
        currentBlock.endLine = startLine - 1;
        currentLayer.blocks.push(currentBlock);
        currentBlock = null;
      }
      currentLayer.endLine = startLine - 1;
      layers.push(currentLayer);
    }
    if (preambleEndLine < 0) preambleEndLine = startLine - 1;
    currentLayer = {
      index: layers.length,
      z: zHeight,
      startLine,
      endLine: startLine,
      preambleEndLine: startLine,
      blocks: [],
      hasPrimeTower: false,
      hasInterlockedTower: false,
      hasEmptyGrid: false,
      hasSkirtOrBrim: false,
      features: new Set(),
      toolsOrder: [],
    };
  }

  function ensureBlock(tool, lineIndex) {
    if (!currentLayer) return;
    if (!currentBlock) {
      currentLayer.preambleEndLine = lineIndex - 1;
      currentBlock = createBlock(tool, lineIndex, curX, curY, curZ, curF, absXYZ, relE);
    } else if (currentBlock.tool !== tool) {
      currentBlock.endLine = lineIndex - 1;
      currentBlock.endX = curX;
      currentBlock.endY = curY;
      currentBlock.endZ = curZ;
      currentLayer.blocks.push(currentBlock);
      currentBlock = createBlock(tool, lineIndex, curX, curY, curZ, curF, absXYZ, relE);
    }
  }

  function createBlock(tool, startLine, x, y, z, f, isAbsXYZ, isRelE) {
    return {
      tool,
      startLine,
      endLine: startLine,
      startX: x,
      startY: y,
      startZ: z,
      endX: x,
      endY: y,
      endZ: z,
      entryF: f,
      entryAbsXYZ: isAbsXYZ,
      entryRelE: isRelE,
      extrusionMm: 0,
      extrudingMoves: 0,
      primeExtrusionMm: 0,
      features: new Set(),
      hasSupport: false,
      hasSupportInterface: false,
      hasModelGeometry: false,
      hasPrimeTower: false,
      bbox: { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity },
      segments: [], // Sampled 2D segments for visual canvas rendering
    };
  }

  // Track pending toolchange comment block start so block boundaries include `; Change Tool...` + `G91/G1 Z` + `M109`
  let pendingToolchangeHeaderLine = -1;

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const trimmed = raw.trim();

    // Detect end of printable body
    if (!endedBody && (trimmed === 'PRINT_END' || trimmed === '; EXECUTABLE_BLOCK_END')) {
      endedBody = true;
      postambleStartLine = i;
      if (currentLayer) {
        if (currentBlock) {
          currentBlock.endLine = i - 1;
          currentBlock.endX = curX;
          currentBlock.endY = curY;
          currentBlock.endZ = curZ;
          currentLayer.blocks.push(currentBlock);
          currentBlock = null;
        }
        currentLayer.endLine = i - 1;
        layers.push(currentLayer);
        currentLayer = null;
      }
      continue;
    }
    if (endedBody) continue;

    // Layer markers
    if (trimmed === '; CHANGE_LAYER' || trimmed === ';BEFORE_LAYER_CHANGE') {
      // Avoid double-triggering if Orca emits both ; CHANGE_LAYER and ;BEFORE_LAYER_CHANGE adjacently
      if (!currentLayer || i - currentLayer.startLine > 4) {
        inExecutableBody = true;
        startNewLayer(curZ, i);
        pendingToolchangeHeaderLine = -1;
      }
      continue;
    }

    if (trimmed.startsWith('; Z_HEIGHT:')) {
      const zVal = Number(trimmed.slice('; Z_HEIGHT:'.length).trim());
      if (Number.isFinite(zVal) && currentLayer) currentLayer.z = zVal;
      continue;
    }

    if (trimmed.startsWith('; TYPE:')) {
      curFeature = trimmed.slice('; TYPE:'.length).trim();
      if (currentLayer) {
        currentLayer.features.add(curFeature);
        if (/skirt|brim/i.test(curFeature)) currentLayer.hasSkirtOrBrim = true;
        if (/prime tower|wipe tower/i.test(curFeature)) currentLayer.hasPrimeTower = true;
      }
      if (currentBlock) {
        currentBlock.features.add(curFeature);
        if (/support interface/i.test(curFeature)) currentBlock.hasSupportInterface = true;
        else if (/support/i.test(curFeature)) currentBlock.hasSupport = true;
        else if (/prime tower|wipe tower/i.test(curFeature)) currentBlock.hasPrimeTower = true;
        else currentBlock.hasModelGeometry = true;
      }
      continue;
    }

    if (trimmed === '; WIPE_TOWER_START') {
      inWipeTower = true;
      if (currentLayer) currentLayer.hasPrimeTower = true;
      if (currentBlock) currentBlock.hasPrimeTower = true;
      continue;
    }
    if (trimmed === '; WIPE_TOWER_END') {
      inWipeTower = false;
      continue;
    }
    if (trimmed === '; CP EMPTY GRID START') {
      inEmptyGrid = true;
      if (currentLayer) {
        currentLayer.hasEmptyGrid = true;
        currentLayer.hasInterlockedTower = true;
      }
      continue;
    }
    if (trimmed === '; CP EMPTY GRID END') {
      inEmptyGrid = false;
      continue;
    }
    if (trimmed === '; CP TOOLCHANGE START') {
      inCpToolchange = true;
      if (pendingToolchangeHeaderLine < 0) pendingToolchangeHeaderLine = i;
      continue;
    }
    if (trimmed === '; CP TOOLCHANGE END') {
      inCpToolchange = false;
      continue;
    }
    if (trimmed.startsWith('; Change Tool') || trimmed.startsWith(';===== date:')) {
      if (currentLayer && pendingToolchangeHeaderLine < 0) {
        // Look ahead within 25 lines for a T0..T3 command
        for (let k = i + 1; k < Math.min(rawLines.length, i + 28); k++) {
          if (/^T[0-3]\b/i.test(rawLines[k].trim())) {
            pendingToolchangeHeaderLine = i;
            break;
          }
          if (/^; CHANGE_LAYER|^;BEFORE_LAYER_CHANGE/.test(rawLines[k].trim())) break;
        }
      }
      continue;
    }

    const parsed = parseGcodeLine(raw);
    if (!parsed.cmd) continue;

    // Modal state
    if (parsed.cmd === 'G90') absXYZ = true;
    else if (parsed.cmd === 'G91') absXYZ = false;
    else if (parsed.cmd === 'M82') relE = false;
    else if (parsed.cmd === 'M83') relE = true;
    else if (parsed.cmd === 'G92' && parsed.params.E !== undefined) {
      curE = parsed.params.E;
    }

    // Toolchange T0..T3
    if (/^T([0-3])$/.test(parsed.cmd)) {
      const nextTool = Number(parsed.cmd.slice(1));
      if (!initialToolSeen) {
        meta.initialTool = nextTool;
        initialToolSeen = true;
      }
      const prevTool = activeTool;
      if (currentLayer) {
        const blockStart = pendingToolchangeHeaderLine >= 0 && pendingToolchangeHeaderLine >= currentLayer.startLine
          ? pendingToolchangeHeaderLine
          : i;
        if (currentBlock && currentBlock.tool !== nextTool) {
          currentBlock.endLine = blockStart - 1;
          currentBlock.endX = curX;
          currentBlock.endY = curY;
          currentBlock.endZ = curZ;
          currentLayer.blocks.push(currentBlock);
          currentBlock = createBlock(nextTool, blockStart, curX, curY, curZ, curF, absXYZ, relE);
        } else if (!currentBlock) {
          currentLayer.preambleEndLine = blockStart - 1;
          currentBlock = createBlock(nextTool, blockStart, curX, curY, curZ, curF, absXYZ, relE);
        }
        if (prevTool !== nextTool) {
          toolchanges.push({
            lineIndex: i,
            headerLineIndex: blockStart,
            layerIndex: currentLayer.index,
            fromTool: prevTool,
            toTool: nextTool,
            x: curX,
            y: curY,
            z: curZ,
          });
        }
      }
      activeTool = nextTool;
      pendingToolchangeHeaderLine = -1;
      continue;
    }

    // Temperature commands
    if (parsed.cmd === 'M104' || parsed.cmd === 'M109') {
      const targetTemp = parsed.params.S ?? parsed.params.R;
      const targetTool = parsed.params.T !== undefined ? Math.round(parsed.params.T) : activeTool;
      if (Number.isFinite(targetTemp) && targetTool >= 0 && targetTool < 4) {
        tempEvents.push({
          lineIndex: i,
          layerIndex: currentLayer ? currentLayer.index : -1,
          cmd: parsed.cmd,
          tool: targetTool,
          temp: targetTemp,
          hasA0: parsed.params.A === 0,
        });
        if (currentLayer && parsed.cmd === 'M109' && targetTemp >= 180) {
          toolObservedPrintTemp[targetTool] = targetTemp;
        } else if (
          currentLayer &&
          parsed.cmd === 'M104' &&
          targetTemp > 0 &&
          targetTemp <= Math.min(185, meta.printTemps[targetTool] - 15)
        ) {
          toolObservedStandbyTemp[targetTool] = targetTemp;
        }
      }
      continue;
    }

    // Motion commands G0 / G1
    if (parsed.cmd === 'G0' || parsed.cmd === 'G1') {
      if (parsed.params.F !== undefined && parsed.params.F > 0) curF = parsed.params.F;
      const prevX = curX, prevY = curY, prevZ = curZ;
      if (parsed.params.X !== undefined) curX = absXYZ ? parsed.params.X : curX + parsed.params.X;
      if (parsed.params.Y !== undefined) curY = absXYZ ? parsed.params.Y : curY + parsed.params.Y;
      if (parsed.params.Z !== undefined) curZ = absXYZ ? parsed.params.Z : curZ + parsed.params.Z;

      let dE = 0;
      if (parsed.params.E !== undefined) {
        dE = relE ? parsed.params.E : parsed.params.E - curE;
        curE = relE ? curE + parsed.params.E : parsed.params.E;
      }

      if (currentLayer && dE > 0) {
        ensureBlock(activeTool, i);
        toolUsed[activeTool] = true;
        toolExtrusionMm[activeTool] += dE;
        toolExtrudingMoves[activeTool] += 1;
        if (toolFirstExtrudeLine[activeTool] < 0) {
          toolFirstExtrudeLine[activeTool] = i;
          toolFirstLayer[activeTool] = currentLayer.index;
        }
        toolLastExtrudeLine[activeTool] = i;
        toolLastLayer[activeTool] = currentLayer.index;

        currentBlock.extrusionMm += dE;
        currentBlock.extrudingMoves += 1;
        if (inWipeTower || inEmptyGrid || /prime tower|wipe tower/i.test(curFeature)) {
          currentBlock.primeExtrusionMm += dE;
          currentBlock.hasPrimeTower = true;
          currentLayer.hasPrimeTower = true;
        } else if (/support interface/i.test(curFeature)) {
          currentBlock.hasSupportInterface = true;
        } else if (/support/i.test(curFeature)) {
          currentBlock.hasSupport = true;
        } else {
          currentBlock.hasModelGeometry = true;
        }
        currentBlock.features.add(curFeature);

        // Update block XY bounding box & overall bounds
        const minSegX = Math.min(prevX, curX), maxSegX = Math.max(prevX, curX);
        const minSegY = Math.min(prevY, curY), maxSegY = Math.max(prevY, curY);
        if (minSegX < currentBlock.bbox.minX) currentBlock.bbox.minX = minSegX;
        if (maxSegX > currentBlock.bbox.maxX) currentBlock.bbox.maxX = maxSegX;
        if (minSegY < currentBlock.bbox.minY) currentBlock.bbox.minY = minSegY;
        if (maxSegY > currentBlock.bbox.maxY) currentBlock.bbox.maxY = maxSegY;

        if (minSegX < bounds.minX) bounds.minX = minSegX;
        if (maxSegX > bounds.maxX) bounds.maxX = maxSegX;
        if (minSegY < bounds.minY) bounds.minY = minSegY;
        if (maxSegY > bounds.maxY) bounds.maxY = maxSegY;
        if (curZ < bounds.minZ) bounds.minZ = curZ;
        if (curZ > bounds.maxZ) bounds.maxZ = curZ;

        // Check official U1 printable area
        if (
          curX < U1_SPECS.bed.minX - 0.05 ||
          curX > U1_SPECS.bed.maxX + 0.05 ||
          curY < U1_SPECS.bed.minY - 0.05 ||
          curY > U1_SPECS.bed.maxY + 0.05 ||
          curZ < -0.05 ||
          curZ > U1_SPECS.bed.maxZ + 0.05
        ) {
          if (oobEvents.length < 25) {
            oobEvents.push({
              lineIndex: i,
              layerIndex: currentLayer.index,
              tool: activeTool,
              x: curX,
              y: curY,
              z: curZ,
            });
          }
        }

        // Store visual segment (capped per block to stay lightweight on huge 20MB files)
        if (currentBlock.segments.length < 600) {
          currentBlock.segments.push([
            Math.round(prevX * 10) / 10,
            Math.round(prevY * 10) / 10,
            Math.round(curX * 10) / 10,
            Math.round(curY * 10) / 10,
            inWipeTower || /prime tower|wipe tower/i.test(curFeature) ? 1 : 0,
          ]);
        }
      }
      if (currentBlock) {
        currentBlock.endX = curX;
        currentBlock.endY = curY;
        currentBlock.endZ = curZ;
        currentBlock.endLine = i;
      }
    }
  }

  // Finalize last layer if file lacked PRINT_END
  if (currentLayer) {
    if (currentBlock) {
      currentBlock.endLine = postambleStartLine - 1;
      currentLayer.blocks.push(currentBlock);
    }
    currentLayer.endLine = postambleStartLine - 1;
    layers.push(currentLayer);
  }

  // Refine observed print/standby temperatures
  for (let t = 0; t < 4; t++) {
    if (toolObservedPrintTemp[t] !== null) meta.printTemps[t] = toolObservedPrintTemp[t];
    if (toolObservedStandbyTemp[t] !== null) meta.idleTemps[t] = toolObservedStandbyTemp[t];
  }

  // Populate per-layer tool order & clean empty blocks
  for (const layer of layers) {
    layer.toolsOrder = layer.blocks.filter((b) => b.extrudingMoves > 0).map((b) => b.tool);
    layer.uniqueTools = [...new Set(layer.toolsOrder)];
  }

  const usedTools = [];
  const unusedTools = [];
  for (let t = 0; t < 4; t++) {
    if (toolUsed[t]) usedTools.push(t);
    else unusedTools.push(t);
  }

  return {
    filename,
    rawLines,
    meta,
    preambleEndLine: preambleEndLine >= 0 ? preambleEndLine : rawLines.length - 1,
    postambleStartLine,
    layers,
    toolchanges,
    tempEvents,
    bounds,
    oobEvents,
    usedTools,
    unusedTools,
    tools: [0, 1, 2, 3].map((t) => ({
      id: t,
      used: toolUsed[t],
      material: meta.filamentTypes[t],
      materialClass: normalizeMaterial(meta.filamentTypes[t]),
      color: meta.filamentColors[t],
      nozzleDiameter: meta.nozzleDiameters[t],
      nozzleVolumeType: meta.nozzleVolumeTypes[t],
      printTemp: meta.printTemps[t],
      firstLayerTemp: meta.firstLayerTemps[t],
      idleTemp: meta.idleTemps[t],
      extrusionMm: toolExtrusionMm[t],
      extrudingMoves: toolExtrudingMoves[t],
      firstExtrudeLine: toolFirstExtrudeLine[t],
      lastExtrudeLine: toolLastExtrudeLine[t],
      firstLayer: toolFirstLayer[t],
      lastLayer: toolLastLayer[t],
    })),
  };
}

/**
 * Pure-JS zero-dependency ZIP / .3MF reader using Web/Node native DecompressionStream('deflate-raw').
 * Supports reading OrcaSlicer / Snapmaker Orca `.3mf` archives containing sliced `Metadata/plate_*.gcode`
 * plus `Metadata/project_settings.config` and `Metadata/model_settings.config`.
 */
export async function extract3mfGcode(arrayBuffer, filename = 'project.3mf') {
  const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Locate End of Central Directory (EOCD signature 0x06054b50)
  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid .3mf archive: ZIP End-of-Central-Directory record not found.');
  }

  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder('utf-8');
  const entries = [];

  let pos = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;
    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const uncompSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    entries.push({ name, method, compSize, uncompSize, localHeaderOffset });
    pos += 46 + nameLen + extraLen + commentLen;
  }

  async function readEntryText(entry) {
    const lh = entry.localHeaderOffset;
    if (view.getUint32(lh, true) !== 0x04034b50) {
      throw new Error(`Corrupt local header for ${entry.name}`);
    }
    const nameLen = view.getUint16(lh + 26, true);
    const extraLen = view.getUint16(lh + 28, true);
    const dataStart = lh + 30 + nameLen + extraLen;
    const compressed = bytes.subarray(dataStart, dataStart + entry.compSize);

    if (entry.method === 0) {
      return decoder.decode(compressed);
    }
    if (entry.method === 8) {
      const ds = new DecompressionStream('deflate-raw');
      const writer = ds.writable.getWriter();
      const writePromise = writer.write(compressed).then(() => writer.close());
      const reader = ds.readable.getReader();
      const chunks = [];
      let totalLen = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        totalLen += value.byteLength;
      }
      await writePromise;
      const merged = new Uint8Array(totalLen);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      return decoder.decode(merged);
    }
    throw new Error(`Unsupported ZIP compression method ${entry.method} in ${entry.name}`);
  }

  const gcodeEntries = entries.filter((e) => /\.gcode$/i.test(e.name));
  const projectSettingsEntry = entries.find((e) => /project_settings\.config$/i.test(e.name));
  const modelSettingsEntry = entries.find((e) => /model_settings\.config$/i.test(e.name));

  let projectSettings = null;
  if (projectSettingsEntry) {
    try {
      projectSettings = JSON.parse(await readEntryText(projectSettingsEntry));
    } catch {
      projectSettings = null;
    }
  }

  let modelSettingsXml = null;
  if (modelSettingsEntry) {
    modelSettingsXml = await readEntryText(modelSettingsEntry);
  }

  if (gcodeEntries.length === 0) {
    return {
      hasSlicedGcode: false,
      filename,
      entries: entries.map((e) => e.name),
      projectSettings,
      modelSettingsXml,
      gcodeText: null,
      gcodeEntryName: null,
    };
  }

  // Prefer plate_1.gcode or largest .gcode entry
  gcodeEntries.sort((a, b) => {
    if (/plate_1\.gcode$/i.test(a.name)) return -1;
    if (/plate_1\.gcode$/i.test(b.name)) return 1;
    return b.uncompSize - a.uncompSize;
  });

  const chosen = gcodeEntries[0];
  const gcodeText = await readEntryText(chosen);

  return {
    hasSlicedGcode: true,
    filename,
    entries: entries.map((e) => e.name),
    projectSettings,
    modelSettingsXml,
    gcodeText,
    gcodeEntryName: chosen.name,
  };
}
