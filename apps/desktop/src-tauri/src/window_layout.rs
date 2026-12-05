/// Logical dimensions: Windows/WebView own per-monitor physical pixel scaling.
pub fn initial_size(width: f64, height: f64) -> (f64, f64, f64, f64) {
    let available_width = (width - 24.0).max(1.0);
    let available_height = (height - 24.0).max(1.0);
    (
        1280.0_f64.min(available_width),
        800.0_f64.min(available_height),
        720.0_f64.min(available_width),
        480.0_f64.min(available_height),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fits_work_area_in_logical_units() {
        assert_eq!(initial_size(1920.0, 1040.0), (1280.0, 800.0, 720.0, 480.0));
        // A 1920x1080 panel at 200% may offer fewer than 540 logical pixels.
        assert_eq!(initial_size(960.0, 500.0), (936.0, 476.0, 720.0, 476.0));
        let (width, height, min_width, min_height) = initial_size(640.0, 400.0);
        assert!(width <= 640.0 && height <= 400.0 && min_width <= width && min_height <= height);
    }
}
