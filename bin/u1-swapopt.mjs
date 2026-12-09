#!/usr/bin/env node
/**
 * U1 SwapOpt CLI — Snapmaker U1 Multi-Toolhead Thermal & Toolchange G-Code Optimizer
 * Zero external dependencies — directly imports the shared ESM engine in docs/core/index.mjs.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { runSwapOpt, runSwapOpt3mf, formatDuration, DEFAULT_OPTIONS } from '../docs/core/index.mjs';

function printHelp() {
  console.log(`U1 SwapOpt v1.0.0 — Snapmaker U1 Multi-Toolhead G-Code Optimizer

Usage:
  node bin/u1-swapopt.mjs <input.gcode|input.3mf> [options]
  node bin/u1-swapopt.mjs --benchmark <fixtures_dir> [--json]

Options:
  -o, --output <file>         Write optimized G-code to <file>
  --in-place                  Modify <input.gcode> in place (OrcaSlicer post-processing hook)
  --analyze                   Analyze and print report without writing output
  --json                      Emit machine-readable JSON report
  --reorder-mode <mode>       DP layer tool-order mode: safe (default) | aggressive | off
  --apply-slot-remap          Rewrite tool indices T0–T3 to optimal 4! dock geometry
  --no-shutdown               Disable Pass 4 (last-use M104 S0 T<n> A0 shutdown)
  --no-preheat                Disable Pass 5 lookahead M104 preheating
  --no-sleep                  Disable Pass 5 long-gap deep sleep
  --no-prune-startup          Disable Pass 3 unused-toolhead startup calibration pruning
  --heat-rate <C/s>           Hotend heating rate in C/s (default: ${DEFAULT_OPTIONS.heatRateCPerSec})
  --sleep-threshold <sec>     Idle gap seconds for deep sleep (default: ${DEFAULT_OPTIONS.deepSleepThresholdSec})
  --max-heaters <1|2|3|4>     Max concurrent ramping hotends (default: ${DEFAULT_OPTIONS.maxConcurrentHeaters})
  --report-out <file>         Write JSON verification & savings report to <file>
  -h, --help                  Show this help
`);
}

function parseArgs(argv) {
  const args = {
    input: null,
    output: null,
    inPlace: false,
    analyze: false,
    json: false,
    benchmarkDir: null,
    reportOut: null,
    options: { ...DEFAULT_OPTIONS },
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      printHelp();
      process.exit(0);
    } else if (a === '-o' || a === '--output') {
      args.output = argv[++i];
    } else if (a === '--in-place') {
      args.inPlace = true;
    } else if (a === '--analyze') {
      args.analyze = true;
    } else if (a === '--json') {
      args.json = true;
    } else if (a === '--benchmark') {
      args.benchmarkDir = argv[++i];
    } else if (a === '--report-out') {
      args.reportOut = argv[++i];
    } else if (a === '--reorder-mode') {
      const m = argv[++i];
      args.options.reorderMode = m;
      args.options.enableDpToolOrder = m !== 'off';
    } else if (a === '--apply-slot-remap') {
      args.options.enableSlotRemap = true;
    } else if (a === '--no-shutdown') {
      args.options.enableLastUseShutdown = false;
    } else if (a === '--no-preheat') {
      args.options.enableLookaheadPreheat = false;
    } else if (a === '--no-sleep') {
      args.options.enableDeepSleep = false;
    } else if (a === '--no-prune-startup') {
      args.options.enablePruneUnusedStartup = false;
    } else if (a === '--heat-rate') {
      args.options.heatRateCPerSec = Number(argv[++i]);
    } else if (a === '--sleep-threshold') {
      args.options.deepSleepThresholdSec = Number(argv[++i]);
    } else if (a === '--max-heaters') {
      args.options.maxConcurrentHeaters = Number(argv[++i]);
    } else if (!a.startsWith('-') && !args.input) {
      args.input = a;
    }
  }
  return args;
}

function summarizeResult(res) {
  return {
    filename: res.filename,
    layers: res.baseline.parsed.layers.length,
    usedTools: res.baseline.parsed.usedTools,
    baseline: {
      totalTimeSec: Math.round(res.baseline.sim.totalTimeSec * 10) / 10,
      m109WaitSec: Math.round(res.baseline.sim.m109WaitSec * 10) / 10,
      toolchanges: res.baseline.sim.toolchangeCount,
      deadIdleHotMin: Math.round((res.baseline.sim.totalDeadIdleHotSec / 60) * 10) / 10,
      totalIdleHotMin: Math.round((res.baseline.sim.totalIdleHotSec / 60) * 10) / 10,
      dockTravelMm: Math.round(res.baseline.sim.dockTravelMm * 10) / 10,
      startupCalibSec: Math.round(res.baseline.sim.startupCalibSec * 10) / 10,
      idleEnergyWh: Math.round(res.baseline.sim.idleEnergyWh * 100) / 100,
    },
    optimized: {
      totalTimeSec: Math.round(res.optimized.sim.totalTimeSec * 10) / 10,
      m109WaitSec: Math.round(res.optimized.sim.m109WaitSec * 10) / 10,
      toolchanges: res.optimized.sim.toolchangeCount,
      deadIdleHotMin: Math.round((res.optimized.sim.totalDeadIdleHotSec / 60) * 10) / 10,
      totalIdleHotMin: Math.round((res.optimized.sim.totalIdleHotSec / 60) * 10) / 10,
      dockTravelMm: Math.round(res.optimized.sim.dockTravelMm * 10) / 10,
      startupCalibSec: Math.round(res.optimized.sim.startupCalibSec * 10) / 10,
      idleEnergyWh: Math.round(res.optimized.sim.idleEnergyWh * 100) / 100,
    },
    savings: res.savings,
    passes: {
      dpOrder: res.passes.dpOrder,
      slotPlan: {
        mapping: res.passes.slotPlan.mapping,
        isIdentity: res.passes.slotPlan.isIdentity,
        savedDockTravelMm: res.passes.slotPlan.savedDockTravelMm,
        evaluatedPermutations: res.passes.slotPlan.evaluatedPermutations,
      },
      startupPrune: res.passes.startupPrune,
      shutdownCount: res.passes.thermal.shutdownEvents.length,
      deepSleepCount: res.passes.thermal.deepSleepEvents.length,
      preheatCount: res.passes.thermal.preheatEvents.length,
    },
    verification: {
      allPassed: res.verification.allPassed,
      checks: res.verification.checks.map((c) => ({ id: c.id, pass: c.pass, detail: c.detail })),
      preflightErrors: res.verification.preflightBaseline.filter((f) => f.severity === 'error').length,
      preflightWarnings: res.verification.preflightBaseline.filter((f) => f.severity === 'warning').length,
    },
  };
}

function printHumanReport(res) {
  const s = summarizeResult(res);
  console.log(`\n=== U1 SwapOpt Report: ${s.filename} ===`);
  console.log(`Layers: ${s.layers} | Used Tools: ${s.usedTools.map((t) => 'T' + t).join(', ')}`);
  console.log(`Time:         ${formatDuration(s.baseline.totalTimeSec)} -> ${formatDuration(s.optimized.totalTimeSec)}  (saved ${formatDuration(s.savings.totalTimeSavedSec)}, -${s.savings.totalTimeSavedPct}%)`);
  console.log(`Toolchanges:  ${s.baseline.toolchanges} -> ${s.optimized.toolchanges}  (saved ${s.savings.toolchangesSaved})`);
  console.log(`M109 Stalls:  ${s.baseline.m109WaitSec}s -> ${s.optimized.m109WaitSec}s  (saved ${s.savings.m109WaitSavedSec}s via ${s.passes.preheatCount} lookahead preheats)`);
  console.log(`Dead-Idle:    ${s.baseline.deadIdleHotMin} min -> ${s.optimized.deadIdleHotMin} min  (${s.passes.shutdownCount} early shutdowns, ${s.passes.deepSleepCount} deep sleeps)`);
  console.log(`Startup Cal:  ${s.baseline.startupCalibSec}s -> ${s.optimized.startupCalibSec}s  (pruned ${s.passes.startupPrune.prunedCount} lines for unused ${s.passes.startupPrune.prunedTools.map((t) => 'T' + t).join(',') || 'none'})`);
  console.log(`Dock Travel:  ${(s.baseline.dockTravelMm / 1000).toFixed(2)} m -> ${(s.optimized.dockTravelMm / 1000).toFixed(2)} m  (advisory 4! optimal saves ${(s.passes.slotPlan.savedDockTravelMm / 1000).toFixed(2)} m across ${s.passes.slotPlan.evaluatedPermutations} valid nozzle-class perms)`);
  console.log(`Heater Wh:    ${s.baseline.idleEnergyWh} Wh -> ${s.optimized.idleEnergyWh} Wh  (saved ${s.savings.idleEnergySavedWh} Wh idle)`);
  console.log(`\nVerification: ${res.verification.allPassed ? 'ALL 8 INVARIANTS PASSED' : 'FAILED'}`);
  for (const c of res.verification.checks) {
    console.log(`  [${c.pass ? 'PASS' : 'FAIL'}] ${c.label}: ${c.detail}`);
  }
  const issues = res.verification.preflightBaseline.filter((f) => f.severity === 'error' || f.severity === 'warning');
  if (issues.length > 0) {
    console.log(`\nPreflight Findings (${issues.length}):`);
    for (const f of issues) {
      console.log(`  [${f.severity.toUpperCase()}] ${f.title} — ${f.detail}`);
    }
  }
}

async function processSingleFile(filePath, options) {
  const abs = path.resolve(filePath);
  if (/\.3mf$/i.test(abs)) {
    const buf = fs.readFileSync(abs);
    return await runSwapOpt3mf(buf, path.basename(abs), options);
  }
  const text = fs.readFileSync(abs, 'utf-8');
  return runSwapOpt(text, path.basename(abs), options);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.benchmarkDir) {
    const dir = path.resolve(args.benchmarkDir);
    const files = fs
      .readdirSync(dir)
      .filter((f) => /\.(gcode|3mf)$/i.test(f))
      .sort();
    const rows = [];
    for (const f of files) {
      const res = await processSingleFile(path.join(dir, f), args.options);
      if (res.isUnsliced3mf) continue;
      rows.push(summarizeResult(res));
    }
    if (args.json) {
      console.log(JSON.stringify(rows, null, 2));
    } else {
      console.log(`\nU1 SwapOpt Benchmark Suite (${rows.length} fixtures)`);
      console.log('-------------------------------------------------------------------------------------------------------------');
      console.log(
        'Fixture'.padEnd(34) +
          'Swaps'.padEnd(11) +
          'M109 Wait'.padEnd(15) +
          'Dead-Idle'.padEnd(15) +
          'Time Saved'.padEnd(16) +
          'Verify'
      );
      console.log('-------------------------------------------------------------------------------------------------------------');
      for (const r of rows) {
        console.log(
          r.filename.slice(0, 32).padEnd(34) +
            `${r.baseline.toolchanges}->${r.optimized.toolchanges}`.padEnd(11) +
            `${r.baseline.m109WaitSec}s->${r.optimized.m109WaitSec}s`.padEnd(15) +
            `${r.baseline.deadIdleHotMin}m->${r.optimized.deadIdleHotMin}m`.padEnd(15) +
            `-${formatDuration(r.savings.totalTimeSavedSec)} (-${r.savings.totalTimeSavedPct}%)`.padEnd(16) +
            (r.verification.allPassed ? 'PASS' : 'FAIL')
        );
      }
    }
    process.exit(rows.every((r) => r.verification.allPassed) ? 0 : 2);
  }

  if (!args.input) {
    printHelp();
    process.exit(1);
  }

  const res = await processSingleFile(args.input, args.options);
  if (res.isUnsliced3mf) {
    console.error(`Error: ${res.error}`);
    process.exit(1);
  }

  if (!res.verification.allPassed) {
    if (args.json) console.log(JSON.stringify(summarizeResult(res), null, 2));
    else printHumanReport(res);
    console.error('FAIL-CLOSED: Verification failed — refusing to write optimized G-code.');
    process.exit(2);
  }

  // Determine output destination (supports OrcaSlicer SLIC3R_PP_OUTPUT_NAME hook automatically)
  const isOrcaHook = Boolean(process.env.SLIC3R_PP_OUTPUT_NAME) && !args.output && !args.analyze;
  let outPath = args.output;
  if (!args.analyze) {
    if (args.inPlace || isOrcaHook) {
      outPath = path.resolve(args.input);
    } else if (!outPath && /\.gcode$/i.test(args.input)) {
      const parsedPath = path.parse(path.resolve(args.input));
      outPath = path.join(parsedPath.dir, `${parsedPath.name}_swapopt.gcode`);
    }
    if (outPath) {
      fs.writeFileSync(outPath, res.optimized.gcode, 'utf-8');
    }
  }

  if (args.reportOut) {
    fs.writeFileSync(args.reportOut, JSON.stringify(summarizeResult(res), null, 2), 'utf-8');
  }

  if (args.json) {
    console.log(JSON.stringify(summarizeResult(res), null, 2));
  } else {
    printHumanReport(res);
    if (outPath) console.log(`\nWrote optimized G-code: ${outPath}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
