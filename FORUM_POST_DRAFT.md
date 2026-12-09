# Snapmaker U1 Innovation Fund Phase 2 — Forum Submission Draft

> **Pre-Submission Note for Submitter (Per Rule `#43732` Q&A #3 & #4):**
> - **Originality Selection:** Select **`Original New Idea`** (100% independently conceived and authored from scratch, zero third-party runtime dependencies, zero forked core code).
> - **Fund Type Tag (`Cash-Fund` vs `U1-Sponsorship`):** Per Rule `#43732`, `Cash Fund` states *"best fit if you already have a U1"* and Project Completeness notes physical U1 validation, while `U1 Hardware Sponsorship` is for projects without a U1 on hand. **Strategy:** Post early (well before Dec 24!) with transparent software-simulation disclosure AND our 8-minute hardware verification G-code pair below so 2–3 Snapmaker U1 forum owners validate it on real U1 hardware in the thread replies before Community Voting / Tech Committee review! Choose `Cash-Fund` ONLY if you have (or obtain via community testers in-thread) physical U1 validation; otherwise choose `U1-Sponsorship` per Rule `#43732` to stay 100% compliant.
> - **Category Tag:** `software`
> - **Cover Image:** Attach `docs/assets/cover_1280x720.png` (exact `1280×720` crisp dark UI showcase) + optionally `screenshots/02_thermal_timeline.png` in your showcase reply!
> - **Live Links to Fill After Pushing Repo (`ngominhtam1998/u1-swapopt`):**
>   - Repository: `https://github.com/ngominhtam1998/u1-swapopt`
>   - Zero-Install Web App (GitHub Pages from `/docs`): `https://ngominhtam1998.github.io/u1-swapopt/`

---

## Topic Title

`U1 SwapOpt — Multi-Toolhead Thermal & Toolchange G-Code Optimizer for Snapmaker U1 (Web App + OrcaSlicer Post-Processor)`

---

## Main Submission Post (Matches Official Category 114 Template)

- **I have read and understood all rules of the Innovation Fund Phase 2:** `[x] on`
- **I consent to my project information (username, project cover, summary, etc.) being publicly displayed for review and showcase:** `[x] on`
- **Originality Category:** `Original New Idea`
- **Project Name:** `U1 SwapOpt`
- **Project Category:** `Software`
- **Project URL:** `https://github.com/ngominhtam1998/u1-swapopt` · Live Web App: `https://ngominhtam1998.github.io/u1-swapopt/`
- **Project Cover:** *(Upload `docs/assets/cover_1280x720.png`)*

### Project Summary

**U1 SwapOpt** is a zero-dependency, open-source (MIT) **multi-toolhead G-code optimizer and preflight studio** built specifically for the **Snapmaker U1** (`T0–T3` CoreXY toolchanger + Snapmaker Orca / OrcaSlicer).

It runs in two identical modes (verified to 100% numeric parity):
1. **Zero-Install Browser Studio** (GitHub Pages, 100% client-side, nothing uploaded — drop any `.gcode` or sliced `.3mf` file, or try 5 built-in U1 benchmarks in one click).
2. **Zero-Dependency Python 3 & Node.js Post-Processing Script** that plugs directly into **Snapmaker Orca → Process → Others → Post-processing Scripts** (`python3 /path/to/u1_swapopt.py`) so every sliced file is optimized and verified automatically.

### Why This Exists (Unserved U1 Ecosystem Gap)

Existing Phase 2 software tools do an awesome job *before slicing* (3MF conversion, palette matching, plate splitting) or *read-only analysis* (`U1 Purge Ledger` measures tower cost; `U1 Dry Run` checks firmware execution). **U1 SwapOpt fills the missing post-slice optimization step** — solving four real pain points reported directly by U1 owners and observed in upstream `Snapmaker U1 (0.4 nozzle).json` / `fdm_U1.json`:

1. **Dead-Idle Extruders Baking for Hours (Forum #42246):** In multi-material prints where PVA, PETG support interface, or accent colors finish in the first hour, Snapmaker Orca keeps those finished nozzles hot at `150–175°C` for the rest of the print. As community members noted in #42246, a slicer toolchange macro cannot look ahead to know if a tool will be used again — it requires a post-processor. **U1 SwapOpt Pass 4** computes the exact final extrusion of every toolhead and immediately injects `M104 S0 T<n> A0` (official U1 syntax) while suppressing stale standby commands.
2. **Blocking `M109` Stalls on Toolchanges (Official `change_filament_gcode` & Forum #43586):** Whenever standby cooling lowers an inactive nozzle, `M109 S<temp> T<next>` stalls the U1 dead in its tracks before `M400` and `T<next>`. **Pass 5** simulates U1 CoreXY trapezoidal kinematics (`500 mm/s`, `20,000 mm/s²`, `350 mm/s` toolchange speed) to schedule non-blocking lookahead `M104 S<temp> T<next>` ahead of each swap (respecting a configurable PSU concurrent-heater budget) + long-gap deep sleep — **while keeping `M109` intact as a 0-second hardware fail-safe** so cold extrusion is impossible.
3. **Avoidable Layer-Boundary Toolchanges & Rear-Dock Travel:** **Pass 1** solves exact layered shortest-path Dynamic Programming (`O(N · 16)`) to reorder provably safe independent tool blocks across layers (strictly locking Layer 0, prime-tower layers in `safe` mode, and overlapping support/model layers). **Pass 2** evaluates all nozzle-diameter-compatible permutations (`4! = 24` for uniform 0.4mm; strictly `2! × 2! = 4` for official `Snapmaker U1 (0.4+0.6 nozzle)`) to minimize rear-dock travel (`X = 33.75 / 101.25 / 168.75 / 236.25 mm`, `Y = 271 mm`).
4. **Unused-Toolhead Startup Calibration Overhead:** Stock `Snapmaker U1 (0.4 nozzle).json` runs `SM_PRINT_AUTO_FEED` and `SM_PRINT_FLOW_CALIBRATE` for all 4 extruders even on 2-tool prints. **Pass 3** safely comments out startup calibration steps for completely unused toolheads while preserving `M104 S0 T<n> A0`.

### Fail-Closed Safety & Verification

U1 SwapOpt will **never emit or download an optimized file** unless all **8 automated invariants pass**:
- Per-tool extrusion sum conservation (`max |ΔE| <= 0.001 mm` — verified `0.000000 mm` across all fixtures)
- Exact extruding move count conservation (`Δmoves = 0`)
- Zero syntax corruption (`NaN`/`undefined`/malformed tokens)
- Modal `G90` positioning safety (no extruding moves under leftover `G91`)
- Zero cold-extrusion thermal floor (`>= 170°C` + `M109` fail-safe intact)
- Mixed-nozzle `(nozzle_diameter, filament_volume_type)` class preservation
- `PRINT_START` / `PRINT_END` Klipper lifecycle macro preservation
- PSU concurrent-heating budget enforcement

It also runs a **Snapmaker U1 Preflight Audit** catching official `270×270×270.05 mm` out-of-bounds moves, PLA+ABS/ASA bed & enclosure clashes, `SET_PURIFIER_MODE MODE=3` PLA heat-creep hazards, `BED_MESH_CALIBRATE ADAPTIVE=0` guards, and PVA/Silk long idle-soak risks.

### Reproducible Software Simulation Benchmarks

*(All numbers below are software-simulated using official OrcaSlicer U1 kinematics & default `3.2 °C/s` hotend ramp rate; 100% reproducible via `npm run bench` and `npm test` — 10/10 unit & Node↔Python parity tests + 0-error Playwright Chromium UI verification pass.)*

| U1 Benchmark Fixture | Toolchanges | M109 Thermal Wait | Dead-Idle Hot | Simulated Time Saved | Fail-Closed Guard |
|---|---:|---:|---:|---:|---:|
| 4-Color Figurine (32L, PLA/Silk) | **95 → 64** (-31) | **1861.3s → 149.0s** | **31.2m → 3.1m** | **-32m 07s (-57.3%)** | **8/8 PASS (`ΔE=0.000000 mm`)** |
| Same `.3mf` Archive (Client-Side ZIP) | **95 → 64** (-31) | **1861.3s → 149.0s** | **31.2m → 3.1m** | **-32m 07s (-57.3%)** | **8/8 PASS (`ΔE=0.000000 mm`)** |
| PLA + PETG + PVA Support (36L) | **28 → 17** (-11) | **457.3s → 35.2s** | **12.5m → 2.8m** | **-9m 05s (-33.2%)** | **8/8 PASS (`ΔE=0.000000 mm`)** |
| Mixed Nozzle `0.4 + 0.6 mm` (20L, 4! applied) | **79 → 60** (-19) | **1960.7s → 210.5s** | **2.1m → 0.8m** | **-31m 22s (-61.3%)** | **8/8 PASS (4 nozzle-safe perms)** |
| 2-Tool Prime Tower (18L, L1–L8 tower locked) | **35 → 26** (-9) | **295.8s → 38.4s** | **0.1m → 0.1m** | **-6m 52s (-41.5%)** | **8/8 PASS (`ΔE=0.000000 mm`)** |
| 8-Min Community Verification Pair (12L, T0+T1) | **14 → 8** (-6) | **133.3s → 35.3s** | **0.4m → 0.4m** | **-3m 53s (-42.3%)** | **8/8 PASS (`ΔE=0.000000 mm`)** |

---

### Transparency & Call for 2–3 Physical U1 Hardware Testers (Before Dec 24!)

**Full honesty upfront:** We built and verified U1 SwapOpt strictly against Snapmaker's official upstream OrcaSlicer machine profiles (`Snapmaker U1 (0.4 nozzle).json`, `Snapmaker U1 (0.4+0.6 nozzle).json`, `fdm_U1.json`) using deterministic kinematics/thermal simulation, automated regression tests, and headless browser QA. **We do not currently have a physical Snapmaker U1 on our desk.**

Before submissions close on **December 24**, we would love **2–3 Snapmaker U1 owners** from the forum to help validate real-world behavior on physical U1 hardware! We prepared a tiny, safe **~8-minute two-tile PLA test pair** (`fixtures/u1_hardware_verify/`):
- `u1_verify_baseline.gcode` (stock 12-layer 2-tool print, T0 + T1, 26×26×2.4mm PLA tiles)
- `u1_verify_optimized.gcode` (SwapOpt output: 14→8 swaps, T2/T3 startup pruned, lookahead `M104` with `M109` fail-safe intact, `M104 S0 T1 A0` shutdown after Layer 6, `ΔE = 0.000000 mm`)

If you can run this quick pair (or run `python3 python/u1_swapopt.py` on one of your own multi-color slices — optionally passing it through `U1 Dry Run` first!) and reply below with:
1. Actual wall-clock time difference (baseline vs optimized),
2. Confirmation that `M104 S0 T1 A0` turns off the finished hotend cleanly on stock U1 firmware, and
3. Any heating-rate tuning feedback for Standard vs High-Flow U1 hotends,

we will credit every hardware tester in the repo README, calibrate our default U1 thermal constants to your measured Klipper logs, and publish the verified hardware results right here in the thread!

---

## Optional Showcase Follow-Up Reply (Recommended by Rule `#43732`)

*(Post as a single reply to your own main topic attaching `screenshots/02_thermal_timeline.png`, `screenshots/03_dock_slot_planner.png`, `screenshots/04_preflight_verifier.png`, and `screenshots/05_gcode_diff.png` showing the Before/After PVA early shutdown & PETG deep-sleep curves, 4! Spool Loading Checklist, Preflight Hazard Audit, and Snapmaker Orca post-processing hook setup.)*
