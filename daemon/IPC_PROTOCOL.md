# `cluster-plusd` Control IPC Protocol (API v1)

## 1. Transport, Permissions & Framing

- **Socket path**: `/run/cluster-plus/control.sock` (`AF_UNIX`, `SOCK_STREAM`, configurable via `--control-sock` for tests).
- **Filesystem mode**: `0660`, group `tm_oap_app` (matching BMW MGU OAP apps' supplementary group).
- **Peer authentication**: Kernel credentials checked immediately on `accept()` before reading any bytes:
  - Linux: `SO_PEERCRED` (`uid`/`gid`/`pid`) + `SO_PEERGROUPS` (with `/proc/<pid>/status` fallback).
  - macOS (host tests): `LOCAL_PEERCRED` (`xucred`) + `LOCAL_PEERPID`.
  - Allowed peers: `uid == 0` (root), daemon's own effective UID, or primary/supplementary GID matching `tm_oap_app` (or daemon's effective GID on non-Linux host tests). Unauthorized peers are disconnected immediately.
- **Framing**: UTF-8 newline-delimited JSON (**NDJSON**), each frame terminated by `\n`, maximum request line size **64 KiB** (`65536` bytes).
- **Zero idle overhead**: The daemon emits **zero** push frames until a client sends `subscribe_ui` with `mode != "off"`. On `subscribe_ui { "mode": "off" }` or socket disconnect, subscription state (`diagVisible`, `calActive`) is cleared immediately, SOME/IP/UDS demand is re-synced, and all push work stops.

## 2. Message Envelopes

### Request (Client → Daemon)
```json
{ "op": "<command>", "rid": "<optional-request-id>", ... }
```

### Reply (Daemon → Client)
Success:
```json
{ "type": "reply", "rid": "<echoed-rid>", "ok": true, ... }
```
Error:
```json
{ "type": "reply", "rid": "<echoed-rid>", "ok": false, "code": "<code>", "error": "<message>" }
```
Standard error codes:
- `invalid_request` — malformed JSON, missing required field, or line > 64 KiB
- `unknown_op` — unrecognized `op`
- `invalid_setting` — unknown setting key
- `invalid_value` — wrong type, disallowed enum choice, or out-of-range integer
- `no_driver_profile` — attempted to enable `driverProfileOwn` while no BMW driver profile is active
- `busy` — concurrent conflicting operation
- `internal_error` — unexpected persistence or internal failure

### Push Snapshot (Daemon → Subscribed Client Only)
Emitted at 2–4 Hz (`hub`: ~2.5 Hz; `diag`/`cal`: 4 Hz) and immediately after state-mutating commands, **only** while subscribed:
```json
{ "type": "snapshot", "seq": 42, "mode": "hub", ... }
```

## 3. Commands

### 3.1 `hello`
Request: `{ "op": "hello", "rid": "1", "client": "cluster_metrics", "clientVersion": "0.10.9" }`

Reply:
```json
{
  "type": "reply",
  "rid": "1",
  "ok": true,
  "api": 1,
  "version": "0.10.9",
  "vehicleType": "phev",
  "detectedVehicleType": "phev",
  "chassis": "G30",
  "manualGearbox": false,
  "hudAvailable": true,
  "detectedHasHud": true,
  "displayLanguage": { "valid": true, "enumName": "ENGLISH_US", "locale": "en_US", "appLang": "en", "source": "HMIContext" },
  "driverProfile": { "profileId": null, "shortId": "", "own": false, "knownProfiles": 0 },
  "settings": { "...all 65 keys..." },
  "capabilities": ["settings_v1", "driver_profiles", "backdrop_cal", "alert_preview", "hud_v9", "uds_read", "probe_30s", "log_export"]
}
```

### 3.2 `set_setting`
Request: `{ "op": "set_setting", "rid": "2", "key": "hudColorTheme", "value": "cyan" }`

Validates key & value, updates `driver_profiles.json` (handling `driverProfileOwn` switches and returning `no_driver_profile` if no BMW driver profile is active), atomically persists `settings.json`, auto-triggers the 6000 ms position guide outline for alignment keys (`clusterNudgeX/Y`, `gearDigitX`, `mapLeftX/Y`, `mapRightX/Y`, `hudNudgeX/Y`), re-syncs SOME/IP/UDS demand, and triggers an immediate repaint.

Reply:
```json
{ "type": "reply", "rid": "2", "ok": true, "key": "hudColorTheme", "value": "cyan", "settings": { ... }, "driverProfile": { ... } }
```

### 3.3 `set_settings`
Request: `{ "op": "set_settings", "rid": "3", "values": { "hudNudgeX": 0, "hudNudgeY": 0 } }`

Atomic all-or-nothing multi-key validation and persistence (used by Reset 0px, Center HUD, Reset Map).

Reply:
```json
{ "type": "reply", "rid": "3", "ok": true, "settings": { ... }, "driverProfile": { ... } }
```

### 3.4 `reset_widget_order`
Request: `{ "op": "reset_widget_order", "rid": "4" }`

Reply:
```json
{ "type": "reply", "rid": "4", "ok": true, "widgetOrder": "media,efficiency,performance,health", "settings": { ... } }
```

### 3.5 `backdrop_cal`
Request:
```json
{
  "op": "backdrop_cal",
  "rid": "5",
  "action": "get" | "set_active" | "set_curve" | "set_step" | "prev_point" | "next_point" | "nudge" | "add_point" | "del_point" | "save" | "reset",
  "active": true,
  "curve": "outer" | "inner" | "top" | "handleBottom" | "bottom",
  "step": 1 | 2 | 5 | 15,
  "dx": 0,
  "dy": -5
}
```
Reply:
```json
{
  "type": "reply",
  "rid": "5",
  "ok": true,
  "cal": {
    "active": true,
    "curve": "outer",
    "pointIdx": 0,
    "step": 5,
    "saved": false,
    "isCustom": false,
    "x": 1445,
    "y": 110,
    "count": 30,
    "bottomY": 600,
    "path": "/var/opt/cluster-plus/data/backdrop_calibration.json"
  }
}
```

### 3.6 `set_alert_preview`
Request: `{ "op": "set_alert_preview", "rid": "6", "key": "tpms_low" }` (or `"key": null` / `""` to clear all).

Allowed keys:
- Vehicle alerts: `tpms_low`, `tpms_crit`, `tpms_hot`, `gbx_warn`, `gbx_crit`, `oil_hot`, `hv_hot`, `soc12`, `v12`, `brake_hot`
- HUD nav/hazard alerts: `nav_traffic`, `nav_uneven`, `nav_rough`, `nav_camera`, `nav_curve`

Non-null toggles the key in the active preview list and refreshes the 30-second preview TTL.

Reply:
```json
{
  "type": "reply",
  "rid": "6",
  "ok": true,
  "alertPreview": {
    "activeKeys": ["tpms_low"],
    "remSec": 30,
    "dismissed": false,
    "items": [
      { "key": "tpms_low", "title": "TIRE PRESSURE LOW", "hudText": "Tire Pressure Low", "label": "FL 28psi", "severity": "amber", "isHudNav": false }
    ]
  }
}
```

### 3.7 `trigger_uds_read`
Request: `{ "op": "trigger_uds_read", "rid": "7" }`
Reply: `{ "type": "reply", "rid": "7", "ok": true, "reading": true }`

### 3.8 `start_probe_30s`
Request: `{ "op": "start_probe_30s", "rid": "8", "durationSec": 30 }` (`durationSec` optional, clamped to `5..=120`, default `30`).
Reply: `{ "type": "reply", "rid": "8", "ok": true, "probeRemainingSec": 30, "probePath": "/var/opt/cluster-plus/data/brake-probe.log" }`

### 3.9 `subscribe_ui`
Request: `{ "op": "subscribe_ui", "rid": "9", "mode": "hub" | "diag" | "cal" | "off" }`

- `mode == "diag"` sets `diagVisible = true` for demand-driven diagnostics watches.
- `mode == "cal"` activates backdrop calibration overlay.
- `mode != "off"` embeds an immediate initial `snapshot` object in the reply and starts periodic snapshot pushes.
- `mode == "off"` (or closing the socket) immediately clears this client's flags, re-syncs demand, and stops pushes.

Reply: `{ "type": "reply", "rid": "9", "ok": true, "mode": "hub", "snapshot": { ... } }`

### 3.10 `get_logs`
Request: `{ "op": "get_logs", "rid": "10" }`

Reply:
```json
{
  "type": "reply",
  "rid": "10",
  "ok": true,
  "dataDir": "/var/opt/cluster-plus/data",
  "primaryPath": "/var/opt/cluster-plus/data/cluster_plus.log",
  "files": [
    { "name": "cluster_plus.log", "path": "/var/opt/cluster-plus/data/cluster_plus.log", "size": 4096, "mimeType": "text/plain" }
  ],
  "totalBytes": 4096
}
```
Candidate files: `cluster_plus.log`, `cluster_plus.log.1`, `hud-alerts.jsonl`, `brake-probe.log` (all group-readable `0640` `tm_oap_app`).

### 3.11 `clear_position_guide`
Request: `{ "op": "clear_position_guide", "rid": "11" }`
Reply: `{ "type": "reply", "rid": "11", "ok": true }`

## 4. Snapshot Payload (`type: "snapshot"`)

```json
{
  "type": "snapshot",
  "seq": 1,
  "mode": "hub" | "diag" | "cal",
  "settings": { "...full 65-key settings map (included on initial snapshot and whenever settings change)..." },
  "driverProfile": { "profileId": null, "shortId": "", "own": false, "knownProfiles": 0 },
  "units": { "system": "us", "tempUnit": "F", "speedUnit": "mph", "distUnit": "mi", "fuelEffUnit": "mpg_us", "evEffUnit": "mi_kwh", "pressUnit": "psi" },
  "lang": "en",
  "displayLanguage": null,
  "profile": {
    "vehicleType": "phev",
    "detectedType": "phev",
    "chassis": "G30",
    "detectionSource": "default",
    "manualGearbox": false,
    "hasHud": true,
    "detectedHasHud": true,
    "mode": "hybrid",
    "activeAlertsCount": 0,
    "topAlertLabel": null
  },
  "telemetry": {
    "demo": false,
    "driveMode": "comfort",
    "readingUds": false,
    "probeRemainingSec": 0,
    "probeSavedPath": null,
    "stage": null,
    "gear": null,
    "soc": null,
    "oilTempC": null
  },
  "renderSummary": {
    "ready": false,
    "connected": false,
    "conflictSlot": null,
    "panelSlot": null,
    "hero": { "value": "--", "unit": "" },
    "subText": "--",
    "inNormalD": false,
    "isCharging": false,
    "showMapOverlay": false,
    "hudYieldedToNav": false,
    "hudYieldReason": null,
    "wocHudOverlay": false,
    "showHudAlertCard": false,
    "hudNavAlertTitle": null,
    "showOwnHudNav": false,
    "rightWidgetPage": null,
    "alertDismissed": false
  },
  "alertPreview": { "activeKeys": [], "remSec": 0, "dismissed": false, "items": [] },
  "cal": { "...included when mode == \"cal\"..." },
  "diag": {
    "rows": {
      "DIAG_LANG": { "title": "...", "detail": "..." },
      "DIAG_RENDER": { "title": "...", "detail": "..." },
      "DIAG_PERF": { "title": "...", "detail": "..." },
      "DIAG_NAV": { "title": "...", "detail": "..." },
      "DIAG_HUD_ALERTS": { "title": "...", "detail": "..." },
      "DIAG_HEADWAY": { "title": "...", "detail": "..." },
      "DIAG_MEDIA": { "title": "...", "detail": "..." },
      "DIAG_CHARGING": { "title": "...", "detail": "..." },
      "DIAG_POWERTRAIN": { "title": "...", "detail": "..." },
      "DIAG_BATTERY": { "title": "...", "detail": "..." },
      "DIAG_TEMPS": { "title": "...", "detail": "..." },
      "DIAG_BRAKE_ECU": { "title": "...", "detail": "..." },
      "DIAG_CHASSIS": { "title": "...", "detail": "..." },
      "DIAG_UDS": { "title": "...", "detail": "..." }
    }
  }
}
```
Note: `cal` is populated when `mode == "cal"`, and `diag` is populated **only** when `mode == "diag"`.

## 5. Complete Settings Schema (65 Keys)

| Group | Key | Type | Default | Allowed Values / Range |
|---|---|---|---|---|
| Core | `language` | choice | `"auto"` | `auto`, `en`, `es`, `zh-CN`, `ru` |
| Core | `clusterSlotMode` | choice | `"panel_only"` | `panel_only`, `map_only`, `off` |
| Core | `hudMode` | choice | `"on"` | `on`, `off` |
| Core | `forceHud` | bool | `false` | `true`, `false` |
| Core | `driverProfileOwn` | bool | `false` | `true`, `false` (switches active BMW driver profile) |
| Core | `alertsEnabled` | bool | `true` | `true`, `false` |
| Core | `vehicle` | choice | `"auto"` | `auto`, `phev`, `ice`, `bev` |
| Cluster | `clusterLayout` | choice | `"auto"` | `auto`, `standard`, `m_compat` |
| Cluster | `clusterCallYield` | bool | `false` | `true`, `false` |
| Cluster | `widgetMedia` | bool | `true` | `true`, `false` |
| Cluster | `mediaShowAlbum` | bool | `false` | `true`, `false` |
| Cluster | `widgetEfficiency` | bool | `true` | `true`, `false` |
| Cluster | `widgetPerformance` | bool | `true` | `true`, `false` |
| Cluster | `widgetHealth` | bool | `true` | `true`, `false` |
| Cluster | `widgetOrder` | string | `"media,efficiency,performance,health"` | Comma-separated 4-item perm of `media,efficiency,performance,health` (normalizes legacy aliases) |
| Cluster | `widgetStartupMode` | choice | `"last_used"` | `last_used`, `first` |
| Cluster | `lastRightWidget` | string | `""` | `""`, `media`, `efficiency`, `performance`, `health`, `off` |
| Cluster | `belowSpeedLine1` | choice | `"efficiency"` | `efficiency`, `off` |
| Cluster | `belowSpeedLine2` | choice | `"power"` | `power`, `off` |
| Cluster | `gearDisplay` | choice | `"next_to_d"` | `next_to_d`, `below_speed`, `off` |
| Cluster | `cabinTempDisplay` | bool | `true` | `true`, `false` |
| Cluster | `hvSocGauge` | bool | `true` | `true`, `false` |
| Cluster | `iceChargeBar` | bool | `true` | `true`, `false` |
| Cluster | `tempGaugeOverlay` | choice | `"auto"` | `auto`, `coolant`, `oil`, `batt`, `off` |
| Cluster | `brakeIndicator` | choice | `"auto"` | `auto`, `bar_num`, `bar_only`, `off` |
| Cluster | `cornerLeftDisplay` | choice | `"auto"` | `auto`, `oil_cool`, `oil_gbx`, `oil`, `soc12`, `off` |
| Cluster | `cornerRightDisplay` | choice | `"auto"` | `auto`, `soc12`, `batt`, `hv_volts`, `oil`, `gbx`, `v12`, `iat`, `soc`, `off` |
| Cluster | `clusterNudgeX` | int | `0` | `-12..=12` (step 4) |
| Cluster | `clusterNudgeY` | int | `0` | `-12..=12` (step 4) |
| Cluster | `gearDigitX` | int | `1461` | `1429..=1463` (step 1) |
| Cluster | `gearDigitWarnAck` | bool | `false` | `true`, `false` |
| Map `0x100` | `mapLeftDisplay` | choice | `"auto"` | `auto`, `oil_cool`, `oil_gbx`, `oil`, `soc12`, `eff_power`, `hv_temp`, `off` |
| Map `0x100` | `mapRightDisplay` | choice | `"auto"` | `auto`, `soc12`, `batt`, `hv_volts`, `oil`, `gbx`, `v12`, `iat`, `soc`, `cabin`, `off` |
| Map `0x100` | `mapRightGear` | bool | `true` | `true`, `false` |
| Map `0x100` | `mapRightBrake` | choice | `"auto"` | `auto`, `bar_num`, `bar_only`, `off` |
| Map `0x100` | `mapLeftX` | int | `0` | `-48..=48` (step 4) |
| Map `0x100` | `mapLeftY` | int | `0` | `-48..=48` (step 4) |
| Map `0x100` | `mapRightX` | int | `0` | `-48..=48` (step 4) |
| Map `0x100` | `mapRightY` | int | `0` | `-48..=48` (step 4) |
| HUD | `hudNavMode` | choice | `"own_nav_minimap"` | `own_nav_keep`, `own_nav_minimap`, `yield_lanes`, `yield_route` |
| HUD | `hudNavAlerts` | choice | `"show_and_yield"` | `always_show`, `show_and_yield`, `yield_only` (alias `off` → `always_show`) |
| HUD | `hudHeadway` | choice | `"full"` | `full`, `compact`, `off` |
| HUD (v9) | `hudRightSlot` | choice | `"auto"` | `auto`, `power`, `rpm_boost`, `rpm_torque`, `hv_soc`, `oil_coolant`, `off` |
| HUD (v9) | `hudColorTheme` | choice | `"auto"` | `auto`, `platinum`, `cyan`, `amber`, `crimson` |
| HUD (v9) | `hudLeftYield` | choice | `"auto"` | `auto`, `always_yield`, `always_full` |
| HUD (compat) | `hudLine1` | choice | `"efficiency_gear"` | `efficiency_gear`, `efficiency`, `power_gear`, `gear`, `soc`, `soc12`, `headway`, `temps`, `off` |
| HUD (compat) | `hudLine2` | choice | `"power"` | `power`, `power_gear`, `gear`, `soc`, `soc12`, `soc_oil`, `headway`, `temps`, `off` |
| HUD (compat) | `hudLine3` | choice | `"auto"` | `auto`, `brake`, `soc`, `temps`, `soc_oil`, `soc12`, `headway`, `gear`, `off` |
| HUD | `hudNudgeX` | int | `0` | `-40..=40` (step 10) |
| HUD | `hudNudgeY` | int | `0` | `-40..=40` (step 10) |
| Alerts | `alertTires` | bool | `true` | `true`, `false` |
| Alerts | `alertThermals` | bool | `true` | `true`, `false` |
| Alerts | `alertElectrical` | bool | `true` | `true`, `false` |
| Alerts | `alertBrakes` | bool | `true` | `true`, `false` |
| Alerts | `alertColdRpm` | bool | `false` | `true`, `false` |
| Alerts | `coldOilC` | int | `75` | `65..=85` |
| Alerts | `oilWarnC` | int | `118` | `105..=135` |
| Alerts | `coolantWarnC` | int | `108` | `95..=120` |
| Alerts | `gearboxWarnC` | int | `105` | `90..=125` |
| Units | `unitSystem` | choice | `"auto"` | `auto`, `us`, `metric`, `uk` |
| Units | `tempUnit` | choice | `"auto"` | `auto`, `F`, `C` |
| Units | `evEffUnit` | choice | `"auto"` | `auto`, `mi_kwh`, `kwh_100km`, `wh_mi` |
| Units | `fuelEffUnit` | choice | `"auto"` | `auto`, `mpg_us`, `mpg_uk`, `l_100km`, `km_l` |
| Units | `pressUnit` | choice | `"auto"` | `auto`, `psi`, `bar` |
| Demo | `demo` | choice | `"auto"` | `auto`, `phev`, `charging`, `ice`, `bev`, `off` |

## 6. Persistent Storage & One-Time Migration

- **Canonical data directory**: `/var/opt/cluster-plus/data/` (mode `2750`, owner `hmi_5000:tm_oap_app`).
- **Files**: `settings.json`, `driver_profiles.json`, `backdrop_calibration.json`, `vehicle_profile.json`, `cluster_plus.log` (+ `.1`), `hud-alerts.jsonl`, `brake-probe.log`.
- **First-boot migration**: If `<dataDir>/settings.json` does not exist, scan `/var/opt/public/oap/oap_*/data/settings.json` for Cluster+ signature keys (`clusterSlotMode`, `belowSpeedLine1`, `gearDigitX`, `widgetOrder` or ≥ 2 legacy Cluster+ keys) and copy `settings.json`, `driver_profiles.json`, `backdrop_calibration.json`, and `vehicle_profile.json` without overwriting existing files.
