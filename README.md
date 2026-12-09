# U1 SwapOpt — Multi-Toolhead Thermal & Toolchange G-Code Optimizer for Snapmaker U1

![U1 SwapOpt Web Studio](docs/assets/cover_1280x720.png)

**U1 SwapOpt** is a zero-dependency, dual-mode (**Zero-Install Web Studio** + **Python 3 / Node.js Snapmaker Orca Post-Processing Script**) open-source optimizer engineered specifically for the **Snapmaker U1** 4-toolhead CoreXY toolchanger.

Unlike read-only analyzers or pre-slice converters, **U1 SwapOpt optimizes your sliced `.gcode` and `.3mf` files directly** — slashing `M109` thermal wait stalls, shutting down permanently finished extruders (`M104 S0 T<n> A0`), eliminating redundant layer-boundary toolchanges via exact Dynamic Programming, optimizing `4!` rear-dock physical slot mapping with strict mixed-nozzle locks, and pruning unused startup calibrations — all guarded by an **8-check fail-closed conservation verifier (`ΔE = 0.000000 mm`)**.

---

## Why U1 SwapOpt Exists

Every pass targets a documented Snapmaker U1 pain point sourced directly from official upstream OrcaSlicer profiles (`fdm_U1.json`, `Snapmaker U1 (0.4 nozzle).json`, `Snapmaker U1 (0.4+0.6 nozzle).json`) and Snapmaker Forum discussions:

1. **Dead-Idle Extruders Baking for Hours (Forum #42246):** Stock Snapmaker Orca keeps finished toolheads at `150–175°C` standby for hours after their final extrusion (degrading PVA/PETG/PLA-Silk and wasting power). **Pass 4** scans the full future tool horizon and emits exact U1 firmware `M104 S0 T<n> A0` the instant a toolhead finishes permanently.
2. **Blocking `M109` Stalls on Every Toolchange (Official `change_filament_gcode` & Forum #43586):** Stock U1 `change_filament_gcode` runs `M109 S<temp> T<next>` right before `M400` and `T<next>`, stalling 20–30s per swap whenever standby cooling is active. **Pass 5** simulates CoreXY trapezoidal kinematics (`500 mm/s`, `20,000 mm/s²`) to inject non-blocking `M104 S<temp> T<next>` ahead of each swap (within a configurable PSU concurrent-heater budget) while **preserving `M109` as a zero-cost hardware fail-safe**.
3. **Avoidable Layer-Boundary Toolchanges:** Fixed `[T0, T1, T2, T3]` per-layer ordering creates redundant tool swaps across adjacent layers. **Pass 1** solves exact layered shortest-path Dynamic Programming (`O(N · 16)`) across all layers while strictly locking Layer 0, prime towers (`safe` mode), and overlapping support layers.
4. **Suboptimal Rear-Dock Travel & Mixed-Nozzle Safety:** **Pass 2** evaluates all nozzle-diameter-compatible permutations (`4! = 24` for uniform nozzles; strictly `2! × 2! = 4` for official `Snapmaker U1 (0.4+0.6 nozzle)`) against the U1 rear dock rail (`X = 33.75 / 101.25 / 168.75 / 236.25 mm`, `Y = 271 mm`).
5. **Stock Startup Calibration Bloat on 2–3 Tool Prints:** Stock `machine_start_gcode` runs `SM_PRINT_AUTO_FEED` and `SM_PRINT_FLOW_CALIBRATE` on all 4 extruders unconditionally. **Pass 3** prunes calibration steps for completely unused toolheads while preserving `M104 S0 T<n> A0`.

---

## Quick Start (3 Ways to Run — Zero Dependencies!)

### Option A: Zero-Install Web Studio (Browser / GitHub Pages)
Open `docs/index.html` via GitHub Pages (or any local static server — 100% client-side, nothing leaves your computer):
```bash
npx --yes serve docs
# or Python:
python3 -m http.server 8080 -d docs
```
Drag and drop any `.gcode` or sliced `.3mf` file, or click one of the 5 built-in official U1 benchmarks to inspect layers, thermal timelines, 4! dock slot plans, preflight warnings, and G-code diffs immediately.

### Option B: Automatic Snapmaker Orca / OrcaSlicer Post-Processing Hook (Python 3 — Zero `pip install`)
In **Snapmaker Orca → Process → Others → Post-processing Scripts**, paste:
```text
python3 /absolute/path/to/u1-swapopt/python/u1_swapopt.py
```
When OrcaSlicer invokes the script (`SLIC3R_PP_OUTPUT_NAME` set), it automatically optimizes the sliced G-code in-place, runs fail-closed `ΔE` & cold-extrusion verification, and aborts cleanly without touching the file if any safety check fails.

### Option C: Standalone CLI (Node.js 20+ or Python 3.9+)
```bash
# Analyze and write <name>_swapopt.gcode
node bin/u1-swapopt.mjs fixtures/bench_4color_figurine.gcode
python3 python/u1_swapopt.py fixtures/bench_4color_figurine.gcode

# Enable physical 4! dock slot remapping (prints Spool Loading Checklist)
node bin/u1-swapopt.mjs fixtures/bench_4color_figurine.gcode --apply-slot-remap

# Run full benchmark suite across all fixtures (.gcode & .3mf)
npm run bench
```

---

## Fail-Closed Verification Guard (8 Mandatory Invariants)

U1 SwapOpt refuses to write or download an optimized file unless **all 8 invariants pass**:
1. **Per-Tool Extrusion Conservation:** `max |ΣE_after[π(t)] - ΣE_before[t]| <= 0.001 mm` (measured `0.000000 mm` across all fixtures)
2. **Extruding Move Count Conservation:** `extrudingMoves_after === extrudingMoves_before`
3. **Syntax & Token Hygiene:** Zero `NaN`, `undefined`, `null`, or malformed tokens
4. **Modal Positioning Safety:** Zero extruding moves executed under unclosed `G91` relative XYZ
5. **Zero Cold-Extrusion Thermal Floor:** Every extruding move executes at `>= 170°C` and every toolchange preserves fail-safe `M109`
6. **Mixed-Nozzle Compatibility:** Slot permutations strictly locked within `(nozzle_diameter, filament_volume_type)` classes
7. **U1 Klipper Lifecycle Integrity:** `PRINT_START` and `PRINT_END` preserved intact
8. **PSU Concurrent Heater Budget:** Enforces configurable limit on simultaneously ramping hotends

---

## Benchmarks & Tests

See [BENCHMARKS.md](BENCHMARKS.md) for complete simulated before/after results across all 7 U1 fixtures (showing 33%–61% simulated time savings, 0.000000 mm `ΔE`, and 100% Node ↔ Python parity) and [GAP_ANALYSIS.md](GAP_ANALYSIS.md) for our live audit of all 88 Phase 2 submissions.

```bash
# Run 10-suite engine, 3MF, Orca hook & Node↔Python parity tests
npm test

# Run headless Chromium Playwright UI verification (0 console/page errors)
npm run verify:ui
```

---

## Physical U1 Hardware Testing (Community Verification Kit)

> **Transparency Notice:** All benchmarks in this repository were validated via software kinematics/thermal simulation, automated regression tests, and headless Chromium QA — **we do not yet have a physical Snapmaker U1 unit on our bench**.

We included a ready-to-print **8-minute two-tile PLA verification pair** in [`fixtures/u1_hardware_verify/`](fixtures/u1_hardware_verify/) (`u1_verify_baseline.gcode` vs `u1_verify_optimized.gcode`, 12 layers, `T0` + `T1` only, `8/8 PASS`, `ΔE = 0.000000 mm`). If you own a Snapmaker U1 and want to test this before Dec 24, please run both files (or test our script on your own slice in Fluidd/Mainsail) and share your Klipper thermal log or wall-clock timing on the Snapmaker Forum thread!

---

## License

MIT License — see [LICENSE](LICENSE).
