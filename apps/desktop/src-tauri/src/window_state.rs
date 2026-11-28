use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::{
    LogicalSize, PhysicalPosition, PhysicalSize, Position, Size, WebviewWindow, WindowEvent,
};
use vsplit_core::config::{load_app_config, save_app_config};
use vsplit_core::schemas::app_config::{AppConfig, WindowState};

pub const DEFAULT_WINDOW_WIDTH: u32 = 1240;
pub const DEFAULT_WINDOW_HEIGHT: u32 = 820;
const MIN_VALID_WIDTH: u32 = 400;
const MIN_VALID_HEIGHT: u32 = 300;
const OFFSCREEN_SENTINEL: i32 = -16_000;
const DEBOUNCE_DURATION: Duration = Duration::from_millis(500);
const RESTORE_GRACE_DURATION: Duration = Duration::from_millis(400);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolvedGeometry {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
    pub centered_fallback: bool,
}

impl ResolvedGeometry {
    pub fn into_window_state(self) -> WindowState {
        WindowState {
            x: self.x,
            y: self.y,
            width: self.width,
            height: self.height,
            maximized: self.maximized,
        }
    }
}

/// Validate a saved `WindowState` against connected monitors.
///
/// - Returns `None` if the saved dimensions are unusable.
/// - If the saved window's top bar is visibly reachable on any monitor, preserves
///   its position and clamps dimensions to that monitor.
/// - Otherwise (e.g. a secondary monitor was disconnected), preserves dimensions
///   (clamped to the primary monitor) and centers the window on the primary monitor.
pub fn resolve_window_geometry(
    saved: &WindowState,
    monitors: &[MonitorRect],
) -> Option<ResolvedGeometry> {
    if saved.width < MIN_VALID_WIDTH || saved.height < MIN_VALID_HEIGHT {
        return None;
    }

    if monitors.is_empty() {
        if saved.x <= OFFSCREEN_SENTINEL || saved.y <= OFFSCREEN_SENTINEL {
            return None;
        }
        return Some(ResolvedGeometry {
            x: saved.x,
            y: saved.y,
            width: saved.width,
            height: saved.height,
            maximized: saved.maximized,
            centered_fallback: false,
        });
    }

    let mut best_monitor: Option<(i64, MonitorRect)> = None;
    let win_left = i64::from(saved.x);
    let win_right = win_left + i64::from(saved.width);
    let min_visible_x = i64::from(saved.width.min(100));

    for &mon in monitors {
        if mon.width == 0 || mon.height == 0 {
            continue;
        }
        let mon_left = i64::from(mon.x);
        let mon_right = mon_left + i64::from(mon.width);
        let mon_top = i64::from(mon.y);
        let mon_bottom = mon_top + i64::from(mon.height);

        let overlap_x = (win_right.min(mon_right) - win_left.max(mon_left)).max(0);
        let win_top = i64::from(saved.y);
        // Require the top bar to be reachable (not above the monitor or buried under the bottom edge).
        let titlebar_reachable = win_top >= mon_top - 16 && win_top <= mon_bottom - 40;

        if overlap_x >= min_visible_x && titlebar_reachable {
            match best_monitor {
                Some((best_overlap, _)) if best_overlap >= overlap_x => {}
                _ => best_monitor = Some((overlap_x, mon)),
            }
        }
    }

    if let Some((_, mon)) = best_monitor {
        let width = saved.width.min(mon.width);
        let height = saved.height.min(mon.height);
        return Some(ResolvedGeometry {
            x: saved.x,
            y: saved.y,
            width,
            height,
            maximized: saved.maximized,
            centered_fallback: false,
        });
    }

    // Off-screen or disconnected monitor fallback: center on primary monitor (`monitors[0]`).
    let primary = monitors[0];
    if primary.width == 0 || primary.height == 0 {
        return None;
    }
    let width = saved.width.min(primary.width);
    let height = saved.height.min(primary.height);
    let offset_x = ((i64::from(primary.width) - i64::from(width)) / 2).max(0) as i32;
    let offset_y = ((i64::from(primary.height) - i64::from(height)) / 2).max(0) as i32;

    Some(ResolvedGeometry {
        x: primary.x.saturating_add(offset_x),
        y: primary.y.saturating_add(offset_y),
        width,
        height,
        maximized: saved.maximized,
        centered_fallback: true,
    })
}

struct TrackerInner {
    remember_enabled: bool,
    current: Option<WindowState>,
    last_persisted: Option<WindowState>,
    ignore_events_until: Instant,
}

pub struct WindowTracker {
    inner: Mutex<TrackerInner>,
    save_gen: AtomicU64,
}

impl WindowTracker {
    pub fn new(app_cfg: &AppConfig) -> Self {
        Self {
            inner: Mutex::new(TrackerInner {
                remember_enabled: app_cfg.remember_window_state,
                current: app_cfg.window.clone(),
                last_persisted: app_cfg.window.clone(),
                ignore_events_until: Instant::now(),
            }),
            save_gen: AtomicU64::new(0),
        }
    }

    /// Restore persisted window geometry (if enabled and valid) before making the window visible.
    pub fn restore_and_show(&self, window: &WebviewWindow) {
        let (remember, saved) = {
            let guard = self.inner.lock().unwrap();
            (guard.remember_enabled, guard.current.clone())
        };

        let mut restored = false;
        if remember {
            if let Some(ref saved_state) = saved {
                let monitors = collect_monitors(window);
                if let Some(geo) = resolve_window_geometry(saved_state, &monitors) {
                    {
                        let mut guard = self.inner.lock().unwrap();
                        guard.ignore_events_until = Instant::now() + RESTORE_GRACE_DURATION;
                        guard.current = Some(geo.into_window_state());
                    }

                    // Position first so Windows applies the target monitor's DPI before sizing.
                    let _ = window
                        .set_position(Position::Physical(PhysicalPosition::new(geo.x, geo.y)));
                    let _ =
                        window.set_size(Size::Physical(PhysicalSize::new(geo.width, geo.height)));
                    if geo.maximized {
                        let _ = window.maximize();
                    }
                    restored = true;
                    tracing::debug!(
                        x = geo.x,
                        y = geo.y,
                        width = geo.width,
                        height = geo.height,
                        maximized = geo.maximized,
                        centered_fallback = geo.centered_fallback,
                        "restored main window geometry"
                    );
                }
            }
        }

        let _ = window.show();

        // If no saved state was restored, seed `current` from initial bounds so a subsequent
        // maximize still preserves sensible normal-window bounds.
        if !restored {
            self.capture_current(window, true);
        }
    }

    pub fn on_window_event(self: &Arc<Self>, window: &WebviewWindow, event: &WindowEvent) {
        match event {
            WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                if !self.capture_current(window, false) {
                    return;
                }
                let gen = self.save_gen.fetch_add(1, Ordering::SeqCst) + 1;
                let tracker = Arc::clone(self);
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(DEBOUNCE_DURATION).await;
                    if tracker.save_gen.load(Ordering::SeqCst) == gen {
                        tracker.flush();
                    }
                });
            }
            WindowEvent::CloseRequested { .. } => {
                let _ = self.capture_current(window, false);
                self.flush();
            }
            _ => {}
        }
    }

    /// Update the `remember_window_state` preference at runtime.
    /// If enabled and no geometry has been persisted yet, snapshots and saves the current window.
    pub fn set_remember_enabled(&self, enabled: bool, window: Option<&WebviewWindow>) {
        let should_capture = {
            let mut guard = self.inner.lock().unwrap();
            let was_enabled = guard.remember_enabled;
            guard.remember_enabled = enabled;
            enabled && (!was_enabled || guard.last_persisted.is_none())
        };
        if should_capture {
            if let Some(win) = window {
                self.capture_current(win, true);
                self.flush();
            }
        }
    }

    /// Reset the main window to its default size and centered position, and clear saved geometry.
    pub fn reset_window(&self, window: &WebviewWindow) -> Result<AppConfig, String> {
        {
            let mut guard = self.inner.lock().unwrap();
            guard.ignore_events_until = Instant::now() + RESTORE_GRACE_DURATION;
            guard.current = None;
            guard.last_persisted = None;
        }
        // Cancel any pending debounced save.
        self.save_gen.fetch_add(1, Ordering::SeqCst);

        if window.is_maximized().unwrap_or(false) {
            let _ = window.unmaximize();
        }
        let _ = window.set_size(Size::Logical(LogicalSize::new(
            f64::from(DEFAULT_WINDOW_WIDTH),
            f64::from(DEFAULT_WINDOW_HEIGHT),
        )));
        let _ = window.center();

        let mut cfg = load_app_config().unwrap_or_default();
        cfg.window = None;
        save_app_config(&cfg).map_err(|e| e.to_string())?;
        Ok(cfg)
    }

    /// Persist the latest tracked window geometry to `app.toml` if it changed.
    pub fn flush(&self) {
        let target = {
            let guard = self.inner.lock().unwrap();
            if !guard.remember_enabled {
                return;
            }
            match &guard.current {
                Some(cur) if guard.last_persisted.as_ref() != Some(cur) => cur.clone(),
                _ => return,
            }
        };

        let mut cfg = load_app_config().unwrap_or_default();
        if !cfg.remember_window_state {
            return;
        }
        cfg.window = Some(target.clone());
        match save_app_config(&cfg) {
            Ok(()) => {
                let mut guard = self.inner.lock().unwrap();
                guard.last_persisted = Some(target);
            }
            Err(err) => {
                tracing::warn!(error = %err, "failed to persist window geometry to app.toml");
            }
        }
    }

    /// Snapshot the window's current geometry into memory.
    /// Returns `true` if `current` changed and should be scheduled for persistence.
    fn capture_current(&self, window: &WebviewWindow, ignore_grace: bool) -> bool {
        {
            let guard = self.inner.lock().unwrap();
            if !guard.remember_enabled {
                return false;
            }
            if !ignore_grace && Instant::now() < guard.ignore_events_until {
                return false;
            }
        }

        if window.is_minimized().unwrap_or(false) {
            return false;
        }

        let maximized = window.is_maximized().unwrap_or(false);
        let mut guard = self.inner.lock().unwrap();
        if !guard.remember_enabled {
            return false;
        }

        let next = if maximized {
            // Preserve the last normal (unmaximized) position and size so unmaximizing
            // after restart restores the user's normal window bounds.
            let base = guard.current.clone().unwrap_or(WindowState {
                x: 0,
                y: 0,
                width: DEFAULT_WINDOW_WIDTH,
                height: DEFAULT_WINDOW_HEIGHT,
                maximized: true,
            });
            WindowState {
                maximized: true,
                ..base
            }
        } else {
            let Ok(pos) = window.outer_position() else {
                return false;
            };
            let Ok(size) = window.inner_size() else {
                return false;
            };
            if size.width < MIN_VALID_WIDTH
                || size.height < MIN_VALID_HEIGHT
                || pos.x <= OFFSCREEN_SENTINEL
                || pos.y <= OFFSCREEN_SENTINEL
            {
                return false;
            }
            WindowState {
                x: pos.x,
                y: pos.y,
                width: size.width,
                height: size.height,
                maximized: false,
            }
        };

        if guard.current.as_ref() == Some(&next) {
            return false;
        }
        guard.current = Some(next);
        true
    }
}

fn collect_monitors(window: &WebviewWindow) -> Vec<MonitorRect> {
    let mut rects = Vec::new();
    let primary_rect = window
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| MonitorRect {
            x: m.position().x,
            y: m.position().y,
            width: m.size().width,
            height: m.size().height,
        });

    if let Some(p) = primary_rect {
        rects.push(p);
    }

    if let Ok(available) = window.available_monitors() {
        for m in available {
            let r = MonitorRect {
                x: m.position().x,
                y: m.position().y,
                width: m.size().width,
                height: m.size().height,
            };
            if !rects.contains(&r) {
                rects.push(r);
            }
        }
    }
    rects
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mon(x: i32, y: i32, width: u32, height: u32) -> MonitorRect {
        MonitorRect {
            x,
            y,
            width,
            height,
        }
    }

    #[test]
    fn restores_valid_position_on_primary_monitor() {
        let monitors = [mon(0, 0, 1920, 1080)];
        let saved = WindowState {
            x: 150,
            y: 90,
            width: 1280,
            height: 800,
            maximized: false,
        };
        let resolved = resolve_window_geometry(&saved, &monitors).unwrap();
        assert_eq!(resolved.x, 150);
        assert_eq!(resolved.y, 90);
        assert_eq!(resolved.width, 1280);
        assert_eq!(resolved.height, 800);
        assert!(!resolved.maximized);
        assert!(!resolved.centered_fallback);
    }

    #[test]
    fn restores_on_secondary_monitor_with_negative_x() {
        let monitors = [mon(0, 0, 1920, 1080), mon(-1920, 0, 1920, 1080)];
        let saved = WindowState {
            x: -1600,
            y: 120,
            width: 1400,
            height: 900,
            maximized: true,
        };
        let resolved = resolve_window_geometry(&saved, &monitors).unwrap();
        assert_eq!(resolved.x, -1600);
        assert_eq!(resolved.y, 120);
        assert_eq!(resolved.width, 1400);
        assert_eq!(resolved.height, 900);
        assert!(resolved.maximized);
        assert!(!resolved.centered_fallback);
    }

    #[test]
    fn centers_on_primary_when_secondary_monitor_disconnected() {
        let monitors = [mon(0, 0, 1920, 1080)];
        let saved = WindowState {
            x: 2400,
            y: 100,
            width: 1200,
            height: 800,
            maximized: false,
        };
        let resolved = resolve_window_geometry(&saved, &monitors).unwrap();
        assert!(resolved.centered_fallback);
        assert_eq!(resolved.x, 360);
        assert_eq!(resolved.y, 140);
        assert_eq!(resolved.width, 1200);
        assert_eq!(resolved.height, 800);
    }

    #[test]
    fn clamps_oversized_window_to_monitor_dimensions() {
        let monitors = [mon(0, 0, 1366, 768)];
        let saved = WindowState {
            x: 20,
            y: 20,
            width: 2560,
            height: 1440,
            maximized: false,
        };
        let resolved = resolve_window_geometry(&saved, &monitors).unwrap();
        assert!(!resolved.centered_fallback);
        assert_eq!(resolved.width, 1366);
        assert_eq!(resolved.height, 768);
    }

    #[test]
    fn rejects_invalid_or_minimized_dimensions() {
        let monitors = [mon(0, 0, 1920, 1080)];
        let zero = WindowState {
            x: -32000,
            y: -32000,
            width: 0,
            height: 0,
            maximized: false,
        };
        assert!(resolve_window_geometry(&zero, &monitors).is_none());

        let tiny = WindowState {
            x: 100,
            y: 100,
            width: 200,
            height: 200,
            maximized: false,
        };
        assert!(resolve_window_geometry(&tiny, &monitors).is_none());
    }

    #[test]
    fn recenters_when_titlebar_is_offscreen_vertically() {
        let monitors = [mon(0, 0, 1920, 1080)];
        let below = WindowState {
            x: 100,
            y: 1070,
            width: 1000,
            height: 700,
            maximized: false,
        };
        let resolved = resolve_window_geometry(&below, &monitors).unwrap();
        assert!(resolved.centered_fallback);
        assert_eq!(resolved.x, 460);
        assert_eq!(resolved.y, 190);
    }
}
