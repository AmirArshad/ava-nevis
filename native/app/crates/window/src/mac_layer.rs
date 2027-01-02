//! The copies of the window that the Mac keeps, 15 MB each at 1200 × 800 and 31 MB each on a large one.
#![allow(unsafe_code, reason = "AppKit gives the layer of a view only as a raw pointer")]
use gpui_kit::Window;
use objc2::rc::{Retained, autoreleasepool};
use objc2_app_kit::NSView;
use objc2_core_foundation::CGSize;
use objc2_quartz_core::{CAMetalLayer, CATransaction};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};

fn layer_of(window: &Window) -> Option<Retained<CAMetalLayer>> {
    let RawWindowHandle::AppKit(handle) = HasWindowHandle::window_handle(window).ok()?.as_raw() else {
        return None;
    };
    // SAFETY: the handle is borrowed from an open window, and GPUI windows live on the main thread, where this runs.
    let view: &NSView = unsafe { handle.ns_view.cast().as_ref() };
    view.layer()?.downcast().ok()
}

/// GPUI allows three copies. Two draw as smoothly on a screen with 120 pictures a second (measured 2027-01-02).
pub fn keep_two_copies(window: &Window) {
    if let Some(layer) = layer_of(window) {
        layer.setMaximumDrawableCount(2);
    }
}

/// Keeps only the copy on the screen. The next frame makes a new one, which takes less than a millisecond.
pub fn let_go_of_spare_copies(window: &Window) {
    if let Some(layer) = layer_of(window) {
        empty(&layer);
    }
}

/// A layer forgets its spare copies when a copy of another size is taken. The one on the screen stays there, because
/// the small one is never shown. GPUI draws on this thread too and holds no copy between two frames.
fn empty(layer: &CAMetalLayer) {
    let size = layer.drawableSize();
    if size.width <= 1. || size.height <= 1. {
        return;
    }
    autoreleasepool(|_| {
        CATransaction::begin();
        CATransaction::setDisableActions(true);
        layer.setDrawableSize(CGSize { width: 1., height: 1. });
        autoreleasepool(|_| drop(layer.nextDrawable()));
        layer.setDrawableSize(size);
        CATransaction::commit();
    });
}

#[cfg(test)]
mod tests {
    use objc2_metal::{MTLCreateSystemDefaultDevice, MTLDevice as _, MTLTexture as _};
    use objc2_quartz_core::CAMetalDrawable as _;

    use super::*;

    /// A layer that is on no screen hands out copies too, and the graphics device tells what they take.
    #[test]
    fn the_spare_copies_go_and_the_size_stays() {
        let Some(device) = MTLCreateSystemDefaultDevice() else {
            return; // A virtual Mac without a graphics device.
        };
        let layer = CAMetalLayer::new();
        layer.setDevice(Some(&device));
        layer.setDrawableSize(CGSize {
            width: 2400.,
            height: 1600.,
        });
        let before = device.currentAllocatedSize();
        autoreleasepool(|_| {
            let held: Vec<_> = (0..3).filter_map(|_| layer.nextDrawable()).collect();
            assert!(held.iter().all(|copy| copy.texture().width() == 2400));
        });
        let copy = 2400 * 1600 * 4;
        assert!(
            device.currentAllocatedSize() >= before + 2 * copy,
            "this test needs spare copies"
        );
        empty(&layer);
        assert!(device.currentAllocatedSize() < before + copy, "a spare copy stayed");
        assert_eq!(
            layer.drawableSize(),
            CGSize {
                width: 2400.,
                height: 1600.
            }
        );
    }
}
