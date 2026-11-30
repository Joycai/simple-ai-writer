#[cfg(any(target_os = "macos", target_os = "windows"))]
const RED_DOT: &[u8] = include_bytes!("../icons/ai-task-dot.png");

#[tauri::command]
pub fn set_ai_task_badge(window: tauri::WebviewWindow, visible: bool) -> Result<(), String> {
    if window.label() != "main" {
        return Err("AI task badge is only available to the main window".into());
    }

    #[cfg(target_os = "windows")]
    {
        let image = visible
            .then(|| tauri::image::Image::from_bytes(RED_DOT))
            .transpose()
            .map_err(|error| error.to_string())?;
        window
            .set_overlay_icon(image)
            .map_err(|error| error.to_string())
    }

    #[cfg(target_os = "macos")]
    {
        set_dock_dot(visible)
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = visible;
        Ok(())
    }
}

#[cfg(target_os = "macos")]
fn set_dock_dot(visible: bool) -> Result<(), String> {
    use objc2::{AnyThread, MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{NSApplication, NSImage, NSImageScaling, NSImageView};
    use objc2_foundation::{NSData, NSPoint, NSRect, NSSize};

    let mtm = MainThreadMarker::new().ok_or("Dock updates require the main thread")?;
    let app = NSApplication::sharedApplication(mtm);
    let tile = app.dockTile();
    if visible {
        let size = tile.size();
        let icon =
            NSImageView::initWithFrame(NSImageView::alloc(mtm), NSRect::new(NSPoint::ZERO, size));
        let app_icon = app
            .applicationIconImage()
            .ok_or("Missing application icon")?;
        icon.setImage(Some(&app_icon));
        icon.setImageScaling(NSImageScaling::ScaleProportionallyUpOrDown);

        let dot_image = NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(RED_DOT))
            .ok_or("Invalid badge image")?;
        let diameter = size.width.min(size.height) * 0.27;
        let inset = diameter * 0.12;
        let dot = NSImageView::initWithFrame(
            NSImageView::alloc(mtm),
            NSRect::new(
                NSPoint::new(
                    size.width - diameter - inset,
                    size.height - diameter - inset,
                ),
                NSSize::new(diameter, diameter),
            ),
        );
        dot.setImage(Some(&dot_image));
        dot.setImageScaling(NSImageScaling::ScaleProportionallyUpOrDown);
        icon.addSubview(&dot);
        tile.setContentView(Some(&icon));
    } else {
        tile.setContentView(None);
    }
    tile.display();
    Ok(())
}
