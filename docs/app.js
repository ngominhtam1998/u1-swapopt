import {
  U1_SPECS,
  DEFAULT_OPTIONS,
  runSwapOpt,
  runSwapOpt3mf,
  formatDuration,
} from './core/index.mjs';

const state = {
  rawGcode: '',
  filename: 'bench_4color_figurine.gcode',
  result: null,
  selectedLayer: 0,
  playing: false,
  playTimer: null,
};

const $ = (id) => document.getElementById(id);

function showStatus(msg, isErr = false) {
  const el = $('statusBanner');
  if (!msg) {
    el.className = 'status-banner';
    el.textContent = '';
    return;
  }
  el.textContent = msg;
  el.className = `status-banner show${isErr ? ' err' : ''}`;
}

function readOptionsFromUI() {
  const mode = $('optReorderMode').value;
  return {
    ...DEFAULT_OPTIONS,
    enableDpToolOrder: mode !== 'off',
    reorderMode: mode,
    enableSlotRemap: $('optSlotRemap').checked,
    enablePruneUnusedStartup: $('optPruneStartup').checked,
    enableLastUseShutdown: $('optShutdown').checked,
    enableLookaheadPreheat: $('optPreheat').checked,
    enableDeepSleep: $('optDeepSleep').checked,
    heatRateCPerSec: Number($('optHeatRate').value),
    deepSleepThresholdSec: Number($('optSleepThreshold').value),
    maxConcurrentHeaters: Number($('optMaxHeaters').value),
  };
}

function updateRangeLabels() {
  $('valHeatRate').textContent = `${Number($('optHeatRate').value).toFixed(1)} °C/s`;
  $('valSleepThreshold').textContent = `${$('optSleepThreshold').value} s`;
  $('valMaxHeaters').textContent = `${$('optMaxHeaters').value} heads`;
}

function runAndRender() {
  if (!state.rawGcode) return;
  const opts = readOptionsFromUI();
  const activePasses = [
    opts.enableDpToolOrder,
    opts.enableSlotRemap,
    opts.enablePruneUnusedStartup,
    opts.enableLastUseShutdown,
    opts.enableLookaheadPreheat || opts.enableDeepSleep,
  ].filter(Boolean).length;
  $('passCountBadge').textContent = `${activePasses} Active`;

  const t0 = performance.now();
  const res = runSwapOpt(state.rawGcode, state.filename, opts);
  const ms = Math.round(performance.now() - t0);
  state.result = res;

  const layersCount = res.baseline.parsed.layers.length;
  if (state.selectedLayer >= layersCount) {
    state.selectedLayer = Math.max(0, Math.min(1, layersCount - 1));
  }
  $('layerSlider').max = Math.max(0, layersCount - 1);
  $('layerSlider').value = state.selectedLayer;

  renderKPIs(res, ms);
  renderLayerTab(res);
  renderThermalTab(res);
  renderSlotsTab(res);
  renderVerifyTab(res);
  renderDiffTab(res);

  $('btnDownloadGcode').disabled = !res.verification.allPassed;
  if (!res.verification.allPassed) {
    showStatus('FAIL-CLOSED: One or more verification invariants failed. Export is locked.', true);
  } else {
    showStatus('');
  }
}

function renderKPIs(res, elapsedMs) {
  const b = res.baseline.sim;
  const o = res.optimized.sim;
  const sv = res.savings;

  $('kpiTimeSaved').textContent = sv.totalTimeSavedSec > 0 ? `-${formatDuration(sv.totalTimeSavedSec)}` : '0s';
  $('kpiTimeSub').textContent = `${formatDuration(b.totalTimeSec)} → ${formatDuration(o.totalTimeSec)} (-${sv.totalTimeSavedPct}%) · ${elapsedMs}ms`;

  $('kpiSwaps').textContent = `${b.toolchangeCount} → ${o.toolchangeCount}`;
  $('kpiSwapsSub').textContent = sv.toolchangesSaved > 0 ? `Saved ${sv.toolchangesSaved} toolchanges` : 'No safe boundary swaps';

  $('kpiM109').textContent = `${b.m109WaitSec.toFixed(0)}s → ${o.m109WaitSec.toFixed(0)}s`;
  $('kpiM109Sub').textContent = `-${sv.m109WaitSavedSec.toFixed(0)}s stall · ${res.passes.thermal.preheatEvents.length} lookaheads`;

  const bDead = (b.totalDeadIdleHotSec / 60).toFixed(1);
  const oDead = (o.totalDeadIdleHotSec / 60).toFixed(1);
  $('kpiDeadIdle').textContent = `${bDead}m → ${oDead}m`;
  $('kpiDeadIdleSub').textContent = `${res.passes.thermal.shutdownEvents.length} shutdowns · -${sv.idleEnergySavedWh} Wh`;

  const sp = res.passes.slotPlan;
  $('kpiDock').textContent = `${(b.dockTravelMm / 1000).toFixed(1)}m → ${(o.dockTravelMm / 1000).toFixed(1)}m`;
  $('kpiDockSub').textContent = res.options.enableSlotRemap
    ? `4! applied (${sp.evaluatedPermutations} valid perms)`
    : `4! advisory: -${(sp.savedDockTravelMm / 1000).toFixed(2)}m (${sp.evaluatedPermutations} perms)`;

  const v = res.verification;
  const passedCount = v.checks.filter((c) => c.pass).length;
  const eCheck = v.checks.find((c) => c.id === 'EXTRUSION_CONSERVATION');
  $('kpiVerify').textContent = v.allPassed ? `${passedCount}/${v.checks.length} PASS` : 'FAIL';
  $('kpiVerify').className = `kpi-val ${v.allPassed ? 'emerald' : 'crimson'}`;
  $('kpiVerifySub').textContent = eCheck ? eCheck.detail.replace(' across T0–T3 (tolerance <= 0.001 mm).', '') : '';
}

function toolChipHtml(t, meta) {
  const color = meta.filamentColors[t] || U1_SPECS.defaultColors[t];
  return `<span class="tool-chip"><span class="swatch" style="background:${color}"></span>T${t}</span>`;
}

function renderLayerTab(res) {
  const showOpt = $('chkShowOptimizedOrder').checked;
  const activeParsed = showOpt ? res.optimized.parsed : res.baseline.parsed;
  const layers = activeParsed.layers;
  const L = Math.max(0, Math.min(state.selectedLayer, Math.max(0, layers.length - 1)));
  $('layerReadout').textContent = `Layer ${L} / ${Math.max(0, layers.length - 1)} (Z=${layers[L]?.z?.toFixed(2) ?? '0.00'}mm)`;

  const dec = res.passes.layerDecisions[L];
  if (dec) {
    const badge = $('layerSafetyBadge');
    badge.textContent = dec.safe ? 'DP Optimized' : `Locked: ${dec.reason}`;
    badge.className = `badge ${dec.safe ? 'badge-pass' : 'badge-amber'}`;

    const baseMeta = res.baseline.parsed.meta;
    $('layerOrderBefore').innerHTML =
      dec.beforeOrder.length > 0 ? dec.beforeOrder.map((t) => toolChipHtml(t, baseMeta)).join(' → ') : '<em>None</em>';
    $('layerOrderAfter').innerHTML =
      dec.afterOrder.length > 0 ? dec.afterOrder.map((t) => toolChipHtml(t, baseMeta)).join(' → ') : '<em>None</em>';

    const curL = layers[L];
    $('layerMetaSummary').textContent = curL
      ? `Blocks: ${curL.blocks.length} · Extruding tools: ${curL.uniqueTools.map((t) => 'T' + t).join(', ') || 'none'} · Prime tower on layer: ${curL.hasPrimeTower ? 'Yes' : 'No'}`
      : '';
  }

  // Toolhead summary table
  const tools = activeParsed.tools;
  $('toolSummaryBody').innerHTML = tools
    .map(
      (t) => `
      <tr>
        <td class="mono">${toolChipHtml(t.id, activeParsed.meta)}</td>
        <td>${t.material} · <span class="mono">${t.nozzleDiameter}mm</span></td>
        <td class="mono">${t.printTemp}°C / ${t.idleTemp}°C</td>
        <td class="mono">${t.used ? `L${t.firstLayer}–L${t.lastLayer}` : 'Unused'}</td>
        <td class="mono">${t.used ? `${t.extrusionMm.toFixed(1)} mm` : '0.0 mm'}</td>
      </tr>`
    )
    .join('');

  drawBedCanvas(activeParsed, L);
}

function drawBedCanvas(parsed, layerIdx) {
  const canvas = $('bedCanvas');
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#070b12';
  ctx.fillRect(0, 0, W, H);

  const padX = 36;
  const topDockArea = 48;
  const bedSize = Math.min(W - padX * 2, H - topDockArea - 32);
  const bx = (W - bedSize) / 2;
  const by = topDockArea + 8;

  const toCanvasX = (x) => bx + ((x - U1_SPECS.bed.minX) / U1_SPECS.bed.width) * bedSize;
  const toCanvasY = (y) => by + bedSize - ((y - U1_SPECS.bed.minY) / U1_SPECS.bed.depth) * bedSize;

  // Bed surface & 30mm grid
  ctx.fillStyle = '#0d1522';
  ctx.fillRect(bx, by, bedSize, bedSize);
  ctx.strokeStyle = '#1a273d';
  ctx.lineWidth = 1;
  for (let mm = 0; mm <= 270; mm += 30) {
    const gx = bx + (mm / 270) * bedSize;
    const gy = by + bedSize - (mm / 270) * bedSize;
    ctx.beginPath();
    ctx.moveTo(gx, by);
    ctx.lineTo(gx, by + bedSize);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(bx, gy);
    ctx.lineTo(bx + bedSize, gy);
    ctx.stroke();
  }
  ctx.strokeStyle = '#334866';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(bx, by, bedSize, bedSize);

  // Axis labels
  ctx.fillStyle = '#64748b';
  ctx.font = '11px monospace';
  ctx.fillText('0.5, 1.0', bx, by + bedSize + 15);
  ctx.fillText('270.5 mm (X)', bx + bedSize - 76, by + bedSize + 15);
  ctx.fillText('Rear 4-Toolhead Parking Dock Rail (Y = 271 mm)', bx + 6, 16);

  // Draw 4 Rear U1 Docks
  for (const d of U1_SPECS.docks) {
    const dx = toCanvasX(d.x);
    const dy = by - 16;
    const color = parsed.meta.filamentColors[d.tool] || U1_SPECS.defaultColors[d.tool];
    const used = parsed.tools[d.tool]?.used;
    ctx.fillStyle = used ? '#152236' : '#0d121c';
    ctx.strokeStyle = used ? color : '#2b3950';
    ctx.lineWidth = used ? 2 : 1;
    ctx.beginPath();
    ctx.roundRect(dx - 24, dy - 12, 48, 22, 5);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = used ? '#ffffff' : '#64748b';
    ctx.font = 'bold 11px monospace';
    ctx.textAlign = 'center';
    ctx.fillText(`T${d.tool}`, dx, dy + 3);
  }
  ctx.textAlign = 'left';

  const layer = parsed.layers[layerIdx];
  if (!layer) return;

  // Draw toolchange dock travel arcs (dashed) between consecutive blocks
  const activeBlocks = layer.blocks.filter((b) => b.extrudingMoves > 0);
  for (let i = 0; i < activeBlocks.length; i++) {
    const blk = activeBlocks[i];
    const color = parsed.meta.filamentColors[blk.tool] || U1_SPECS.defaultColors[blk.tool];

    if (i > 0) {
      const prev = activeBlocks[i - 1];
      const dockPrev = U1_SPECS.docks[prev.tool];
      const dockNext = U1_SPECS.docks[blk.tool];
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.55)';
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(toCanvasX(prev.endX), toCanvasY(prev.endY));
      ctx.lineTo(toCanvasX(dockPrev.x), by - 4);
      ctx.lineTo(toCanvasX(dockNext.x), by - 4);
      ctx.lineTo(toCanvasX(blk.startX), toCanvasY(blk.startY));
      ctx.stroke();
      ctx.restore();
    }

    // Draw extrusion segments for this block
    ctx.lineWidth = 2.0;
    for (const seg of blk.segments) {
      ctx.strokeStyle = seg[4] === 1 ? 'rgba(148, 163, 184, 0.7)' : color;
      ctx.beginPath();
      ctx.moveTo(toCanvasX(seg[0]), toCanvasY(seg[1]));
      ctx.lineTo(toCanvasX(seg[2]), toCanvasY(seg[3]));
      ctx.stroke();
    }

    // Sequence order pill at block centroid
    if (Number.isFinite(blk.bbox.minX)) {
      const cx = toCanvasX((blk.bbox.minX + blk.bbox.maxX) / 2);
      const cy = toCanvasY((blk.bbox.minY + blk.bbox.maxY) / 2);
      ctx.fillStyle = 'rgba(7, 11, 18, 0.88)';
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.roundRect(cx - 20, cy - 10, 40, 20, 5);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 11px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(`#${i + 1} T${blk.tool}`, cx, cy + 4);
      ctx.textAlign = 'left';
    }
  }
}

function drawThermalCanvas(canvasId, sim, meta, maxTimeOverride) {
  const canvas = $(canvasId);
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#070b12';
  ctx.fillRect(0, 0, W, H);

  const padL = 44, padR = 16, padT = 18, padB = 34;
  const cw = W - padL - padR;
  const ch = H - padT - padB;
  const maxT = Math.max(60, maxTimeOverride || sim.totalTimeSec);
  const maxC = 280;

  const xOf = (t) => padL + (t / maxT) * cw;
  const yOf = (c) => padT + ch - (c / maxC) * ch;

  // Horizontal temperature gridlines
  ctx.strokeStyle = '#182438';
  ctx.lineWidth = 1;
  ctx.font = '10.5px monospace';
  ctx.fillStyle = '#64748b';
  for (const tempVal of [25, 100, 150, 200, 250]) {
    const yy = yOf(tempVal);
    ctx.beginPath();
    ctx.moveTo(padL, yy);
    ctx.lineTo(W - padR, yy);
    ctx.stroke();
    ctx.fillText(`${tempVal}°`, 6, yy + 3);
  }

  // Min extrude temp reference dashed line (170C)
  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = 'rgba(244, 63, 94, 0.35)';
  ctx.beginPath();
  ctx.moveTo(padL, yOf(170));
  ctx.lineTo(W - padR, yOf(170));
  ctx.stroke();
  ctx.restore();

  // Plot all 4 tools
  const samples = sim.thermalSamples;
  for (let tool = 0; tool < 4; tool++) {
    const color = meta.filamentColors[tool] || U1_SPECS.defaultColors[tool];
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i < samples.length; i++) {
      const px = xOf(samples[i].t);
      const py = yOf(samples[i].temps[tool]);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();
  }

  // X-axis time ticks & legend
  ctx.fillStyle = '#93a4bc';
  for (let frac = 0; frac <= 4; frac++) {
    const tVal = (maxT * frac) / 4;
    const xx = xOf(tVal);
    ctx.fillText(formatDuration(tVal), Math.min(W - 44, Math.max(padL, xx - 16)), H - 10);
  }

  // Top-right mini legend
  let lx = padL + 8;
  for (let tool = 0; tool < 4; tool++) {
    const color = meta.filamentColors[tool] || U1_SPECS.defaultColors[tool];
    ctx.fillStyle = color;
    ctx.fillRect(lx, 6, 10, 4);
    ctx.fillStyle = '#cbd5e1';
    ctx.fillText(`T${tool}`, lx + 13, 12);
    lx += 44;
  }
}

function renderThermalTab(res) {
  const maxT = Math.max(res.baseline.sim.totalTimeSec, res.optimized.sim.totalTimeSec);
  $('baseThermalBadge').textContent = `M109 ${res.baseline.sim.m109WaitSec.toFixed(0)}s · Idle ${(res.baseline.sim.totalDeadIdleHotSec / 60).toFixed(1)}m`;
  $('optThermalBadge').textContent = `M109 ${res.optimized.sim.m109WaitSec.toFixed(0)}s · Idle ${(res.optimized.sim.totalDeadIdleHotSec / 60).toFixed(1)}m`;

  drawThermalCanvas('thermalBaseCanvas', res.baseline.sim, res.baseline.parsed.meta, maxT);
  drawThermalCanvas('thermalOptCanvas', res.optimized.sim, res.optimized.parsed.meta, maxT);

  const rows = [];
  for (const s of res.passes.thermal.shutdownEvents) {
    rows.push(`<tr>
      <td><span class="badge badge-pass">Early Shutdown</span></td>
      <td class="mono">T${s.tool}</td>
      <td class="mono">At ${formatDuration(s.atTimeSec)} (line ${s.lineIndex + 1})</td>
      <td>Emitted <code>M104 S0 T${s.tool} A0</code> — prevented <strong>${s.savedIdleMinutes} min</strong> of dead-idle baking</td>
    </tr>`);
  }
  for (const d of res.passes.thermal.deepSleepEvents) {
    rows.push(`<tr>
      <td><span class="badge badge-amber">Deep Sleep</span></td>
      <td class="mono">T${d.tool}</td>
      <td class="mono">Idle gap ${d.idleGapSec}s</td>
      <td>Dropped T${d.tool} to ${d.sleepTempC}°C during multi-layer hiatus</td>
    </tr>`);
  }
  for (const p of res.passes.thermal.preheatEvents.slice(0, 30)) {
    rows.push(`<tr>
      <td><span class="badge">Lookahead M104</span></td>
      <td class="mono">T${p.tool}</td>
      <td class="mono">${p.leadSec}s before Layer ${p.layerIndex} swap</td>
      <td>Pre-ramped T${p.tool} → ${p.targetTemp}°C ahead of fail-safe M109</td>
    </tr>`);
  }
  $('thermalEventsBody').innerHTML =
    rows.length > 0 ? rows.join('') : '<tr><td colspan="4" style="color:var(--text-muted)">No thermal schedule changes active.</td></tr>';
}

function renderSlotsTab(res) {
  const sp = res.passes.slotPlan;
  $('slotPermBadge').textContent = `${sp.evaluatedPermutations} valid nozzle-class permutation(s)`;
  $('slotExplain').textContent = sp.isIdentity
    ? `Current T0–T3 physical dock mapping is already globally optimal across all ${sp.evaluatedPermutations} nozzle-compatible permutations (${(sp.currentDockTravelMm / 1000).toFixed(2)} m total dock travel).`
    : `Reassigning filaments across compatible U1 rear docks reduces total gantry dock travel from ${(sp.currentDockTravelMm / 1000).toFixed(2)} m to ${(sp.optimalDockTravelMm / 1000).toFixed(2)} m (saving ${(sp.savedDockTravelMm / 1000).toFixed(2)} m / ${sp.savedDockTimeSec}s). Toggle "Pass 2 · Apply 4! Dock Slot Remap" in the left panel to rewrite G-code indices automatically.`;

  // Render 4 rear dock cards (indexed by physical slot 0..3)
  const bySlot = [null, null, null, null];
  for (const item of sp.spoolChecklist) bySlot[item.physicalSlot] = item;

  $('dockCards').innerHTML = bySlot
    .map((item, slot) => {
      const dock = U1_SPECS.docks[slot];
      const moved = item.logicalTool !== slot;
      return `
      <div class="dock-card" style="border-top:3px solid ${item.color}">
        <div class="dock-head">
          <span>Physical T${slot}</span>
          <span class="badge ${moved ? 'badge-amber' : 'badge-pass'}">${moved ? `from T${item.logicalTool}` : 'Keep'}</span>
        </div>
        <div style="font-size:12px;color:var(--text-muted);">Dock X = ${dock.x} mm · Y = 271 mm</div>
        <div style="display:flex;align-items:center;gap:6px;margin-top:4px;">
          <span class="swatch" style="background:${item.color};width:12px;height:12px;"></span>
          <strong>${item.material}</strong>
          <span class="mono" style="margin-left:auto;color:var(--text-muted);">${item.nozzleDiameter}mm</span>
        </div>
      </div>`;
    })
    .join('');

  $('spoolChecklistBody').innerHTML = sp.spoolChecklist
    .map((item) => {
      const dock = U1_SPECS.docks[item.physicalSlot];
      return `
      <tr>
        <td class="mono">T${item.logicalTool}</td>
        <td class="mono"><strong>T${item.physicalSlot}</strong></td>
        <td class="mono">${dock.x} mm</td>
        <td><span class="swatch" style="background:${item.color};margin-right:6px;"></span>${item.material}</td>
        <td class="mono">${item.nozzleDiameter} mm</td>
        <td>${item.used ? (item.logicalTool === item.physicalSlot ? '<span class="badge badge-pass">Optimal</span>' : '<span class="badge badge-amber">Move Spool</span>') : '<span class="badge">Unused</span>'}</td>
      </tr>`;
    })
    .join('');
}

function renderVerifyTab(res) {
  const v = res.verification;
  $('verifyTabBadge').textContent = v.allPassed ? 'ALL 8 PASSED' : 'FAIL-CLOSED TRIGGERED';
  $('verifyTabBadge').className = `badge ${v.allPassed ? 'badge-pass' : 'badge-fail'}`;

  $('invariantList').innerHTML = v.checks
    .map(
      (c) => `
      <div class="finding ${c.pass ? 'pass' : 'error'}">
        <div class="finding-title">
          <span class="badge ${c.pass ? 'badge-pass' : 'badge-fail'}">${c.pass ? 'PASS' : 'FAIL'}</span>
          ${c.label}
        </div>
        <div class="finding-detail">${c.detail}</div>
      </div>`
    )
    .join('');

  const eCheck = v.checks.find((c) => c.id === 'EXTRUSION_CONSERVATION');
  $('conservationBody').innerHTML = (eCheck?.perToolDelta || [])
    .map(
      (row) => `
      <tr>
        <td class="mono">T${row.oldTool}</td>
        <td class="mono">T${row.newTool}</td>
        <td class="mono">${row.eBefore.toFixed(4)}</td>
        <td class="mono">${row.eAfter.toFixed(4)}</td>
        <td class="mono" style="color:${row.delta <= 1e-3 ? 'var(--emerald)' : 'var(--crimson)'}">${row.delta.toFixed(6)}</td>
      </tr>`
    )
    .join('');

  const findings = v.preflightBaseline;
  $('preflightList').innerHTML = findings
    .map(
      (f) => `
      <div class="finding ${f.severity}">
        <div class="finding-title">
          <span class="badge ${f.severity === 'error' ? 'badge-fail' : f.severity === 'warning' ? 'badge-amber' : f.severity === 'pass' ? 'badge-pass' : ''}">${f.severity.toUpperCase()}</span>
          ${f.title}
        </div>
        <div class="finding-detail">${f.detail}${f.recommendation ? ` <strong>Action:</strong> ${f.recommendation}` : ''}</div>
      </div>`
    )
    .join('');
}

function renderDiffTab(res) {
  const lines = res.optimized.parsed.rawLines;
  const edits = [];
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (ln.includes('[U1-SwapOpt]')) {
      const next = lines[i + 1] || '';
      const isSuppression = ln.includes('Suppressed') || ln.includes('Pruned');
      edits.push({ line: i + 1, text: ln, kind: isSuppression ? 'rem' : 'info' });
      if (!isSuppression && next && !next.trim().startsWith(';')) {
        edits.push({ line: i + 2, text: `+ ${next}`, kind: 'add' });
      }
    }
  }
  $('diffCountBadge').textContent = `${edits.length} annotated lines`;
  $('diffBox').innerHTML =
    edits
      .slice(0, 260)
      .map(
        (e) =>
          `<div class="diff-line ${e.kind}">${String(e.line).padStart(5, ' ')} | ${escapeHtml(e.text)}</div>`
      )
      .join('') || '<div class="diff-line info">No modifications active with current pass settings.</div>';
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function loadSample(sampleName) {
  showStatus(`Loading official U1 benchmark: ${sampleName}...`);
  try {
    const resp = await fetch(`./samples/${sampleName}`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const text = await resp.text();
    state.rawGcode = text;
    state.filename = sampleName;
    state.selectedLayer = 1;
    $('activeFileLabel').textContent = `Loaded: ${sampleName} (${(text.length / 1024).toFixed(1)} KB)`;
    document.querySelectorAll('.sample-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.sample === sampleName);
    });
    runAndRender();
  } catch (err) {
    showStatus(`Failed to load sample ${sampleName}: ${err.message}`, true);
  }
}

async function handleUploadedFile(file) {
  if (!file) return;
  showStatus(`Parsing ${file.name} locally...`);
  try {
    if (/\.3mf$/i.test(file.name)) {
      const buf = await file.arrayBuffer();
      const res = await runSwapOpt3mf(buf, file.name, readOptionsFromUI());
      if (res.isUnsliced3mf) {
        showStatus(res.error, true);
        return;
      }
      state.rawGcode = res.baseline.parsed.rawLines.join('\n');
      state.filename = res.filename;
    } else {
      state.rawGcode = await file.text();
      state.filename = file.name;
    }
    state.selectedLayer = 1;
    $('activeFileLabel').textContent = `Loaded: ${state.filename} (${(state.rawGcode.length / 1024).toFixed(1)} KB)`;
    document.querySelectorAll('.sample-btn').forEach((b) => b.classList.remove('active'));
    runAndRender();
  } catch (err) {
    showStatus(`Could not parse ${file.name}: ${err.message}`, true);
  }
}

function downloadBlob(content, filename, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Wire events
function init() {
  updateRangeLabels();

  // Tabs
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(btn.dataset.tab).classList.add('active');
      if (state.result) {
        if (btn.dataset.tab === 'tab-layers') renderLayerTab(state.result);
        if (btn.dataset.tab === 'tab-thermal') renderThermalTab(state.result);
      }
    });
  });

  // Sample buttons
  document.querySelectorAll('.sample-btn').forEach((btn) => {
    btn.addEventListener('click', () => loadSample(btn.dataset.sample));
  });

  // File dropzone
  const dz = $('dropzone');
  const fi = $('fileInput');
  dz.addEventListener('click', () => fi.click());
  dz.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') fi.click();
  });
  fi.addEventListener('change', (e) => handleUploadedFile(e.target.files?.[0]));
  dz.addEventListener('dragover', (e) => {
    e.preventDefault();
    dz.classList.add('dragover');
  });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('dragover');
    handleUploadedFile(e.dataTransfer?.files?.[0]);
  });

  // Controls
  for (const id of [
    'optReorderMode',
    'optSlotRemap',
    'optPruneStartup',
    'optShutdown',
    'optPreheat',
    'optDeepSleep',
    'optHeatRate',
    'optSleepThreshold',
    'optMaxHeaters',
  ]) {
    $(id).addEventListener('input', () => {
      updateRangeLabels();
      runAndRender();
    });
  }

  // Layer scrubber & play toggle
  $('layerSlider').addEventListener('input', (e) => {
    state.selectedLayer = Number(e.target.value);
    if (state.result) renderLayerTab(state.result);
  });
  $('chkShowOptimizedOrder').addEventListener('change', () => {
    if (state.result) renderLayerTab(state.result);
  });
  $('btnPlayLayers').addEventListener('click', () => {
    if (state.playing) {
      clearInterval(state.playTimer);
      state.playing = false;
      $('btnPlayLayers').textContent = 'Play';
      return;
    }
    state.playing = true;
    $('btnPlayLayers').textContent = 'Pause';
    state.playTimer = setInterval(() => {
      if (!state.result) return;
      const maxL = Math.max(0, state.result.baseline.parsed.layers.length - 1);
      state.selectedLayer = state.selectedLayer >= maxL ? 0 : state.selectedLayer + 1;
      $('layerSlider').value = state.selectedLayer;
      renderLayerTab(state.result);
    }, 320);
  });

  // Exports
  $('btnDownloadGcode').addEventListener('click', () => {
    if (!state.result || !state.result.verification.allPassed) return;
    const stem = state.filename.replace(/\.(gcode|3mf).*$/i, '');
    downloadBlob(state.result.optimized.gcode, `${stem}_u1_swapopt.gcode`);
  });

  $('btnDownloadReport').addEventListener('click', () => {
    if (!state.result) return;
    const r = state.result;
    const payload = {
      tool: 'U1 SwapOpt v1.0.0',
      filename: r.filename,
      options: r.options,
      savings: r.savings,
      slotPlan: r.passes.slotPlan,
      dpOrder: r.passes.dpOrder,
      verification: r.verification,
    };
    const stem = state.filename.replace(/\.(gcode|3mf).*$/i, '');
    downloadBlob(JSON.stringify(payload, null, 2), `${stem}_swapopt_report.json`, 'application/json');
  });

  $('btnCopyOrca').addEventListener('click', async () => {
    const cmd = $('orcaSnippet').textContent.trim();
    try {
      await navigator.clipboard.writeText(cmd);
      showStatus(`Copied OrcaSlicer post-processing command: ${cmd}`);
    } catch {
      showStatus(`OrcaSlicer post-processing command: ${cmd}`);
    }
  });

  // Load default sample immediately
  loadSample('bench_4color_figurine.gcode');
}

init();
