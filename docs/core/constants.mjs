/**
 * Official Snapmaker U1 Hardware Specifications & Material Physics
 * Sourced directly from upstream OrcaSlicer profiles:
 *   - resources/profiles/Snapmaker/machine/fdm_U1.json
 *   - resources/profiles/Snapmaker/machine/Snapmaker U1 (0.4 nozzle).json
 *   - resources/profiles/Snapmaker/machine/Snapmaker U1 (0.4+0.6 nozzle).json
 *   - resources/profiles/Snapmaker/process/fdm_process_U1_common.json
 */

export const U1_SPECS = Object.freeze({
  model: 'Snapmaker U1',
  toolCount: 4,
  kinematics: 'corexy',
  gcodeFlavor: 'klipper',
  // Official printable_area: ["0.5x1", "270.5x1", "270.5x271", "0.5x271"]
  bed: Object.freeze({
    minX: 0.5,
    maxX: 270.5,
    minY: 1.0,
    maxY: 271.0,
    maxZ: 270.05,
    width: 270.0,
    depth: 270.0,
    meshMin: [3.0, 3.0],
    meshMax: [267.0, 267.0],
  }),
  // Rear 4-toolhead parking dock centers across 270mm gantry (aligned with fdm_U1 slot spacing)
  docks: Object.freeze([
    Object.freeze({ tool: 0, x: 33.75, y: 271.0, label: 'T0 (Left)' }),
    Object.freeze({ tool: 1, x: 101.25, y: 271.0, label: 'T1 (Center-Left)' }),
    Object.freeze({ tool: 2, x: 168.75, y: 271.0, label: 'T2 (Center-Right)' }),
    Object.freeze({ tool: 3, x: 236.25, y: 271.0, label: 'T3 (Right)' }),
  ]),
  motion: Object.freeze({
    maxSpeedXY: 500.0,        // mm/s (fdm_U1 machine_max_speed_x/y)
    maxSpeedZ: 20.0,          // mm/s (Snapmaker U1 0.4 nozzle)
    maxSpeedE: 30.0,          // mm/s
    toolchangeSpeed: 350.0,   // mm/s (change_filament_gcode max_speed_toolchange)
    maxAccelXY: 20000.0,      // mm/s^2 (fdm_U1 machine_max_acceleration_x/y/travel)
    printAccel: 5000.0,       // mm/s^2 (outer_wall_acceleration)
    maxAccelZ: 500.0,         // mm/s^2
    toolchangeTimeSec: 5.0,   // s (machine_tool_change_time)
    retractToolchangeMm: 10.0,// mm (retract_length_toolchange)
    nozzleVolumeMm3: 143.0,   // mm^3 (nozzle_volume)
    startupCalibPerToolSec: 48.0, // Empirical SM_PRINT_AUTO_FEED + SM_PRINT_FLOW_CALIBRATE overhead per unused tool
  }),
  clearance: Object.freeze({
    extruderRadiusMm: 72.5,   // extruder_clearance_radius
    heightToRodMm: 26.0,      // extruder_clearance_height_to_rod
    distToRodMm: 41.2,        // extruder_clearance_dist_to_rod
  }),
  thermal: Object.freeze({
    ambientTempC: 25.0,
    defaultHeatRateCPerSec: 3.2, // ~40W U1 hotend cartridge average 150->220C ramp
    defaultCoolRateCPerSec: 1.1, // Passive heatsink cooling while docked
    standbyWattageW: 20.0,       // Average duty-cycle power to hold 150-175C standby
    activeWattageW: 32.0,        // Average power while extruding
    minExtrudeTempC: 170.0,      // Klipper min_extrude_temp default
    maxSafeNozzleTempC: 300.0,   // U1 hardened steel max temp
  }),
  defaultColors: Object.freeze(['#38bdf8', '#f59e0b', '#a855f7', '#10b981']),
});

/**
 * Material thermal & multi-material compatibility rules for Snapmaker U1
 */
export const MATERIAL_DB = Object.freeze({
  PLA: {
    name: 'PLA',
    minPrintTemp: 190,
    maxPrintTemp: 235,
    maxSafeBedTemp: 65,
    maxSafeChamberTemp: 45,
    standbyTemp: 150,
    maxIdleSoakSec: 900,
    requiresEnclosure: false,
    softeningTempC: 55,
  },
  'PLA-SILK': {
    name: 'PLA Silk',
    minPrintTemp: 200,
    maxPrintTemp: 235,
    maxSafeBedTemp: 65,
    maxSafeChamberTemp: 45,
    standbyTemp: 145,
    maxIdleSoakSec: 480,
    requiresEnclosure: false,
    softeningTempC: 55,
  },
  PETG: {
    name: 'PETG',
    minPrintTemp: 220,
    maxPrintTemp: 265,
    maxSafeBedTemp: 85,
    maxSafeChamberTemp: 60,
    standbyTemp: 165,
    maxIdleSoakSec: 600,
    requiresEnclosure: false,
    softeningTempC: 75,
  },
  TPU: {
    name: 'TPU',
    minPrintTemp: 210,
    maxPrintTemp: 245,
    maxSafeBedTemp: 60,
    maxSafeChamberTemp: 45,
    standbyTemp: 155,
    maxIdleSoakSec: 360,
    requiresEnclosure: false,
    softeningTempC: 60,
  },
  PVA: {
    name: 'PVA',
    minPrintTemp: 185,
    maxPrintTemp: 220,
    maxSafeBedTemp: 60,
    maxSafeChamberTemp: 45,
    standbyTemp: 135,
    maxIdleSoakSec: 180, // PVA chars & clogs quickly when baked idle!
    requiresEnclosure: false,
    softeningTempC: 55,
  },
  BVOH: {
    name: 'BVOH',
    minPrintTemp: 190,
    maxPrintTemp: 220,
    maxSafeBedTemp: 65,
    maxSafeChamberTemp: 45,
    standbyTemp: 140,
    maxIdleSoakSec: 240,
    requiresEnclosure: false,
    softeningTempC: 55,
  },
  ABS: {
    name: 'ABS',
    minPrintTemp: 240,
    maxPrintTemp: 280,
    maxSafeBedTemp: 110,
    maxSafeChamberTemp: 70,
    standbyTemp: 175,
    maxIdleSoakSec: 720,
    requiresEnclosure: true,
    softeningTempC: 95,
  },
  ASA: {
    name: 'ASA',
    minPrintTemp: 240,
    maxPrintTemp: 280,
    maxSafeBedTemp: 110,
    maxSafeChamberTemp: 70,
    standbyTemp: 175,
    maxIdleSoakSec: 720,
    requiresEnclosure: true,
    softeningTempC: 95,
  },
  PC: {
    name: 'PC',
    minPrintTemp: 260,
    maxPrintTemp: 300,
    maxSafeBedTemp: 115,
    maxSafeChamberTemp: 75,
    standbyTemp: 185,
    maxIdleSoakSec: 600,
    requiresEnclosure: true,
    softeningTempC: 115,
  },
  'PA-CF': {
    name: 'PA-CF',
    minPrintTemp: 260,
    maxPrintTemp: 300,
    maxSafeBedTemp: 100,
    maxSafeChamberTemp: 70,
    standbyTemp: 180,
    maxIdleSoakSec: 480,
    requiresEnclosure: true,
    softeningTempC: 110,
  },
});

export function normalizeMaterial(raw) {
  if (!raw) return 'PLA';
  const s = String(raw).trim().toUpperCase();
  if (s.includes('SILK')) return 'PLA-SILK';
  if (s.includes('PVA')) return 'PVA';
  if (s.includes('BVOH')) return 'BVOH';
  if (s.includes('PETG')) return 'PETG';
  if (s.includes('TPU') || s.includes('TPE')) return 'TPU';
  if (s.includes('ASA')) return 'ASA';
  if (s.includes('ABS')) return 'ABS';
  if (s.includes('PA-CF') || s.includes('PAHT') || s.includes('NYLON')) return 'PA-CF';
  if (s.includes('PC')) return 'PC';
  if (s.includes('PLA')) return 'PLA';
  return 'PLA';
}

export const DEFAULT_OPTIONS = Object.freeze({
  enableLastUseShutdown: true,
  enableLookaheadPreheat: true,
  enableDeepSleep: true,
  enableDpToolOrder: true,
  reorderMode: 'safe', // 'safe' | 'aggressive' | 'off'
  enableSlotRemap: false, // Compute always; apply rewrite when enabled
  enablePruneUnusedStartup: true,
  heatRateCPerSec: U1_SPECS.thermal.defaultHeatRateCPerSec,
  coolRateCPerSec: U1_SPECS.thermal.defaultCoolRateCPerSec,
  preheatSafetyMarginSec: 5.0,
  deepSleepThresholdSec: 180.0,
  deepSleepTempC: 0, // 0 = full off during long gaps (M104 S0 T<n> A0), or e.g. 100C
  maxConcurrentHeaters: 2, // PSU thermal safety budget (active + 1 preheating)
  filamentDiameterMm: 1.75,
  filamentDensityGPerCm3: 1.24,
});
