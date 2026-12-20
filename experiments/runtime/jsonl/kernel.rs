//! Trusted local benchmark ABI. All handles are single-owner and consumed once.
use serde_json::Value;
use std::{ptr, slice, str};

type History = Vec<Value>;

#[no_mangle]
pub extern "C" fn abi() -> u32 {
    1
}

fn parse(text: &str) -> Option<History> {
    // ECMAScript trim includes BOM and excludes U+0085. Only omit empty lines.
    let text = text.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'));
    text.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .filter(|line| !line.is_empty())
        .map(serde_json::from_str)
        .collect::<Result<_, _>>()
        .ok()
}

// SAFETY: callers supply a contiguous, immutable input for this call. Invalid
// UTF-8 or unsupported JSON goes back to the original JS reader, never a prefix.
#[no_mangle]
pub unsafe extern "C" fn decode(data: *const u8, len: usize) -> *mut History {
    let input = if len == 0 { &[] } else { slice::from_raw_parts(data, len) };
    str::from_utf8(input)
        .ok()
        .and_then(parse)
        .map_or(ptr::null_mut(), |rows| Box::into_raw(Box::new(rows)))
}

// SAFETY: take a successful decode handle, return an owned byte buffer.
#[no_mangle]
pub unsafe extern "C" fn encode(history: *mut History) -> *mut Vec<u8> {
    let rows = Box::from_raw(history);
    serde_json::to_vec(&rows).map_or(ptr::null_mut(), |v| Box::into_raw(Box::new(v)))
}

// SAFETY: buffers from encode or allocate are valid up to release.
#[no_mangle]
pub unsafe extern "C" fn size(bytes: *const Vec<u8>) -> usize {
    (*bytes).len()
}

#[no_mangle]
pub unsafe extern "C" fn address(bytes: *mut Vec<u8>) -> *mut u8 {
    (*bytes).as_mut_ptr()
}

#[no_mangle]
pub unsafe extern "C" fn release(bytes: *mut Vec<u8>) {
    drop(Box::from_raw(bytes));
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn allocate(len: usize) -> *mut Vec<u8> {
    Box::into_raw(Box::new(vec![0; len]))
}
