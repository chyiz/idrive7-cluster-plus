//! Phase N2 Domain Engines & Telemetry Runtime (`SignalHub`, `SleepGuard`, `VehicleProfile`,
//! `EfficiencyTracker`, `MediaTracker`, `NavTracker`, `HudAlertTracker`, `HudLeftYieldTracker`,
//! `WarmupTracker`, `Units`, `PerfSampler`).

pub mod efficiency;
pub mod hud_alerts;
pub mod hud_yield;
pub mod media;
pub mod nav;
pub mod perf_sampler;
pub mod signal_hub;
pub mod sleep_guard;
pub mod units;
pub mod vehicle_profile;
pub mod warmup;

use std::env;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::config::Settings;
use crate::domain::signal_hub::SignalHub;
use crate::logger::DaemonLogger;
use crate::someip::ffi::VsomeipTransport;
use crate::someip::schema::{SomeipCatalog, DEFAULT_MGU_CATALOG_PATH};
use crate::someip::transport::SomeipTransport;
use crate::types::RenderSnapshot;

/// Domain runtime façade consumed by `main.rs` and `ipc.rs`.
pub struct DomainRuntime {
    hub: SignalHub,
    last_now_ms: u64,
}

impl DomainRuntime {
    /// Production constructor: loads `/etc/oap/someip/someip-interfaces.json` (or
    /// `CLUSTER_SOMEIP_CATALOG` override) and opens `VsomeipTransport` via `dlopen(libvsomeip3.so.3)`.
    /// Falls back cleanly to offline/demo mode when running off-car (e.g. macOS host tests).
    pub fn new(settings: &Settings, data_dir: &Path, logger: Arc<DaemonLogger>) -> Self {
        let catalog_path = env::var("CLUSTER_SOMEIP_CATALOG")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from(DEFAULT_MGU_CATALOG_PATH));

        let catalog = if catalog_path.exists() {
            match SomeipCatalog::from_file_for_manifest(&catalog_path) {
                Ok(c) => {
                    logger.info(&format!(
                        "loaded SOME/IP catalog from {} ({} interfaces, {} datatypes)",
                        catalog_path.display(),
                        c.interfaces.len(),
                        c.datatypes.len()
                    ));
                    Some(Arc::new(c))
                }
                Err(e) => {
                    logger.warn(&format!(
                        "failed to parse SOME/IP catalog {}: {e}",
                        catalog_path.display()
                    ));
                    None
                }
            }
        } else {
            logger.info(&format!(
                "SOME/IP catalog {} not found; running in offline/demo mode",
                catalog_path.display()
            ));
            None
        };

        let disable_vsomeip = env::var("CLUSTER_NO_VSOMEIP")
            .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
            .unwrap_or(false);

        let transport: Option<Arc<dyn SomeipTransport>> = if catalog.is_some() && !disable_vsomeip {
            let lib_override = env::var("CLUSTER_VSOMEIP_LIB").ok();
            match VsomeipTransport::open("cluster-plusd", lib_override.as_deref()) {
                Ok(t) => {
                    logger.info("vsomeip transport opened via dlopen");
                    Some(Arc::new(t))
                }
                Err(e) => {
                    logger.info(&format!(
                        "vsomeip transport unavailable ({e}); running in offline/demo mode"
                    ));
                    None
                }
            }
        } else {
            None
        };

        Self::with_transport(catalog, transport, settings, data_dir, logger)
    }

    /// Test & custom-transport constructor injecting any `SomeipCatalog` + `SomeipTransport`.
    pub fn with_transport(
        catalog: Option<Arc<SomeipCatalog>>,
        transport: Option<Arc<dyn SomeipTransport>>,
        settings: &Settings,
        data_dir: &Path,
        logger: Arc<DaemonLogger>,
    ) -> Self {
        let mut hub = SignalHub::new(catalog, transport, data_dir, logger);
        hub.sync_demand(settings, false, 0);
        Self {
            hub,
            last_now_ms: 0,
        }
    }

    pub fn hub(&self) -> &SignalHub {
        &self.hub
    }

    pub fn hub_mut(&mut self) -> &mut SignalHub {
        &mut self.hub
    }

    pub fn sync_demand(&mut self, settings: &Settings, diag_visible: bool) {
        self.hub.sync_demand(settings, diag_visible, self.last_now_ms);
    }

    pub fn poll_driver_profile_change(&mut self) -> Option<String> {
        self.hub.poll_driver_profile_change()
    }

    pub fn trigger_uds_read(&mut self) -> bool {
        self.hub.trigger_uds_read(self.last_now_ms)
    }

    pub fn start_probe(&mut self, duration_sec: u32, now_ms: u64) -> (u32, String) {
        self.last_now_ms = now_ms;
        self.hub.start_probe(duration_sec, now_ms)
    }

    pub fn snapshot(&mut self, settings: &Settings, now_ms: u64) -> RenderSnapshot {
        self.last_now_ms = now_ms;
        self.hub.build_snapshot(settings, now_ms)
    }

    pub fn stop(&mut self) {
        self.hub.stop();
    }
}
