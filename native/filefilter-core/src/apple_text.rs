use std::ptr::null_mut;

use objc2::{AnyThread, ClassType, available, rc::autoreleasepool};
use objc2_app_kit::NSImage;
use objc2_core_ml::MLCPUComputeDevice;
use objc2_foundation::{NSArray, NSData, NSDictionary, NSObjectProtocol, NSSize, NSString};
use objc2_pdf_kit::{PDFDisplayBox, PDFDocument, PDFPage};
use objc2_vision::{VNImageRequestHandler, VNRecognizeTextRequest, VNRequestTextRecognitionLevel};

fn recognize(handler: &VNImageRequestHandler) -> String {
    let request = VNRecognizeTextRequest::new();
    request.setRecognitionLevel(VNRequestTextRecognitionLevel::Accurate);
    request.setRecognitionLanguages(&NSArray::from_retained_slice(&[
        NSString::from_str("zh-Hans"),
        NSString::from_str("en-US"),
    ]));
    request.setUsesLanguageCorrection(true);
    // Isolated workers use CPU inference to avoid recompiling Neural
    // Engine graphs for each newly signed extractor binary.
    if available!(macos = 14.0) {
        if let Ok(stages) = unsafe { request.supportedComputeStageDevicesAndReturnError() } {
            let (keys, devices) = stages.to_vecs();
            for (stage, devices) in keys.iter().zip(devices) {
                if let Some(cpu) = devices
                    .to_vec()
                    .into_iter()
                    .find(|device| device.isKindOfClass(MLCPUComputeDevice::class()))
                {
                    unsafe { request.setComputeDevice_forComputeStage(Some(&cpu), stage) };
                }
            }
        }
    } else {
        #[allow(deprecated)]
        unsafe {
            request.setUsesCPUOnly(true)
        };
    }
    let requests = NSArray::from_retained_slice(&[request.clone().into_super().into_super()]);
    if handler.performRequests_error(&requests).is_err() {
        return String::new();
    }
    request.results().map_or_else(String::new, |observations| {
        observations
            .to_vec()
            .iter()
            .filter_map(|line| {
                line.topCandidates(1)
                    .firstObject()
                    .map(|candidate| candidate.string().to_string())
            })
            .collect::<Vec<_>>()
            .join("\n")
    })
}

pub(crate) fn image_text(bytes: &[u8]) -> String {
    autoreleasepool(|_| unsafe {
        let data = NSData::with_bytes(bytes);
        let Some(image) = NSImage::initWithData(NSImage::alloc(), &data) else {
            return String::new();
        };
        let Some(image) = image.CGImageForProposedRect_context_hints(null_mut(), None, None) else {
            return String::new();
        };
        let handler = VNImageRequestHandler::initWithCGImage_options(
            VNImageRequestHandler::alloc(),
            &image,
            &NSDictionary::new(),
        );
        recognize(&handler)
    })
}

fn page_lines(page: &PDFPage) -> String {
    let mut runs = unsafe {
        let crop = page.boundsForBox(PDFDisplayBox::CropBox);
        let Some(selection) = page.selectionForRect(crop) else {
            return page.string().map(|s| s.to_string()).unwrap_or_default();
        };
        selection
            .selectionsByLine()
            .to_vec()
            .iter()
            .filter_map(|line| {
                let bounds = line.boundsForPage(page);
                let value = line.string()?.to_string();
                (!value.trim().is_empty()).then_some((
                    bounds.origin.y + bounds.size.height / 2.0,
                    bounds.origin.x,
                    bounds.size.height,
                    value,
                ))
            })
            .collect::<Vec<_>>()
    };
    runs.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.total_cmp(&b.1)));
    let mut lines: Vec<(f64, f64, Vec<(f64, String)>)> = Vec::new();
    for (y, x, height, value) in runs {
        match lines.last_mut() {
            Some((baseline, line_height, parts))
                if (y - *baseline).abs() <= 0.32 * line_height.max(height) =>
            {
                parts.push((x, value));
            }
            _ => lines.push((y, height, vec![(x, value)])),
        }
    }
    lines
        .into_iter()
        .map(|(_, _, mut parts)| {
            parts.sort_by(|a, b| a.0.total_cmp(&b.0));
            parts
                .iter()
                .map(|(_, value)| value.trim())
                .collect::<Vec<_>>()
                .join("  ")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub(crate) fn pdf_text(bytes: &[u8], pages: usize) -> String {
    // All PDFKit and Vision objects are confined to the extractor process.
    autoreleasepool(|_| unsafe {
        let data = NSData::with_bytes(bytes);
        let Some(document) = PDFDocument::initWithData(PDFDocument::alloc(), &data) else {
            return String::new();
        };
        let mut parts = Vec::new();
        for index in 0..pages.min(document.pageCount()) {
            if let Some(page) = document.pageAtIndex(index) {
                parts.push(page_lines(&page));
            }
        }
        let text = parts.join("\n");
        if text.trim().encode_utf16().count() >= 60 {
            return text;
        }
        let ocr = document.pageAtIndex(0).map_or_else(String::new, |page| {
            let bounds = page.boundsForBox(PDFDisplayBox::CropBox).size;
            let scale = 1600.0 / bounds.width.max(bounds.height).max(1.0);
            let size = NSSize::new(
                (bounds.width * scale).max(1.0),
                (bounds.height * scale).max(1.0),
            );
            let preview = page.thumbnailOfSize_forBox(size, PDFDisplayBox::CropBox);
            let Some(image) = preview.CGImageForProposedRect_context_hints(null_mut(), None, None)
            else {
                return String::new();
            };
            let handler = VNImageRequestHandler::initWithCGImage_options(
                VNImageRequestHandler::alloc(),
                &image,
                &NSDictionary::new(),
            );
            recognize(&handler)
        });
        if ocr.trim().encode_utf16().count() > text.trim().encode_utf16().count() {
            ocr
        } else {
            text
        }
    })
}
