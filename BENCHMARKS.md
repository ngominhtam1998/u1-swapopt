# U1 SwapOpt — Reproducible Benchmark Results

All numbers below are generated deterministically by running the exact dual-engine suite (`npm run bench` & `python python/u1_swapopt.py`) against spec-accurate Snapmaker U1 G-code & `.3mf` fixtures modeled directly on upstream OrcaSlicer profiles:
- `resources/profiles/Snapmaker/machine/fdm_U1.json` (`500 mm/s`, `20,000 mm/s²`, `270×270×270.05 mm`)
- `resources/profiles/Snapmaker/machine/Snapmaker U1 (0.4 nozzle).json` (`machine_tool_change_time = 5s`, `M109` + `M400` + `T<n>` + `SM_PRINT_PREEXTRUDE_FILAMENT`)
- `resources/profiles/Snapmaker/machine/Snapmaker U1 (0.4+0.6 nozzle).json` (`nozzle_diameter = [0.4, 0.4, 0.6, 0.6]`)

---

## 1. Default Safe Profile (DP Safe + Startup Prune + Last-Use Shutdown + Lookahead + Deep Sleep)

| Benchmark Fixture | Layers | Used Tools | Toolchanges (Before → After) | M109 Wait (Before → After) | Dead-Idle Hot (Before → After) | Startup Calib | Simulated Print Time | Time Saved | Fail-Closed Guard (8 Checks) | Node ↔ Python Parity |
|---|---:|---|---|---|---|---|---|---|---:|---:|
| `bench_4color_figurine.gcode` | 32 | T0–T3 | **95 → 64** (-31) | **1861.3s → 149.0s** | **31.2m → 3.1m** | 192s → 192s | 56m 06s → 23m 59s | **-32m 07s (-57.3%)** | **8/8 PASS** (`ΔE=0.000000 mm`) | **100% Exact** |
| `bench_4color_sample.3mf` | 32 | T0–T3 | **95 → 64** (-31) | **1861.3s → 149.0s** | **31.2m → 3.1m** | 192s → 192s | 56m 06s → 23m 59s | **-32m 07s (-57.3%)** | **8/8 PASS** (`ΔE=0.000000 mm`) | **100% Exact** |
| `bench_pla_petg_support.gcode` | 36 | T0, T1, T2 | **28 → 17** (-11) | **457.3s → 35.2s** | **12.5m → 2.8m** | 192s → 144s | 27m 21s → 18m 16s | **-9m 05s (-33.2%)** | **8/8 PASS** (`ΔE=0.000000 mm`) | **100% Exact** |
| `bench_mixed_nozzle_04_06.gcode` | 20 | T0–T3 (0.4+0.6) | **79 → 60** (-19) | **1960.7s → 209.2s** | **2.1m → 0.8m** | 192s → 192s | 51m 12s → 19m 53s | **-31m 19s (-61.1%)** | **8/8 PASS** (`ΔE=0.000000 mm`) | **100% Exact** |
| `bench_2tool_prime_tower.gcode` | 18 | T0, T1 (L1–L8 tower locked) | **35 → 26** (-9) | **295.8s → 38.4s** | **0.1m → 0.1m** | 192s → 96s | 16m 33s → 9m 41s | **-6m 52s (-41.5%)** | **8/8 PASS** (`ΔE=0.000000 mm`) | **100% Exact** |
| `bench_hazard_preflight.gcode` | 6 | T0, T1 (PLA+ABS+OOB) | **11 → 6** (-5) | **130.4s → 56.3s** | **0.1m → 0.1m** | 192s → 96s | 8m 04s → 4m 41s | **-3m 23s (-42.0%)** | **8/8 PASS** + 5 Hazards Flagged | **100% Exact** |
| `u1_verify_baseline.gcode` *(Hardware Test Print)* | 12 | T0, T1 | **14 → 8** (-6) | **133.3s → 35.3s** | **0.4m → 0.4m** | 192s → 96s | 9m 11s → 5m 18s | **-3m 53s (-42.3%)** | **8/8 PASS** (`ΔE=0.000000 mm`) | **100% Exact** |

---

## 2. With Pass 2 (`--apply-slot-remap` — 4! Nozzle-Class-Safe Dock Optimization)

| Benchmark Fixture | Valid Nozzle-Class Perms Evaluated | Applied Mapping (`orig -> physical slot`) | Dock Travel (Before → After) | Extra Time Saved | Idle Heater Energy Saved | Extrusion Conservation |
|---|---:|---|---|---|---|---:|
| `bench_4color_figurine.gcode` | 24 (`4!`) | `T0→T3, T1→T2, T2→T1, T3→T0` | **47.80 m → 24.12 m** (`-23.68 m`) | **-33m 03s total (-58.9%)** | **-35.69 Wh** (`51.04 → 15.34 Wh`) | **`ΔE = 0.000000 mm`** |
| `bench_mixed_nozzle_04_06.gcode` | **4 (`2! × 2!`)** *(strictly locked!)* | `T0→T1, T1→T0` (`0.4mm`), `T2→T3, T3→T2` (`0.6mm`) | **32.91 m → 23.31 m** (`-9.60 m`) | **-31m 22s total (-61.3%)** | **-31.22 Wh** (`46.21 → 14.99 Wh`) | **`ΔE = 0.000000 mm`** |

---

## 3. Methodology Transparency & Hardware Validation Note

- **What is simulated vs physically measured:** All numbers in Tables 1 & 2 above are **software-simulated** using official Snapmaker U1 kinematics (`500 mm/s` max XY, `20,000 mm/s²` travel accel, `5,000 mm/s²` print accel, `350 mm/s` toolchange speed, `5.0 s` mechanical swap time from `fdm_U1.json` & `Snapmaker U1 (0.4 nozzle).json`) and default `3.2 °C/s` hotend ramp rate (`1.1 °C/s` passive cool rate). Real wall-clock savings on physical U1 hardware depend on each user's actual hotend heating curve (Standard vs High-Flow), ambient temperature, and standby delta.
- **Safety guarantee:** U1 SwapOpt **never deletes blocking `M109` safety waits** — it schedules lookahead `M104` commands ahead of the swap so `M109` returns immediately (`~0s`) when preheating succeeded, while remaining a 100% hardware-enforced cold-extrusion guard if ambient conditions slow heating.
- **Physical Hardware Verification Package:** `fixtures/u1_hardware_verify/` includes an 8-minute dual-file benchmark (`u1_verify_baseline.gcode` vs `u1_verify_optimized.gcode`, two 26×26×2.4mm PLA tiles on `T0`/`T1`) specifically prepared for Snapmaker U1 owners to measure real wall-clock savings and Klipper thermal traces on physical U1 machines.
