// Private to the single-threaded benchmark instance. No imports or host pointers.
use std::cell::RefCell;

thread_local! {
    static BATCH: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[no_mangle]
pub extern "C" fn abi() -> u32 {
    1
}

#[no_mangle]
pub extern "C" fn reserve(size: usize) -> *mut u8 {
    BATCH.with_borrow_mut(|bytes| {
        bytes.resize(size, 0);
        bytes.as_mut_ptr()
    })
}

// Each term and document has a little-endian byte count followed by UTF-8.
fn take_string<'a>(input: &mut &'a [u8]) -> &'a str {
    let len = u32::from_le_bytes(input[..4].try_into().unwrap()) as usize;
    let (text, rest) = input[4..].split_at(len);
    *input = rest;
    std::str::from_utf8(text).unwrap()
}

#[no_mangle]
pub extern "C" fn select(count: usize, term_count: usize) {
    BATCH.with_borrow_mut(|bytes| {
        let (flags, payload) = bytes.split_at_mut(count);
        let mut input = &payload[..];
        let terms: Vec<_> = (0..term_count).map(|_| take_string(&mut input)).collect();
        for flag in flags {
            let text = take_string(&mut input);
            *flag = terms.iter().any(|term| text.contains(term)) as u8;
        }
        assert!(input.is_empty());
    });
}
