# Snapmaker U1 Innovation Fund Phase 2 — Live Category 114 Gap Analysis

**Audit Date:** December 9, 2026  
**Source Data:** Live JSON dump of `forum.snapmaker.com/c/projects-tips-mods/innovation-fund-phase-2-project-submission/114.json` (89 topics total = 1 rules sticky `#43732` + 88 project submissions) + Phase 1 Winners (`#43667`) + Official OrcaSlicer upstream profiles (`Snapmaker U1 (0.4 nozzle).json`, `Snapmaker U1 (0.4+0.6 nozzle).json`, `fdm_U1.json`).

---

## 1. Phase 1 Winners Summary (20 Winners from 67 Entries, Oct 2026)

Top Tier-1 ($5,000 U1 Pioneer) winners set the bar for what Snapmaker's Technical Committee (80% score weight) rewards:
1. **Full Multi-Nozzle Printing** (*LixNix*) — deep slicer/toolhead control across mixed nozzles
2. **multiACE** (*decay71*) — 16-slot ACE Pro/ACE 2 expansion for U1
3. **Paxx12 Snapmaker U1 Extended Firmware** (*paxx12*) — SSH, camera, touchscreen & debugging

**Key takeaway from Rule #43732 Scoring Rubric (`80% Technical Committee + 20% Community Vote`):**
- *Project Innovation* + *Technical Depth & Explainability* (reaching deep into U1's Klipper/OrcaSlicer stack with empirical data & regression tests) + *Project Completeness* (working end-to-end tool with docs & tests) + *U1 Ecosystem Contribution* (reusable by every U1 owner on day 1).

---

## 2. Complete Taxonomy of All 88 Existing Phase 2 Submissions (Category 114)

| Cluster | Count | Existing Submissions (Topic IDs) | What They Cover |
|---|---:|---|---|
| **Hardware Mods, Enclosures, Heaters, Cutters, MMUs** | 29 | BridgeBox (#43851), mUlt1ACE+ (#43825), BoxTurtle (#43845), U1 Filament Cutter (#44592), Chamber Heater (#44506), AirGuard 300 (#44722), SnapHeater (#44716), DragonBreath (#44352), Layer Intervalometer (#44766), U1 Audio (#44510), Skylake Lighting (#44579), U1 DryDock (#44191), FlexPath (#44343), etc. | Physical add-ons, AMS/ACE bridges, chamber heaters, lighting, assistive/cosplay prints |
| **Spool / Inventory / Farm / Cost Dashboards** | 16 | SpoolEase (#44768), U1 Spool Tracker (#44590), U1LAB Spools (#44751), SpoolKid (#44401), Print Companion (#44654), Print Cost & Profit (#43827), MakerStride (#43994), MakerVault (#44153), SnapCon (#44512), Moontop (#44347), hanye (#43823), Printventory (#43831), Manyfold (#44211), Maker Connect (#44527), U1 Shift Card (#44583), PaxxMaker (#43909) | Filament tracking, RFID/NFC, Moonraker farm monitoring, cost calculation |
| **3D Modeling / Painting / Relief Generators** | 12 | Kromacut (#43848), Surface Studio (#44406), Canvas Studio (#44251), ChromaMatter (#44059), Paint2Print (#44507), Melt3D (#43971), BrokkrSculpt (#43855), Layered Relief (#43999), SimpCADX (#44601), ReplixGrid (#43990), OpenSCAD Viewer (#44156), Rainbow Spectrum (#44279) | Creating or painting multi-color 3D models before slicing |
| **3MF Converters & Pre-Slice Plate Planners** | 6 | Any2u1 (#44543), Any2orca (#43858), Meshory (#44190), U1 Palette Fit (#44138), Fourload (#44247), SliceGate (#44000) | Converting third-party 3MFs to U1, color matching to spools, splitting >4-color plates, checking mesh geometry |
| **Read-Only G-Code Analyzers / Diagnostics / Firmware Patches** | 8 | U1 Dry Run (#43986), U1 Purge Ledger (#44126), U1 Doctor (#44124), U1 Guardian (#44563), U1 Twin (#44609), U1 Fix Pack (#44036), U1skew (#44673), 30 Bug Fixes for Snapmaker Orca (#44464) | Simulating firmware stops, *measuring* prime-tower cost read-only, decoding Moonraker errors, XY skew |
| **Slicers / Screen / Scanning / Misc** | 17 | FreedomSlicer (#44656), OrcaXR (#44699), LEMYO U1 (#44683), Snap Studio (#43847), U1 Scan Studio (#44474), SnapScreen (#44402), 233 Firmware (#44641), U1LAB Screen Languages (#44745), Slicer Cleaner (#44077), Slice-time Displacement Maps (#44285), etc. | Slicer UI forks, touchscreens, camera scanning, laser/provenance tools |

---

## 3. The #1 Unserved Gap Confirmed Across All 88 Submissions

**ZERO (0) submissions in Innovation Fund Phase 2 provide a Snapmaker U1 Post-Slice Multi-Toolhead G-Code Optimizer** (thermal scheduling + DP layer tool-order minimization + 4! dock-geometry remapping + unused startup pruning + fail-closed conservation verification).

Specifically, **U1 SwapOpt** cleanly complements (with zero overlap) the strongest existing software tools:
- **U1 Purge Ledger (#44126)** *measures* prime tower cost (read-only) → **U1 SwapOpt** *optimizes and rewrites* the sliced G-code!
- **U1 Dry Run (#43986)** *simulates* sliced G-code on `u1-klipper` (read-only) → **U1 SwapOpt** produces verified optimized `.gcode` ready to dry-run or print!
- **U1 Palette Fit (#44138)** & **Fourload (#44247)** plan spools & plates *before slicing* → **U1 SwapOpt** optimizes thermal schedules, layer-boundary toolchanges, and dock geometry *after slicing* (both in browser and automatically via OrcaSlicer's post-processing hook)!

---

## 4. Documented U1 User Pain Points Directly Solved by U1 SwapOpt

1. **Forum #42246 (*"How to turn off completely finished extruders while keeping others on standby in Snapmaker Orca?"*)**
   - User `metec`: Multi-material prints use 3–4 toolheads in hour 1, then leave finished nozzles baking at 175°C standby for the remaining 25 hours!
   - User `CrazyIvan`: *"This sounds like a job for a post-processor to me. The problem trying to build this into the toolchange script is predicting whether the toolhead being swapped out will be needed again."*
   - **Solved by U1 SwapOpt Pass 4:** Future-horizon scan emits `M104 S0 T<n> A0` (exact U1 firmware syntax from `Snapmaker U1 (0.4 nozzle).json`) the instant tool `T<n>` finishes its final extrusion.
2. **Official `Snapmaker U1 (0.4 nozzle).json` Blocking `M109` Stalls & Forum #43586 (*Bambu Preheat Bridge*)**
   - Stock `change_filament_gcode` runs `M109 S<temp> T<next>` immediately before `M400` and `T<next>`, stalling 20–30s per swap whenever standby cooling is enabled.
   - **Solved by U1 SwapOpt Pass 5:** CoreXY trapezoidal kinematics simulator schedules non-blocking `M104 S<temp> T<next>` `leadSec` ahead of each swap (within a PSU concurrent-heater budget) while **preserving `M109` as a 0-second fail-safe thermal floor** — zero cold-extrusion risk, zero firmware mods required!
3. **Suboptimal Per-Layer Tool Ordering & Rear-Dock Travel Overhead**
   - Fixed `[T0, T1, T2, T3]` layer ordering triggers avoidable layer-boundary toolchanges and unnecessary cross-gantry dock travel.
   - **Solved by U1 SwapOpt Passes 1 & 2:** Exact layered shortest-path DP eliminates avoidable boundary swaps (strictly locking Layer 0, prime towers, and overlapping supports in `safe` mode), while exhaustive `4!` dock-geometry optimization partitions strictly by `(nozzle_diameter, nozzle_volume_type)` so official `0.4 + 0.6 mm` mixed-nozzle U1 setups are 100% protected.
4. **Stock `machine_start_gcode` Calibrating All 4 Toolheads on 2-Tool Prints**
   - `Snapmaker U1 (0.4 nozzle).json` line 100 runs `SM_PRINT_AUTO_FEED` & `SM_PRINT_FLOW_CALIBRATE` for `EXTRUDER=0..3` unconditionally.
   - **Solved by U1 SwapOpt Pass 3:** Safely comments out preheat/auto-feed/flow-calibrate commands for completely unused toolheads while preserving `M104 S0 T<n> A0`.
