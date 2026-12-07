/// A record id that names one file directly inside its store's directory: it starts with an
/// ASCII letter or digit and holds only letters, digits, dots, underscores and hyphens, so it
/// cannot climb out with `..`, reach into a folder with `/`, or name a reserved `_` collection.
pub fn is_safe_record_id(id: &str) -> bool {
    let mut bytes = id.bytes();
    match bytes.next() {
        Some(b) if b.is_ascii_alphanumeric() => {}
        _ => return false,
    }
    bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}
