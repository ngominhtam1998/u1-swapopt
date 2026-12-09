/**
 * Automated Engineering & Regression Test Suite for U1 SwapOpt
 * Proves:
 *  1. Exact parser metadata & U1 macro extraction across all 6 fixtures + compressed .3mf archive
 *  2. Provable DP layer-order toolchange reduction + strict Layer 0 / Prime Tower / Support safety locks
 *  3. Exact 4! dock-geometry permutation + Mixed-Nozzle (0.4+0.6mm) equivalence-class lock
 *  4. Pass 3 unused-toolhead startup calibration pruning
 *  5. Pass 4 last-use heater shutdown (M104 S0 T<n> A0 — Forum #42246)
 *  6. Pass 5 kinematics lookahead M104 preheating + long-gap deep sleep + M109 fail-safe preservation
 *  7. Fail-closed verification: ΔE == 0.000000 mm, extruding move count conservation, G90 safety, zero cold extrusion
 *  8. Preflight hazard audit detection (PLA+ABS clash, bed temp, Purifier MODE=3, OOB X=278.5, ADAPTIVE=1)
 *  9. 100% numeric parity between JS ESM engine and Zero-Dependency Python 3 OrcaSlicer post-processor
 * 10. Real OrcaSlicer SLIC3R_PP_OUTPUT_NAME in-place post-processing hook simulation
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runSwapOpt, runSwapOpt3mf, parseGcode } from '../docs/core/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const FIXTURES = path.join(ROOT, 'fixtures');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}: ${err.message}`);
    if (err.stack) console.error(err.stack.split('\n').slice(1, 4).join('\n'));
  }
}

console.log('\n=== U1 SwapOpt Automated Test Suite ===');

await test('1. 4-Color Figurine: DP reduces swaps, lookahead slashes M109 wait, early shutdown kills dead-idle, ΔE=0', () => {
  const gcode = fs.readFileSync(path.join(FIXTURES, 'bench_4color_figurine.gcode'), 'utf-8');
  const res = runSwapOpt(gcode, 'bench_4color_figurine.gcode');
  assert.equal(res.verification.allPassed, true, 'All 8 fail-closed checks must pass');
  assert.equal(res.baseline.sim.toolchangeCount, 95);
  assert.equal(res.optimized.sim.toolchangeCount, 64, 'DP must eliminate 31 layer-boundary toolchanges');
  assert.ok(res.savings.m109WaitSavedSec > 1500, 'Lookahead preheat must save >1500s of M109 stalls');
  assert.ok(res.passes.thermal.shutdownEvents.length >= 2, 'T2 and T3 must receive early M104 S0 T<n> A0 shutdown');
  assert.ok(res.optimized.gcode.includes('M104 S0 T2 A0'), 'Must emit exact U1 M104 S0 T2 A0 shutdown');
  assert.ok(res.optimized.gcode.includes('M104 S0 T3 A0'), 'Must emit exact U1 M104 S0 T3 A0 shutdown');
  assert.equal(res.optimized.sim.totalExtrudingMoves, res.baseline.sim.totalExtrudingMoves);
  for (let t = 0; t < 4; t++) {
    assert.ok(Math.abs(res.optimized.sim.totalExtrusionMm[t] - res.baseline.sim.totalExtrusionMm[t]) < 1e-4);
  }
});

await test('2. 4-Color Figurine with --apply-slot-remap: 4! dock optimization reduces dock travel >8m with ΔE=0', () => {
  const gcode = fs.readFileSync(path.join(FIXTURES, 'bench_4color_figurine.gcode'), 'utf-8');
  const res = runSwapOpt(gcode, 'bench_4color_figurine.gcode', { enableSlotRemap: true });
  assert.equal(res.verification.allPassed, true);
  assert.equal(res.passes.slotPlan.evaluatedPermutations, 24);
  assert.equal(res.passes.slotPlan.isIdentity, false);
  assert.ok(res.passes.slotPlan.savedDockTravelMm > 8000, 'Must save >8m of dock travel on inverted zones');
  // Verify exact inverted mapping: T0(X=225)->T3, T3(X=45)->T0
  assert.equal(res.passes.appliedSlotMapping[0], 3);
  assert.equal(res.passes.appliedSlotMapping[3], 0);
});

await test('3. Mixed Nozzle (0.4 + 0.6mm): strictly enforces nozzle-diameter class lock (only 4 valid perms, never crosses 0.4<->0.6)', () => {
  const gcode = fs.readFileSync(path.join(FIXTURES, 'bench_mixed_nozzle_04_06.gcode'), 'utf-8');
  const res = runSwapOpt(gcode, 'bench_mixed_nozzle_04_06.gcode', { enableSlotRemap: true });
  assert.equal(res.verification.allPassed, true);
  assert.equal(res.passes.slotPlan.evaluatedPermutations, 4, 'Must only evaluate 2! x 2! = 4 nozzle-safe permutations');
  const map = res.passes.appliedSlotMapping;
  // T0,T1 (0.4mm) must stay within {0,1}; T2,T3 (0.6mm) must stay within {2,3}
  assert.ok([0, 1].includes(map[0]) && [0, 1].includes(map[1]), '0.4mm tools must stay in 0.4mm slots');
  assert.ok([2, 3].includes(map[2]) && [2, 3].includes(map[3]), '0.6mm tools must stay in 0.6mm slots');
  // Also verify T2 PETG print temp parsed cleanly as 250C (not overwritten by 170C standby!)
  assert.equal(res.baseline.parsed.meta.printTemps[2], 250);
  assert.equal(res.baseline.parsed.meta.idleTemps[2], 170);
});

await test('4. PLA + PETG + PVA Support: early PVA shutdown + PETG deep sleep + unused T3 startup prune', () => {
  const gcode = fs.readFileSync(path.join(FIXTURES, 'bench_pla_petg_support.gcode'), 'utf-8');
  const res = runSwapOpt(gcode, 'bench_pla_petg_support.gcode');
  assert.equal(res.verification.allPassed, true);
  // T3 is unused -> pruned from startup calibration
  assert.deepEqual(res.passes.startupPrune.prunedTools, [3]);
  assert.ok(res.passes.startupPrune.prunedCount >= 2);
  // PVA (T2) stops at layer 8 -> must be shut down immediately!
  assert.ok(res.passes.thermal.shutdownEvents.some((e) => e.tool === 2), 'PVA T2 must get early shutdown');
  assert.ok(res.optimized.sim.totalDeadIdleHotSec < res.baseline.sim.totalDeadIdleHotSec * 0.25);
  // PETG (T1) has huge gap L5->L28 -> triggers deep sleep!
  assert.ok(res.passes.thermal.deepSleepEvents.some((e) => e.tool === 1), 'PETG T1 must trigger long-gap deep sleep');
});

await test('5. 2-Tool Prime Tower: safe mode locks prime-tower layers 1..8 & prunes unused T2/T3 calibrations', () => {
  const gcode = fs.readFileSync(path.join(FIXTURES, 'bench_2tool_prime_tower.gcode'), 'utf-8');
  const resSafe = runSwapOpt(gcode, 'bench_2tool_prime_tower.gcode', { reorderMode: 'safe' });
  assert.equal(resSafe.verification.allPassed, true);
  assert.deepEqual(resSafe.passes.startupPrune.prunedTools, [2, 3]);
  // Layers 1..8 have WIPE_TOWER_START -> must be locked in safe mode!
  for (let L = 1; L <= 8; L++) {
    assert.equal(resSafe.passes.layerDecisions[L].safe, false, `Layer ${L} prime tower must be locked in safe mode`);
    assert.equal(resSafe.passes.layerDecisions[L].reason, 'prime_tower_safe_lock');
  }
  // Layers 9..17 have no prime tower -> safe to reorder!
  assert.ok(resSafe.savings.toolchangesSaved >= 8);
});

await test('6. Preflight Hazard Fixture: catches PLA+ABS thermal clash, OOB X=278.5, Purifier MODE=3, ADAPTIVE=1, by-object', () => {
  const gcode = fs.readFileSync(path.join(FIXTURES, 'bench_hazard_preflight.gcode'), 'utf-8');
  const res = runSwapOpt(gcode, 'bench_hazard_preflight.gcode');
  assert.equal(res.verification.allPassed, true);
  const ids = new Set(res.verification.preflightBaseline.map((f) => f.id));
  assert.ok(ids.has('BED_OUT_OF_BOUNDS'), 'Must catch X=278.5 > 270.5 OOB');
  assert.ok(ids.has('MATERIAL_THERMAL_CLASH'), 'Must catch PLA+ABS clash');
  assert.ok(ids.has('BED_TOO_HOT_T0'), 'Must catch 100C bed on PLA');
  assert.ok(ids.has('PURIFIER_HEAT_CREEP_RISK'), 'Must catch Purifier MODE=3 with PLA');
  assert.ok(ids.has('ADAPTIVE_MESH_FLAG'), 'Must catch BED_MESH_CALIBRATE ADAPTIVE=1');
  assert.ok(ids.has('BY_OBJECT_CLEARANCE'), 'Must report print-by-object clearance spec');
});

await test('7. Pure-JS .3mf ZIP/DEFLATE parser matches raw .gcode output byte-for-byte', async () => {
  const buf = fs.readFileSync(path.join(FIXTURES, 'bench_4color_sample.3mf'));
  const res3mf = await runSwapOpt3mf(buf, 'bench_4color_sample.3mf');
  const rawGcode = fs.readFileSync(path.join(FIXTURES, 'bench_4color_figurine.gcode'), 'utf-8');
  const resRaw = runSwapOpt(rawGcode, 'bench_4color_figurine.gcode');
  assert.equal(res3mf.isUnsliced3mf, false);
  assert.equal(res3mf.verification.allPassed, true);
  assert.equal(res3mf.optimized.sim.toolchangeCount, resRaw.optimized.sim.toolchangeCount);
  assert.equal(res3mf.savings.totalTimeSavedSec, resRaw.savings.totalTimeSavedSec);
  assert.equal(res3mf.optimized.gcode, resRaw.optimized.gcode);
});

await test('8. Cross-Engine Parity: Node ESM engine === Python 3 stdlib post-processor across 5 fixtures', () => {
  const testFiles = [
    'bench_4color_figurine.gcode',
    'bench_pla_petg_support.gcode',
    'bench_mixed_nozzle_04_06.gcode',
    'bench_2tool_prime_tower.gcode',
    'bench_4color_sample.3mf',
  ];
  for (const fn of testFiles) {
    const p = path.join(FIXTURES, fn);
    const nodeOut = JSON.parse(
      execFileSync('node', [path.join(ROOT, 'bin', 'u1-swapopt.mjs'), p, '--analyze', '--json'], {
        encoding: 'utf-8',
      })
    );
    const pyOut = JSON.parse(
      execFileSync('python', [path.join(ROOT, 'python', 'u1_swapopt.py'), p, '--analyze', '--json'], {
        encoding: 'utf-8',
      })
    );
    assert.equal(pyOut.verified, true, `Python verification failed on ${fn}`);
    assert.equal(nodeOut.verification.allPassed, true, `Node verification failed on ${fn}`);
    assert.equal(pyOut.optimized.toolchanges, nodeOut.optimized.toolchanges, `Toolchange parity mismatch on ${fn}`);
    assert.ok(
      Math.abs(pyOut.optimized.m109_wait_sec - nodeOut.optimized.m109WaitSec) <= 0.2,
      `M109 wait parity mismatch on ${fn}: py=${pyOut.optimized.m109_wait_sec} node=${nodeOut.optimized.m109WaitSec}`
    );
    assert.ok(
      Math.abs(pyOut.optimized.total_time_sec - nodeOut.optimized.totalTimeSec) <= 0.5,
      `Total time parity mismatch on ${fn}: py=${pyOut.optimized.total_time_sec} node=${nodeOut.optimized.totalTimeSec}`
    );
    assert.equal(pyOut.max_delta_e, 0, `Python ΔE must be 0.0 on ${fn}`);
  }
});

await test('9. Real OrcaSlicer Hook Simulation: SLIC3R_PP_OUTPUT_NAME rewrites temp .gcode in-place cleanly', () => {
  const tmpFile = path.join(os.tmpdir(), `u1_swapopt_orca_hook_${Date.now()}.gcode`);
  fs.copyFileSync(path.join(FIXTURES, 'u1_hardware_verify', 'u1_verify_baseline.gcode'), tmpFile);
  try {
    execFileSync('python', [path.join(ROOT, 'python', 'u1_swapopt.py'), tmpFile], {
      env: { ...process.env, SLIC3R_PP_OUTPUT_NAME: 'u1_verify_baseline.gcode' },
      encoding: 'utf-8',
    });
    const modified = fs.readFileSync(tmpFile, 'utf-8');
    assert.ok(modified.includes('Optimized by U1 SwapOpt v1.0.0 Python Post-Processor'), 'In-place header missing');
    assert.ok(modified.includes('M104 S0 T1 A0'), 'Early shutdown missing after Orca hook');
    const parsedAfter = parseGcode(modified);
    assert.equal(parsedAfter.layers.length, 12);
  } finally {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
});

await test('10. Hardware Verification Test Print Pair (baseline vs optimized) passes all 8 fail-closed checks', () => {
  const baseTxt = fs.readFileSync(path.join(FIXTURES, 'u1_hardware_verify', 'u1_verify_baseline.gcode'), 'utf-8');
  const optTxt = fs.readFileSync(path.join(FIXTURES, 'u1_hardware_verify', 'u1_verify_optimized.gcode'), 'utf-8');
  const res = runSwapOpt(baseTxt, 'u1_verify_baseline.gcode');
  assert.equal(res.verification.allPassed, true);
  assert.equal(optTxt, res.optimized.gcode, 'Committed hardware verify optimized file must match current engine');
});

console.log(`\nResult: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
