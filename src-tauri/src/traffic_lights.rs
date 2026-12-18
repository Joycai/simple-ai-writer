//! Dynamic macOS traffic-light positioning inside our 46px custom titlebar.
//!
//! `tauri.conf.json` configures `titleBarStyle: "Overlay"` without an
//! `NSToolbar`, so AppKit lays out the window buttons for a standard ~32pt
//! titlebar (`center_y ≈ 16pt`, `x = 9pt`), sitting ~7pt above our 46px
//! `TitleBar` center (`23pt`). Static `trafficLightPosition` in `tao` also
//! computes `titlebar_h = close.height + y` without accounting for
//! `close.origin.y` (which varies across macOS versions, e.g. 6pt on 14/15 vs
//! 9pt on 26+) and is reset by AppKit on window resize.
//!
//! Measuring the live `CloseButton` frame and computing the target
//! `NSTitlebarContainerView` height keeps the buttons vertically centered at
//! `23pt` (`x = 16pt`) across macOS releases, and re-applying on resize / title
//! change / fullscreen exit prevents AppKit from snapping them back.

use objc2::MainThreadMarker;
use objc2_app_kit::{NSWindow, NSWindowButton, NSWindowStyleMask};
use objc2_foundation::NSPoint;

/// Matches `--titlebar-height` in `src/styles/tokens.css`.
pub const TITLEBAR_HEIGHT: f64 = 46.0;

/// Horizontal inset for the leftmost (close) button, matching the ~16pt top
/// inset on macOS 26+ for concentric corners.
pub const TRAFFIC_LIGHT_X: f64 = 16.0;

/// Computes the `NSTitlebarContainerView` height needed to vertically center
/// the standard window buttons within `titlebar_height`.
pub(crate) fn titlebar_container_height(
    titlebar_height: f64,
    button_origin_y: f64,
    button_height: f64,
) -> f64 {
    (titlebar_height / 2.0 + button_origin_y + button_height / 2.0).min(titlebar_height)
}

/// Computes the horizontal origin for `[close, miniaturize, zoom]` given the
/// leftmost origin and AppKit's inter-button stride.
pub(crate) fn button_origins_x(left_x: f64, space_between: f64) -> [f64; 3] {
    [left_x, left_x + space_between, left_x + 2.0 * space_between]
}

/// Applies the custom traffic-light layout immediately when called on the main
/// thread, or schedules it onto the main thread otherwise.
pub fn apply_window<R: tauri::Runtime>(window: &tauri::Window<R>) {
    if MainThreadMarker::new().is_some() {
        apply_on_main(window);
    } else {
        schedule_apply(window);
    }
}

/// Dispatches traffic-light positioning onto the main thread so it runs after
/// queued AppKit operations such as `window.set_title(...)`.
pub fn schedule_apply<R: tauri::Runtime>(window: &tauri::Window<R>) {
    let w = window.clone();
    let _ = window.run_on_main_thread(move || apply_on_main(&w));
}

fn apply_on_main<R: tauri::Runtime>(window: &tauri::Window<R>) {
    let Ok(ns_ptr) = window.ns_window() else {
        return;
    };
    if ns_ptr.is_null() {
        return;
    }

    // SAFETY: Running on the AppKit main thread (`MainThreadMarker` or
    // `run_on_main_thread`), and `ns_ptr` is the live `NSWindow` for `window`.
    unsafe {
        let ns_window: &NSWindow = &*ns_ptr.cast();
        if ns_window
            .styleMask()
            .contains(NSWindowStyleMask::FullScreen)
        {
            return;
        }

        let Some(close) = ns_window.standardWindowButton(NSWindowButton::CloseButton) else {
            return;
        };
        let Some(mini) = ns_window.standardWindowButton(NSWindowButton::MiniaturizeButton) else {
            return;
        };
        let Some(zoom) = ns_window.standardWindowButton(NSWindowButton::ZoomButton) else {
            return;
        };

        let Some(titlebar_view) = close.superview() else {
            return;
        };
        let Some(container) = titlebar_view.superview() else {
            return;
        };

        let close_rect = close.frame();
        let mini_rect = mini.frame();
        let space_between = mini_rect.origin.x - close_rect.origin.x;
        if space_between <= 0.0 || close_rect.size.height <= 0.0 {
            return;
        }

        let target_height =
            titlebar_container_height(TITLEBAR_HEIGHT, close_rect.origin.y, close_rect.size.height);
        let mut container_rect = container.frame();
        container_rect.size.height = target_height;
        container_rect.origin.y = ns_window.frame().size.height - target_height;
        container.setFrame(container_rect);

        let origins_x = button_origins_x(TRAFFIC_LIGHT_X, space_between);
        for (button, x) in [&close, &mini, &zoom].into_iter().zip(origins_x) {
            let origin = NSPoint::new(x, button.frame().origin.y);
            button.setFrameOrigin(origin);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn centers_buttons_across_macos_versions() {
        // macOS 26/27: close button frame has origin.y = 9.0, height = 14.0.
        let h_new = titlebar_container_height(46.0, 9.0, 14.0);
        assert_eq!(h_new, 39.0);
        // top = 39 - (9 + 14) = 16, center = 39 - (9 + 7) = 23, bottom = 30
        assert_eq!(h_new - (9.0 + 7.0), 23.0);

        // macOS 14/15: close button frame has origin.y = 6.0, height = 16.0.
        let h_legacy = titlebar_container_height(46.0, 6.0, 16.0);
        assert_eq!(h_legacy, 37.0);
        // top = 37 - (6 + 16) = 15, center = 37 - (6 + 8) = 23, bottom = 31
        assert_eq!(h_legacy - (6.0 + 8.0), 23.0);
    }

    #[test]
    fn clamps_container_height_to_titlebar_height() {
        assert_eq!(titlebar_container_height(46.0, 20.0, 16.0), 46.0);
    }

    #[test]
    fn computes_horizontal_origins_from_stride() {
        assert_eq!(button_origins_x(16.0, 23.0), [16.0, 39.0, 62.0]);
        assert_eq!(button_origins_x(16.0, 20.0), [16.0, 36.0, 56.0]);
    }
}
