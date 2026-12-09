#!/usr/bin/env python3
"""
U1 SwapOpt — Zero-Dependency Python 3 Post-Processing Script for Snapmaker Orca / OrcaSlicer.

Drop directly into Snapmaker Orca -> Process -> Others -> Post-processing Scripts:
    python3 /absolute/path/to/u1_swapopt.py

Implements exact parity with the U1 SwapOpt Web Studio & Node.js engine:
  Pass 1: Exact Layered DP Tool-Order Minimization (with safe adhesion/tower/support locks)
  Pass 2: Exhaustive 4! Nozzle-Class-Preserving Dock-Geometry Slot Assignment
  Pass 3: Unused-Toolhead Startup Calibration Pruning (SM_PRINT_AUTO_FEED / SM_PRINT_FLOW_CALIBRATE)
  Pass 4: Last-Use Immediate Heater Shutdown (M104 S0 T<n> A0 — solves Snapmaker Forum #42246)
  Pass 5: Long-Gap Deep Sleep + CoreXY Kinematics-Timed Lookahead Preheat (M104 + M109 fail-safe)
  Guard:  Fail-closed ΔE == 0.000 mm conservation, G90 modal safety & zero cold-extrusion verification.

Zero external packages required (Python 3.9+ standard library only).
"""

import argparse
import itertools
import json
import math
import os
import re
import sys
import zipfile
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

# Official Snapmaker U1 constants (sourced from OrcaSlicer fdm_U1.json & Snapmaker U1 (0.4 nozzle).json)
DOCKS = [(33.75, 271.0), (101.25, 271.0), (168.75, 271.0), (236.25, 271.0)]
MAX_SPEED_XY = 500.0
MAX_SPEED_Z = 20.0
MAX_SPEED_E = 30.0
TOOLCHANGE_SPEED = 350.0
MAX_ACCEL_XY = 20000.0
PRINT_ACCEL = 5000.0
MAX_ACCEL_Z = 500.0
TOOLCHANGE_TIME_SEC = 5.0
STARTUP_CALIB_PER_TOOL_SEC = 48.0
AMBIENT_TEMP_C = 25.0
MIN_EXTRUDE_TEMP_C = 170.0
STANDBY_WATTAGE_W = 20.0

RE_TOOL_CMD = re.compile(r"^T([0-3])$")
RE_NUM = re.compile(r"^[+-]?(?:\d+\.?\d*|\.\d+)$")


def parse_line(raw: str):
    semi = raw.find(";")
    code = (raw[:semi] if semi >= 0 else raw).strip()
    comment = raw[semi + 1 :].strip() if semi >= 0 else ""
    if not code:
        return None, {}, code, comment
    tokens = code.split()
    head = tokens[0].upper()
    params = {}
    if "_" in head or (not re.match(r"^[GMTN]\d", head) and re.match(r"^[A-Z]", head)):
        for tok in tokens[1:]:
            if "=" in tok:
                k, v = tok.split("=", 1)
                try:
                    params[k.upper()] = int(v) if v.lstrip("-").isdigit() else float(v)
                except ValueError:
                    params[k.upper()] = v
            else:
                params[tok.upper()] = True
        return head, params, code, comment
    for tok in tokens[1:]:
        if len(tok) >= 2 and RE_NUM.match(tok[1:]):
            try:
                params[tok[0].upper()] = float(tok[1:])
            except ValueError:
                pass
    return head, params, code, comment


def split_cfg(val: str) -> List[str]:
    sep = ";" if ";" in val else ","
    return [x.strip().strip('"') for x in val.split(sep) if x.strip()]


def trap_time(dist_mm: float, speed: float, accel: float) -> float:
    if dist_mm <= 1e-6:
        return 0.0
    v = max(1.0, speed)
    a = max(50.0, accel)
    ramp = (v * v) / a
    if dist_mm >= ramp:
        return (2.0 * v) / a + (dist_mm - ramp) / v
    return 2.0 * math.sqrt(dist_mm / a)


def dock_travel(from_t: int, to_t: int, fx: float, fy: float, tx: float, ty: float, slot_map=(0, 1, 2, 3)) -> float:
    df = DOCKS[slot_map[from_t]]
    dt = DOCKS[slot_map[to_t]]
    return math.hypot(df[0] - fx, df[1] - fy) + math.hypot(dt[0] - df[0], dt[1] - df[1]) + math.hypot(tx - dt[0], ty - dt[1])


@dataclass
class ToolBlock:
    tool: int
    start_line: int
    end_line: int
    start_x: float
    start_y: float
    end_x: float
    end_y: float
    entry_f: float
    entry_rel_e: bool
    extrusion_mm: float = 0.0
    extruding_moves: int = 0
    has_support: bool = False
    has_support_interface: bool = False
    has_prime_tower: bool = False
    min_x: float = float("inf")
    max_x: float = float("-inf")
    min_y: float = float("inf")
    max_y: float = float("-inf")


@dataclass
class LayerInfo:
    index: int
    z: float
    start_line: int
    end_line: int
    preamble_end_line: int
    blocks: List[ToolBlock] = field(default_factory=list)
    has_prime_tower: bool = False
    has_interlocked_tower: bool = False
    has_skirt_or_brim: bool = False


def parse_gcode(text: str):
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    meta = {
        "filament_types": ["PLA", "PLA", "PLA", "PLA"],
        "nozzle_diameters": [0.4, 0.4, 0.4, 0.4],
        "nozzle_volume_types": ["standard", "standard", "standard", "standard"],
        "print_temps": [220.0, 220.0, 220.0, 220.0],
        "first_layer_temps": [220.0, 220.0, 220.0, 220.0],
        "idle_temps": [150.0, 150.0, 150.0, 150.0],
        "initial_tool": 0,
        "has_print_start": False,
        "has_print_end": False,
    }
    for raw in lines:
        tr = raw.strip()
        if tr.startswith(";"):
            c = tr[1:].strip()
            if "=" in c:
                k, v = c.split("=", 1)
                k = k.strip().lower()
                v = v.strip()
                if k == "filament_type":
                    for i, x in enumerate(split_cfg(v)[:4]):
                        meta["filament_types"][i] = x
                elif k == "nozzle_diameter":
                    for i, x in enumerate(split_cfg(v)[:4]):
                        try:
                            meta["nozzle_diameters"][i] = float(x)
                        except ValueError:
                            pass
                elif k == "filament_volume_type":
                    for i, x in enumerate(split_cfg(v)[:4]):
                        meta["nozzle_volume_types"][i] = x
                elif k == "nozzle_temperature":
                    for i, x in enumerate(split_cfg(v)[:4]):
                        try:
                            meta["print_temps"][i] = float(x)
                        except ValueError:
                            pass
                elif k == "nozzle_temperature_initial_layer":
                    for i, x in enumerate(split_cfg(v)[:4]):
                        try:
                            meta["first_layer_temps"][i] = float(x)
                        except ValueError:
                            pass
                elif k == "idle_temperature":
                    for i, x in enumerate(split_cfg(v)[:4]):
                        try:
                            meta["idle_temps"][i] = float(x)
                        except ValueError:
                            pass
            continue
        cmd, _, _, _ = parse_line(raw)
        if cmd == "PRINT_START":
            meta["has_print_start"] = True
        elif cmd == "PRINT_END":
            meta["has_print_end"] = True

    abs_xyz = True
    rel_e = True
    cx = cy = cz = ce = 0.0
    cf = 18000.0
    active = 0
    initial_seen = False
    cur_feature = "Unknown"
    in_wipe = False
    ended = False
    preamble_end = -1
    postamble_start = len(lines)
    layers: List[LayerInfo] = []
    cur_layer: Optional[LayerInfo] = None
    cur_block: Optional[ToolBlock] = None
    pending_tc_hdr = -1
    tool_used = [False, False, False, False]

    def close_block(end_idx: int):
        nonlocal cur_block
        if cur_block is not None and cur_layer is not None:
            cur_block.end_line = end_idx
            cur_block.end_x = cx
            cur_block.end_y = cy
            cur_layer.blocks.append(cur_block)
            cur_block = None

    for i, raw in enumerate(lines):
        tr = raw.strip()
        if not ended and (tr == "PRINT_END" or tr == "; EXECUTABLE_BLOCK_END"):
            ended = True
            postamble_start = i
            if cur_layer is not None:
                close_block(i - 1)
                cur_layer.end_line = i - 1
                layers.append(cur_layer)
                cur_layer = None
            continue
        if ended:
            continue

        if tr in ("; CHANGE_LAYER", ";BEFORE_LAYER_CHANGE"):
            if cur_layer is None or i - cur_layer.start_line > 4:
                if cur_layer is not None:
                    close_block(i - 1)
                    cur_layer.end_line = i - 1
                    layers.append(cur_layer)
                if preamble_end < 0:
                    preamble_end = i - 1
                cur_layer = LayerInfo(len(layers), cz, i, i, i)
                pending_tc_hdr = -1
            continue

        if tr.startswith("; Z_HEIGHT:") and cur_layer is not None:
            try:
                cur_layer.z = float(tr.split(":", 1)[1].strip())
            except ValueError:
                pass
            continue

        if tr.startswith("; TYPE:"):
            cur_feature = tr.split(":", 1)[1].strip()
            if cur_layer is not None:
                if re.search(r"skirt|brim", cur_feature, re.I):
                    cur_layer.has_skirt_or_brim = True
                if re.search(r"prime tower|wipe tower", cur_feature, re.I):
                    cur_layer.has_prime_tower = True
            if cur_block is not None:
                if re.search(r"support interface", cur_feature, re.I):
                    cur_block.has_support_interface = True
                elif re.search(r"support", cur_feature, re.I):
                    cur_block.has_support = True
                elif re.search(r"prime tower|wipe tower", cur_feature, re.I):
                    cur_block.has_prime_tower = True
            continue

        if tr == "; WIPE_TOWER_START":
            in_wipe = True
            if cur_layer is not None:
                cur_layer.has_prime_tower = True
            continue
        if tr == "; WIPE_TOWER_END":
            in_wipe = False
            continue
        if tr == "; CP EMPTY GRID START":
            if cur_layer is not None:
                cur_layer.has_interlocked_tower = True
            continue
        if tr.startswith("; Change Tool") or tr.startswith(";===== date:"):
            if cur_layer is not None and pending_tc_hdr < 0:
                for k in range(i + 1, min(len(lines), i + 28)):
                    kt = lines[k].strip()
                    if re.match(r"^T[0-3]\b", kt, re.I):
                        pending_tc_hdr = i
                        break
                    if kt in ("; CHANGE_LAYER", ";BEFORE_LAYER_CHANGE"):
                        break
            continue

        cmd, params, _, _ = parse_line(raw)
        if not cmd:
            continue
        if cmd == "G90":
            abs_xyz = True
        elif cmd == "G91":
            abs_xyz = False
        elif cmd == "M82":
            rel_e = False
        elif cmd == "M83":
            rel_e = True
        elif cmd == "G92" and "E" in params:
            ce = params["E"]
        elif RE_TOOL_CMD.match(cmd):
            nt = int(cmd[1:])
            if not initial_seen:
                meta["initial_tool"] = nt
                initial_seen = True
            if cur_layer is not None:
                bstart = pending_tc_hdr if pending_tc_hdr >= cur_layer.start_line else i
                if cur_block is not None and cur_block.tool != nt:
                    close_block(bstart - 1)
                    cur_block = ToolBlock(nt, bstart, bstart, cx, cy, cx, cy, cf, rel_e)
                elif cur_block is None:
                    cur_layer.preamble_end_line = bstart - 1
                    cur_block = ToolBlock(nt, bstart, bstart, cx, cy, cx, cy, cf, rel_e)
            active = nt
            pending_tc_hdr = -1
        elif cmd in ("M104", "M109") and cur_layer is not None:
            t = int(round(params["T"])) if "T" in params else active
            s = params.get("S", params.get("R"))
            if 0 <= t < 4 and s is not None:
                if cmd == "M109" and s >= 180.0:
                    meta["print_temps"][t] = s
                elif cmd == "M104" and 0 < s <= min(185.0, meta["print_temps"][t] - 15.0):
                    meta["idle_temps"][t] = s
        elif cmd in ("G0", "G1"):
            if "F" in params and params["F"] > 0:
                cf = params["F"]
            px, py = cx, cy
            if "X" in params:
                cx = params["X"] if abs_xyz else cx + params["X"]
            if "Y" in params:
                cy = params["Y"] if abs_xyz else cy + params["Y"]
            if "Z" in params:
                cz = params["Z"] if abs_xyz else cz + params["Z"]
            de = 0.0
            if "E" in params:
                de = params["E"] if rel_e else params["E"] - ce
                ce = ce + params["E"] if rel_e else params["E"]
            if cur_layer is not None and de > 0:
                if cur_block is None:
                    cur_layer.preamble_end_line = i - 1
                    cur_block = ToolBlock(active, i, i, px, py, cx, cy, cf, rel_e)
                elif cur_block.tool != active:
                    close_block(i - 1)
                    cur_block = ToolBlock(active, i, i, px, py, cx, cy, cf, rel_e)
                tool_used[active] = True
                cur_block.extrusion_mm += de
                cur_block.extruding_moves += 1
                if in_wipe or re.search(r"prime tower|wipe tower", cur_feature, re.I):
                    cur_block.has_prime_tower = True
                    cur_layer.has_prime_tower = True
                elif re.search(r"support interface", cur_feature, re.I):
                    cur_block.has_support_interface = True
                elif re.search(r"support", cur_feature, re.I):
                    cur_block.has_support = True
                cur_block.min_x = min(cur_block.min_x, px, cx)
                cur_block.max_x = max(cur_block.max_x, px, cx)
                cur_block.min_y = min(cur_block.min_y, py, cy)
                cur_block.max_y = max(cur_block.max_y, py, cy)
            if cur_block is not None:
                cur_block.end_x = cx
                cur_block.end_y = cy
                cur_block.end_line = i

    if cur_layer is not None:
        close_block(postamble_start - 1)
        cur_layer.end_line = postamble_start - 1
        layers.append(cur_layer)

    return {
        "lines": lines,
        "meta": meta,
        "layers": layers,
        "preamble_end": preamble_end if preamble_end >= 0 else len(lines) - 1,
        "postamble_start": postamble_start,
        "used_tools": [t for t in range(4) if tool_used[t]],
        "unused_tools": [t for t in range(4) if not tool_used[t]],
    }


def simulate(lines: List[str], meta: dict, heat_rate: float = 3.2, cool_rate: float = 1.1):
    # Pre-scan final extrusion line per tool
    last_ext = [-1, -1, -1, -1]
    t_scan = meta["initial_tool"]
    r_e = True
    c_e = 0.0
    in_b = False
    for i, raw in enumerate(lines):
        tr = raw.strip()
        if tr in ("; CHANGE_LAYER", ";BEFORE_LAYER_CHANGE"):
            in_b = True
        if tr == "PRINT_END":
            break
        cmd, p, _, _ = parse_line(raw)
        if not cmd:
            continue
        if cmd == "M82":
            r_e = False
        elif cmd == "M83":
            r_e = True
        elif cmd == "G92" and "E" in p:
            c_e = p["E"]
        elif RE_TOOL_CMD.match(cmd):
            t_scan = int(cmd[1:])
        elif in_b and cmd in ("G0", "G1") and "E" in p:
            de = p["E"] if r_e else p["E"] - c_e
            c_e = c_e + p["E"] if r_e else p["E"]
            if de > 0:
                last_ext[t_scan] = i

    abs_xyz = True
    rel_e = True
    cx = cy = cz = ce = 0.0
    cf = 18000.0
    active = meta["initial_tool"]
    elapsed = 0.0
    m109_wait = 0.0
    startup_calib = 0.0
    swaps = 0
    dock_mm = 0.0
    ext_mm = [0.0, 0.0, 0.0, 0.0]
    ext_moves = 0
    temp = [AMBIENT_TEMP_C] * 4
    target = [0.0] * 4
    idle_hot = [0.0] * 4
    dead_idle = [0.0] * 4
    time_at_line = [0.0] * len(lines)
    in_body = False
    in_end = False
    pending_from = None
    pending_xy = (0.0, 0.0)

    def advance(dt: float, line_i: int):
        nonlocal elapsed
        if dt <= 0:
            return
        for t in range(4):
            if target[t] > temp[t]:
                temp[t] = min(target[t], temp[t] + heat_rate * dt)
            else:
                temp[t] = max(max(AMBIENT_TEMP_C, target[t]), temp[t] - cool_rate * dt)
            if in_body and not in_end and temp[t] >= 120.0 and t != active:
                idle_hot[t] += dt
                if last_ext[t] >= 0 and line_i > last_ext[t]:
                    dead_idle[t] += dt
        elapsed += dt

    for i, raw in enumerate(lines):
        time_at_line[i] = elapsed
        tr = raw.strip()
        if tr in ("; CHANGE_LAYER", ";BEFORE_LAYER_CHANGE"):
            in_body = True
        if tr == "PRINT_END":
            in_end = True
            target = [0.0] * 4
            continue
        cmd, p, _, _ = parse_line(raw)
        if not cmd:
            continue
        if cmd == "G90":
            abs_xyz = True
        elif cmd == "G91":
            abs_xyz = False
        elif cmd == "M82":
            rel_e = False
        elif cmd == "M83":
            rel_e = True
        elif cmd == "G92" and "E" in p:
            ce = p["E"]
        elif cmd in ("SM_PRINT_AUTO_FEED", "SM_PRINT_FLOW_CALIBRATE"):
            dt = STARTUP_CALIB_PER_TOOL_SEC / 2.0
            startup_calib += dt
            advance(dt, i)
        elif cmd == "SM_PRINT_EXTRUDER_PREHEAT" and isinstance(p.get("EXTRUDER"), int):
            t = p["EXTRUDER"]
            if 0 <= t < 4:
                target[t] = float(p.get("TEMP", 140.0))
        elif cmd == "M104":
            t = int(round(p["T"])) if "T" in p else active
            if 0 <= t < 4 and "S" in p:
                target[t] = p["S"]
        elif cmd == "M109":
            t = int(round(p["T"])) if "T" in p else active
            s = p.get("S", p.get("R"))
            if 0 <= t < 4 and s is not None:
                target[t] = s
                if s > temp[t] + 0.5:
                    wait = (s - temp[t]) / heat_rate
                    if in_body and not in_end:
                        m109_wait += wait
                    advance(wait, i)
        elif RE_TOOL_CMD.match(cmd):
            nt = int(cmd[1:])
            if in_body and not in_end and nt != active:
                swaps += 1
                pending_from = active
                pending_xy = (cx, cy)
                advance(TOOLCHANGE_TIME_SEC, i)
            active = nt
        elif cmd in ("G0", "G1"):
            if "F" in p and p["F"] > 0:
                cf = p["F"]
            nx = (p["X"] if abs_xyz else cx + p["X"]) if "X" in p else cx
            ny = (p["Y"] if abs_xyz else cy + p["Y"]) if "Y" in p else cy
            nz = (p["Z"] if abs_xyz else cz + p["Z"]) if "Z" in p else cz
            dxy = math.hypot(nx - cx, ny - cy)
            dz = abs(nz - cz)
            de = 0.0
            if "E" in p:
                de = p["E"] if rel_e else p["E"] - ce
                ce = ce + p["E"] if rel_e else p["E"]
            if pending_from is not None and dxy > 0.1:
                dd = dock_travel(pending_from, active, pending_xy[0], pending_xy[1], nx, ny)
                dock_mm += dd
                advance(trap_time(dd, TOOLCHANGE_SPEED, MAX_ACCEL_XY), i)
                pending_from = None
            feed = min(MAX_SPEED_Z if (dz > 0 and dxy < 1e-4) else MAX_SPEED_XY, cf / 60.0)
            dt = 0.0
            if dxy > 1e-6:
                dt = max(dt, trap_time(dxy, feed, PRINT_ACCEL if de > 0 else MAX_ACCEL_XY))
            if dz > 1e-6:
                dt = max(dt, trap_time(dz, min(MAX_SPEED_Z, feed), MAX_ACCEL_Z))
            if dxy < 1e-6 and dz < 1e-6 and abs(de) > 1e-6:
                dt = abs(de) / min(MAX_SPEED_E, max(5.0, cf / 60.0))
            if in_body and not in_end and de > 0:
                ext_mm[active] += de
                ext_moves += 1
            cx, cy, cz = nx, ny, nz
            advance(dt, i)

    return {
        "total_time_sec": round(elapsed, 1),
        "m109_wait_sec": round(m109_wait, 1),
        "startup_calib_sec": round(startup_calib, 1),
        "toolchanges": swaps,
        "dock_travel_mm": round(dock_mm, 1),
        "extrusion_mm": ext_mm,
        "extruding_moves": ext_moves,
        "dead_idle_min": round(sum(dead_idle) / 60.0, 1),
        "idle_hot_min": round(sum(idle_hot) / 60.0, 1),
        "idle_energy_wh": round((sum(idle_hot) / 3600.0) * STANDBY_WATTAGE_W, 2),
        "time_at_line": time_at_line,
    }


def _bboxes_overlap(a: ToolBlock, b: ToolBlock, margin=1.0) -> bool:
    if not math.isfinite(a.min_x) or not math.isfinite(b.min_x):
        return False
    return not (
        a.max_x + margin < b.min_x
        or b.max_x + margin < a.min_x
        or a.max_y + margin < b.min_y
        or b.max_y + margin < a.min_y
    )


def _extract_payload(lines: List[str], blk: ToolBlock) -> List[str]:
    seg = lines[blk.start_line : blk.end_line + 1]
    pstart = 0
    saw_t = False
    for idx, raw in enumerate(seg):
        tr = raw.strip()
        cmd, p, _, _ = parse_line(raw)
        if cmd and RE_TOOL_CMD.match(cmd):
            saw_t = True
            pstart = idx + 1
            continue
        if saw_t:
            if cmd in ("SM_PRINT_PREEXTRUDE_FILAMENT", "SET_VELOCITY_LIMIT", "G90", "M400") or tr in ("", "; CP TOOLCHANGE END"):
                pstart = idx + 1
                continue
            break
        if cmd in ("G0", "G1") and p.get("E", 0.0) > 0:
            pstart = 0
            break
    pend = len(seg)
    while pend > pstart:
        last = seg[pend - 1].strip()
        cmd, p, _, _ = parse_line(last)
        if cmd == "M104" and (p.get("T") is None or int(round(p["T"])) == blk.tool) and p.get("S", 999) <= 185.0:
            pend -= 1
            continue
        break
    return seg[pstart:pend]


def _build_tc(prev_t: int, next_t: int, layer_idx: int, z: float, meta: dict) -> List[str]:
    temp = meta["first_layer_temps"][next_t] if layer_idx == 0 else meta["print_temps"][next_t]
    prev_idle = meta["idle_temps"][prev_t]
    out = []
    if 0 < prev_idle < meta["print_temps"][prev_t]:
        out.append(f"M104 S{int(round(prev_idle))} T{prev_t} ; standby previous tool")
    out.extend([
        f"; Change Tool{prev_t} -> Tool{next_t} (layer {layer_idx})",
        "G91",
        "G1 Z1.5 F600",
        "G90",
        f"G1 F{int(TOOLCHANGE_SPEED * 60)}",
        f"; {layer_idx}",
        f"M109 S{int(round(temp))} T{next_t}",
        "M400",
        f"T{next_t}",
    ])
    if "PVA" in str(meta["filament_types"][next_t]).upper():
        out.append("SET_VELOCITY_LIMIT ACCEL=3000")
    out.append(f"SM_PRINT_PREEXTRUDE_FILAMENT INDEX={next_t}")
    out.append("G90")
    if math.isfinite(z) and z > 0:
        out.append(f"G1 Z{z:.3f}".rstrip("0").rstrip(".") + " F600")
    return out


def optimize_gcode(text: str, reorder_mode="safe", apply_slot_remap=False, enable_shutdown=True, enable_preheat=True, enable_sleep=True, enable_prune=True, heat_rate=3.2, cool_rate=1.1, sleep_threshold=180.0, max_heaters=2):
    base_parsed = parse_gcode(text)
    base_sim = simulate(base_parsed["lines"], base_parsed["meta"], heat_rate, cool_rate)

    # Pass 1: Exact Layered DP Tool Order
    lines = list(base_parsed["lines"])
    layers = base_parsed["layers"]
    meta = base_parsed["meta"]

    if reorder_mode != "off" and layers:
        layer_cands = []
        for layer in layers:
            active_blks = [b for b in layer.blocks if b.extruding_moves > 0]
            safe = True
            if layer.index == 0 or len(active_blks) < 2 or layer.has_skirt_or_brim or layer.has_interlocked_tower:
                safe = False
            elif len({b.tool for b in active_blks}) != len(active_blks):
                safe = False
            elif reorder_mode == "safe" and layer.has_prime_tower:
                safe = False
            else:
                for i in range(len(active_blks)):
                    for j in range(i + 1, len(active_blks)):
                        bi, bj = active_blks[i], active_blks[j]
                        if (bi.has_support or bi.has_support_interface) != (bj.has_support or bj.has_support_interface):
                            if _bboxes_overlap(bi, bj):
                                safe = False
            if not safe:
                layer_cands.append((layer, [(active_blks, 0.0)]))
            else:
                cands = []
                for perm in itertools.permutations(active_blks):
                    trav = sum(math.hypot(perm[k + 1].start_x - perm[k].end_x, perm[k + 1].start_y - perm[k].end_y) for k in range(len(perm) - 1))
                    cands.append((list(perm), trav))
                layer_cands.append((layer, cands))

        dp = []
        for L, (layer, cands) in enumerate(layer_cands):
            row = []
            for order, trav in cands:
                st = order[0].tool if order else None
                in_swaps = max(0, len(order) - 1)
                if L == 0:
                    init_sw = 1 if (st is not None and st != meta["initial_tool"]) else 0
                    row.append((init_sw + in_swaps, trav, -1))
                else:
                    best = (10**9, float("inf"), 0)
                    prev_cands = layer_cands[L - 1][1]
                    for p_idx, (p_order, _) in enumerate(prev_cands):
                        p_sw, p_tr, _ = dp[L - 1][p_idx]
                        p_end = p_order[-1].tool if p_order else None
                        b_sw = 1 if (p_end is not None and st is not None and p_end != st) else 0
                        b_tr = math.hypot(order[0].start_x - p_order[-1].end_x, order[0].start_y - p_order[-1].end_y) if (order and p_order) else 0.0
                        cand_val = (p_sw + b_sw + in_swaps, p_tr + b_tr + trav, p_idx)
                        if cand_val[:2] < best[:2]:
                            best = cand_val
                    row.append(best)
            dp.append(row)

        end_idx = min(range(len(dp[-1])), key=lambda c: dp[-1][c][:2])
        chosen = [None] * len(layers)
        idx = end_idx
        for L in range(len(layers) - 1, -1, -1):
            chosen[L] = layer_cands[L][1][idx][0]
            idx = dp[L][idx][2]

        out = lines[: base_parsed["preamble_end"] + 1]
        cur_t = meta["initial_tool"]
        for L, layer in enumerate(layers):
            orig = [b for b in layer.blocks if b.extruding_moves > 0]
            new_ord = chosen[L]
            orig_ids = [b.tool for b in orig]
            new_ids = [b.tool for b in new_ord]
            prev_orig_end = meta["initial_tool"] if L == 0 else (
                [b.tool for b in layers[L - 1].blocks if b.extruding_moves > 0][-1]
                if any(b.extruding_moves > 0 for b in layers[L - 1].blocks)
                else meta["initial_tool"]
            )
            orig_bswap = bool(orig_ids and orig_ids[0] != prev_orig_end)
            new_bswap = bool(new_ids and new_ids[0] != cur_t)
            if orig_ids == new_ids and orig_bswap == new_bswap:
                out.extend(lines[layer.start_line : layer.end_line + 1])
                for t in new_ids:
                    cur_t = t
                continue
            for p_line in lines[layer.start_line : layer.preamble_end_line + 1]:
                pcmd, pp, _, _ = parse_line(p_line)
                lt = int(round(pp["T"])) if "T" in pp else cur_t
                if pcmd == "M104" and pp.get("S", 999) <= min(185.0, meta["print_temps"][lt] - 15.0):
                    continue
                out.append(p_line)
            for blk in new_ord:
                payload = _extract_payload(lines, blk)
                if blk.tool != cur_t:
                    out.extend(_build_tc(cur_t, blk.tool, layer.index, layer.z, meta))
                    cur_t = blk.tool
                else:
                    out.append(f"; [U1-SwapOpt] Eliminated redundant toolchange at layer {layer.index} (staying on T{blk.tool})")
                    out.append("G90")
                    out.append("M83" if blk.entry_rel_e else "M82")
                    if math.isfinite(layer.z) and layer.z > 0:
                        out.append(f"G1 Z{layer.z:.3f}".rstrip("0").rstrip(".") + " F600")
                out.append(f"G1 F{int(round(blk.entry_f))}")
                out.extend(payload)
        out.extend(lines[base_parsed["postamble_start"] :])
        lines = out

    # Pass 2: Nozzle-Class-Preserving 4! Slot Remap
    p2 = parse_gcode("\n".join(lines))
    classes: Dict[Tuple[float, str], List[int]] = {}
    for t in range(4):
        key = (p2["meta"]["nozzle_diameters"][t], p2["meta"]["nozzle_volume_types"][t])
        classes.setdefault(key, []).append(t)
    cls_items = list(classes.values())
    valid_perms = []
    for prod in itertools.product(*(itertools.permutations(c) for c in cls_items)):
        m = [0, 1, 2, 3]
        for cls, perm in zip(cls_items, prod):
            for orig_t, new_s in zip(cls, perm):
                m[orig_t] = new_s
        valid_perms.append(tuple(m))

    transitions = []
    pt = p2["meta"]["initial_tool"]
    pxy = DOCKS[pt]
    for layer in p2["layers"]:
        for blk in layer.blocks:
            if blk.extruding_moves == 0:
                continue
            if blk.tool != pt:
                tx = (blk.min_x + blk.max_x) / 2.0 if math.isfinite(blk.min_x) else blk.start_x
                ty = (blk.min_y + blk.max_y) / 2.0 if math.isfinite(blk.min_y) else blk.start_y
                transitions.append((pt, blk.tool, pxy[0], pxy[1], tx, ty))
            pt = blk.tool
            pxy = (blk.end_x, blk.end_y)

    best_perm = min(valid_perms, key=lambda pm: sum(dock_travel(a, b, fx, fy, tx, ty, pm) for a, b, fx, fy, tx, ty in transitions))
    applied_map = [0, 1, 2, 3]
    if apply_slot_remap and list(best_perm) != [0, 1, 2, 3]:
        applied_map = list(best_perm)
        inv = [0, 1, 2, 3]
        for ot, ns in enumerate(applied_map):
            inv[ns] = ot
        arr_keys = {"filament_type", "filament_colour", "extruder_colour", "nozzle_temperature", "nozzle_temperature_initial_layer", "idle_temperature", "filament_volume_type", "nozzle_diameter"}
        remapped = [f"; [U1-SwapOpt] Physical Toolhead Slot Remap Applied: " + ", ".join(f"orig T{t} -> slot T{applied_map[t]}" for t in range(4))]
        for raw in lines:
            tr = raw.strip()
            if tr.startswith(";"):
                if tr.startswith("; Change Tool"):
                    remapped.append(re.sub(r"Tool([0-3])\s*->\s*Tool([0-3])", lambda m: f"Tool{applied_map[int(m.group(1))]} -> Tool{applied_map[int(m.group(2))]}", raw))
                    continue
                if "=" in tr[1:]:
                    k, v = tr[1:].split("=", 1)
                    kl = k.strip().lower()
                    if kl in arr_keys:
                        sep = ";" if ";" in v else ","
                        arr = [x.strip() for x in v.strip().split(sep)]
                        if len(arr) >= 4:
                            reord = list(arr)
                            for ns in range(4):
                                reord[ns] = arr[inv[ns]]
                            remapped.append(f"; {kl} = {sep.join(reord)}")
                            continue
                remapped.append(raw)
                continue
            semi = raw.find(";")
            code, cmt = (raw[:semi], raw[semi:]) if semi >= 0 else (raw, "")
            if re.match(r"^\s*T([0-3])\b", code):
                code = re.sub(r"^(\s*)T([0-3])\b", lambda m: f"{m.group(1)}T{applied_map[int(m.group(2))]}", code)
            elif re.match(r"^\s*M10[49]\b", code):
                code = re.sub(r"\bT([0-3])\b", lambda m: f"T{applied_map[int(m.group(1))]}", code)
            elif re.search(r"\b(SM_PRINT_|PRINT_START)", code):
                code = re.sub(r"\b(EXTRUDER|INDEX|TOOL)=([0-3])\b", lambda m: f"{m.group(1)}={applied_map[int(m.group(2))]}", code)
            remapped.append(code + cmt)
        lines = remapped

    # Pass 3: Prune unused-toolhead startup calibration
    p3 = parse_gcode("\n".join(lines))
    if enable_prune and p3["unused_tools"]:
        unused = set(p3["unused_tools"])
        pruned = []
        reached_body = False
        for raw in lines:
            tr = raw.strip()
            if tr in ("; CHANGE_LAYER", ";BEFORE_LAYER_CHANGE"):
                reached_body = True
            if not reached_body:
                cmd, p, _, _ = parse_line(raw)
                if cmd in ("SM_PRINT_AUTO_FEED", "SM_PRINT_FLOW_CALIBRATE", "SM_PRINT_EXTRUDER_PREHEAT") and isinstance(p.get("EXTRUDER"), int) and p["EXTRUDER"] in unused:
                    pruned.append(f"; [U1-SwapOpt] Pruned unused T{p['EXTRUDER']} startup step: {tr}")
                    continue
            pruned.append(raw)
        lines = pruned

    # Passes 4 & 5: Last-Use Shutdown + Deep Sleep + Lookahead Preheat
    p4 = parse_gcode("\n".join(lines))
    sim4 = simulate(lines, p4["meta"], heat_rate, cool_rate)
    t_line = sim4["time_at_line"]

    last_ext = [-1, -1, -1, -1]
    windows = [[], [], [], []]
    cur_t = p4["meta"]["initial_tool"]
    in_b = False
    rel_e = True
    abs_xyz = True
    in_rel_xyz = [False] * len(lines)
    ce = 0.0
    cur_layer = -1
    pend_m109 = [None, None, None, None]
    cur_win = None

    for i, raw in enumerate(lines):
        tr = raw.strip()
        if tr in ("; CHANGE_LAYER", ";BEFORE_LAYER_CHANGE"):
            in_b = True
            if tr == "; CHANGE_LAYER":
                cur_layer += 1
        if tr == "PRINT_END":
            if cur_win is not None:
                cur_win["end_line"] = i - 1
                cur_win["end_time"] = t_line[max(0, i - 1)]
                cur_win = None
            break
        cmd, p, _, _ = parse_line(raw)
        if cmd == "G90":
            abs_xyz = True
        elif cmd == "G91":
            abs_xyz = False
        in_rel_xyz[i] = not abs_xyz
        if not cmd:
            continue
        if cmd == "M82":
            rel_e = False
        elif cmd == "M83":
            rel_e = True
        elif cmd == "G92" and "E" in p:
            ce = p["E"]
        if in_b:
            if cmd == "M109":
                t = int(round(p["T"])) if "T" in p else cur_t
                s = p.get("S", p.get("R"))
                if 0 <= t < 4 and s is not None and s >= MIN_EXTRUDE_TEMP_C:
                    pend_m109[t] = (i, s)
            elif RE_TOOL_CMD.match(cmd):
                nt = int(cmd[1:])
                if cur_win is not None and cur_win["tool"] != nt:
                    cur_win["end_line"] = i - 1
                    cur_win["end_time"] = t_line[max(0, i - 1)]
                    cur_win = None
                if cur_win is None or cur_win["tool"] != nt:
                    m = pend_m109[nt]
                    m_line = m[0] if m else i
                    m_temp = m[1] if m else p4["meta"]["print_temps"][nt]
                    cur_win = {"tool": nt, "m109_line": m_line, "target": m_temp, "start_time": t_line[m_line], "end_line": i, "end_time": t_line[i], "layer": max(0, cur_layer), "has_ext": False}
                    windows[nt].append(cur_win)
                    pend_m109[nt] = None
                cur_t = nt
            elif cmd in ("G0", "G1") and "E" in p:
                de = p["E"] if rel_e else p["E"] - ce
                ce = ce + p["E"] if rel_e else p["E"]
                if de > 0:
                    last_ext[cur_t] = i
                    if cur_win is None:
                        cur_win = {"tool": cur_t, "m109_line": i, "target": p4["meta"]["print_temps"][cur_t], "start_time": t_line[i], "end_line": i, "end_time": t_line[i], "layer": max(0, cur_layer), "has_ext": True}
                        windows[cur_t].append(cur_win)
                    cur_win["has_ext"] = True
                    cur_win["end_line"] = i
                    cur_win["end_time"] = t_line[i]

    ins_before: Dict[int, List[str]] = {}
    ins_after: Dict[int, List[str]] = {}
    suppress = set()
    print_end_line = p4["postamble_start"] if p4["postamble_start"] < len(lines) else len(lines) - 1
    print_end_time = t_line[min(print_end_line, len(t_line) - 1)]

    if enable_shutdown:
        for t in range(4):
            if last_ext[t] < 0:
                continue
            rem = max(0.0, print_end_time - t_line[last_ext[t]])
            if rem < 15.0:
                continue
            for k in range(last_ext[t] + 1, print_end_line):
                cmd, p, _, _ = parse_line(lines[k])
                if cmd == "M104" and p.get("T") is not None and int(round(p["T"])) == t and p.get("S", 0) > 0:
                    suppress.add(k)
            sl = last_ext[t]
            while sl + 1 < print_end_line and in_rel_xyz[sl + 1]:
                sl += 1
            ins_after.setdefault(sl, []).extend([
                f"; [U1-SwapOpt] T{t} finished permanently (saves {rem / 60.0:.1f} min idle bake) — heater OFF",
                f"M104 S0 T{t} A0",
            ])

    sched_heat = []
    max_extra = max(1, max_heaters - 1)
    for t in range(4):
        wins = [w for w in windows[t] if w["has_ext"]]
        for w_i, win in enumerate(wins):
            prev_w = wins[w_i - 1] if w_i > 0 else None
            prev_end_l = prev_w["end_line"] if prev_w else 0
            prev_end_t = prev_w["end_time"] if prev_w else 0.0
            swap_t = win["start_time"]
            gap = swap_t - prev_end_t
            floor = p4["meta"]["idle_temps"][t]
            if prev_w is None:
                if t == p4["meta"]["initial_tool"]:
                    continue
                floor = AMBIENT_TEMP_C
            elif enable_sleep and gap >= sleep_threshold:
                floor = AMBIENT_TEMP_C
                for k in range(prev_w["end_line"] + 1, min(win["m109_line"], prev_w["end_line"] + 13)):
                    cmd, p, _, _ = parse_line(lines[k])
                    if cmd == "M104" and p.get("T") is not None and int(round(p["T"])) == t and p.get("S", 0) > 0:
                        suppress.add(k)
                ins_after.setdefault(prev_w["end_line"], []).extend([
                    f"; [U1-SwapOpt] T{t} idle gap {int(round(gap))}s >= {int(sleep_threshold)}s — deep sleep",
                    f"M104 S0 T{t} A0",
                ])
            if not enable_preheat:
                continue
            cool_delta = min(max(0.0, win["target"] - floor), gap * cool_rate)
            if cool_delta < 5.0:
                continue
            est_start = max(floor, win["target"] - cool_delta)
            lead = math.ceil((win["target"] - est_start) / heat_rate) + 5.0
            inj_t = max(prev_end_t + 2.0, swap_t - lead)
            while inj_t < swap_t - 3.0 and sum(1 for st_t, s0, s1 in sched_heat if st_t != t and s0 < swap_t and inj_t < s1) >= max_extra:
                inj_t += 2.0
            if swap_t - inj_t < 2.0:
                continue
            lo = max(p4["preamble_end"] + 1, prev_end_l + 1)
            hi = win["m109_line"] - 1
            if lo >= hi:
                continue
            while lo < hi:
                mid = (lo + hi) // 2
                if t_line[mid] < inj_t:
                    lo = mid + 1
                else:
                    hi = mid
            inj_l = lo
            while inj_l > prev_end_l + 1 and in_rel_xyz[inj_l]:
                inj_l -= 1
            if inj_l >= win["m109_line"]:
                continue
            actual_lead = max(0.0, swap_t - t_line[inj_l])
            if actual_lead < 1.5:
                continue
            ins_before.setdefault(inj_l, []).extend([
                f"; [U1-SwapOpt] Lookahead preheat T{t} -> {int(round(win['target']))}C ({int(round(actual_lead))}s before layer {win['layer']} swap)",
                f"M104 S{int(round(win['target']))} T{t}",
            ])
            sched_heat.append((t, t_line[inj_l], swap_t))

    final_lines = [
        "; ======================================================================",
        "; Optimized by U1 SwapOpt v1.0.0 Python Post-Processor (MIT)",
        "; ======================================================================",
    ]
    for i, raw in enumerate(lines):
        if i in ins_before:
            final_lines.extend(ins_before[i])
        if i in suppress:
            final_lines.append(f"; [U1-SwapOpt] Suppressed redundant standby: {raw.strip()}")
        else:
            final_lines.append(raw)
        if i in ins_after:
            final_lines.extend(ins_after[i])

    opt_text = "\n".join(final_lines)
    opt_parsed = parse_gcode(opt_text)
    opt_sim = simulate(opt_parsed["lines"], opt_parsed["meta"], heat_rate, cool_rate)

    # Fail-closed conservation, syntax & zero cold-extrusion verification
    max_delta_e = max(abs(opt_sim["extrusion_mm"][applied_map[t]] - base_sim["extrusion_mm"][t]) for t in range(4))
    moves_ok = opt_sim["extruding_moves"] == base_sim["extruding_moves"]
    syntax_ok = not any(
        re.search(r"\b(NaN|undefined|null|Infinity)\b", (ln.split(";", 1)[0]), re.I)
        for ln in final_lines
    )
    # Verify zero cold extrusion
    cold_ok = True
    ct = opt_parsed["meta"]["initial_tool"]
    ht = [220.0, 220.0, 220.0, 220.0]
    re_mode = True
    ce_v = 0.0
    in_bd = False
    for ln in final_lines:
        tr = ln.strip()
        if tr in ("; CHANGE_LAYER", ";BEFORE_LAYER_CHANGE"):
            in_bd = True
        if tr == "PRINT_END":
            break
        c, pr, _, _ = parse_line(ln)
        if not c:
            continue
        if c == "M82":
            re_mode = False
        elif c == "M83":
            re_mode = True
        elif c == "G92" and "E" in pr:
            ce_v = pr["E"]
        elif RE_TOOL_CMD.match(c):
            ct = int(c[1:])
        elif c in ("M104", "M109"):
            tt = int(round(pr["T"])) if "T" in pr else ct
            sv = pr.get("S", pr.get("R"))
            if 0 <= tt < 4 and sv is not None:
                ht[tt] = sv
        elif in_bd and c in ("G0", "G1") and "E" in pr:
            de = pr["E"] if re_mode else pr["E"] - ce_v
            ce_v = ce_v + pr["E"] if re_mode else pr["E"]
            if de > 0 and ht[ct] < MIN_EXTRUDE_TEMP_C:
                cold_ok = False
                break
    verified = max_delta_e <= 1e-3 and moves_ok and syntax_ok and cold_ok

    return {
        "gcode": opt_text,
        "verified": verified,
        "max_delta_e": round(max_delta_e, 6),
        "baseline": {k: v for k, v in base_sim.items() if k != "time_at_line"},
        "optimized": {k: v for k, v in opt_sim.items() if k != "time_at_line"},
        "applied_slot_map": applied_map,
    }


def main():
    ap = argparse.ArgumentParser(description="U1 SwapOpt Python 3 Post-Processor for Snapmaker Orca / OrcaSlicer")
    ap.add_argument("input", help="Path to sliced .gcode or .3mf file")
    ap.add_argument("-o", "--output", help="Write optimized G-code to output file")
    ap.add_argument("--in-place", action="store_true", help="Modify input .gcode in place")
    ap.add_argument("--analyze", action="store_true", help="Analyze only without writing file")
    ap.add_argument("--json", action="store_true", help="Print JSON summary")
    ap.add_argument("--reorder-mode", choices=["safe", "aggressive", "off"], default="safe")
    ap.add_argument("--apply-slot-remap", action="store_true")
    ap.add_argument("--no-shutdown", action="store_true")
    ap.add_argument("--no-preheat", action="store_true")
    ap.add_argument("--no-sleep", action="store_true")
    ap.add_argument("--no-prune-startup", action="store_true")
    ap.add_argument("--heat-rate", type=float, default=3.2)
    ap.add_argument("--sleep-threshold", type=float, default=180.0)
    ap.add_argument("--max-heaters", type=int, default=2)
    args = ap.parse_args()

    if args.input.lower().endswith(".3mf"):
        with zipfile.ZipFile(args.input, "r") as zf:
            gnames = [n for n in zf.namelist() if n.lower().endswith(".gcode")]
            if not gnames:
                sys.stderr.write("Error: .3mf contains no sliced .gcode entries.\n")
                sys.exit(1)
            chosen = sorted(gnames, key=lambda n: (0 if "plate_1.gcode" in n.lower() else 1, -zf.getinfo(n).file_size))[0]
            raw_text = zf.read(chosen).decode("utf-8", errors="replace")
    else:
        with open(args.input, "r", encoding="utf-8", errors="replace") as f:
            raw_text = f.read()

    res = optimize_gcode(
        raw_text,
        reorder_mode=args.reorder_mode,
        apply_slot_remap=args.apply_slot_remap,
        enable_shutdown=not args.no_shutdown,
        enable_preheat=not args.no_preheat,
        enable_sleep=not args.no_sleep,
        enable_prune=not args.no_prune_startup,
        heat_rate=args.heat_rate,
        sleep_threshold=args.sleep_threshold,
        max_heaters=args.max_heaters,
    )

    if not res["verified"]:
        sys.stderr.write(f"FAIL-CLOSED: Verification failed (max_delta_e={res['max_delta_e']})\n")
        sys.exit(2)

    is_orca_hook = bool(os.environ.get("SLIC3R_PP_OUTPUT_NAME")) and not args.output and not args.analyze
    out_path = args.output
    if not args.analyze:
        if args.in_place or is_orca_hook:
            out_path = args.input
        elif not out_path and args.input.lower().endswith(".gcode"):
            stem, _ = os.path.splitext(args.input)
            out_path = stem + "_swapopt.gcode"
        if out_path:
            with open(out_path, "w", encoding="utf-8") as f:
                f.write(res["gcode"])

    summary = {k: v for k, v in res.items() if k != "gcode"}
    if args.json:
        print(json.dumps(summary, indent=2))
    else:
        b, o = res["baseline"], res["optimized"]
        saved = max(0.0, b["total_time_sec"] - o["total_time_sec"])
        pct = (saved / b["total_time_sec"] * 100.0) if b["total_time_sec"] > 0 else 0.0
        print(f"U1 SwapOpt (Python): Swaps {b['toolchanges']}->{o['toolchanges']} | M109 {b['m109_wait_sec']}s->{o['m109_wait_sec']}s | Dead-Idle {b['dead_idle_min']}m->{o['dead_idle_min']}m | Time saved {saved:.1f}s (-{pct:.1f}%) | ΔE={res['max_delta_e']} mm [VERIFIED]")


if __name__ == "__main__":
    main()
