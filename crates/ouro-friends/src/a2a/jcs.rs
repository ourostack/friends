//! JSON Canonicalization Scheme (RFC 8785): object keys sorted by UTF-16 code unit, no
//! whitespace, ECMAScript number text. Byte-identical to the TypeScript `jcs.ts`.

use serde_json::Value;

fn number_text(n: &serde_json::Number) -> String {
    let f = n.as_f64().unwrap_or(0.0);
    if f == 0.0 {
        return "0".to_string();
    }
    ryu_js::Buffer::new().format_finite(f).to_string()
}

fn write(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => out.push_str(&number_text(n)),
        Value::String(s) => out.push_str(&serde_json::to_string(s).expect("string serializes")),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            out.push('{');
            for (i, key) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).expect("key serializes"));
                out.push(':');
                write(&map[key.as_str()], out);
            }
            out.push('}');
        }
    }
}

/// The JCS canonical JSON text for `value`.
pub fn jcs_string(value: &Value) -> String {
    let mut out = String::new();
    write(value, &mut out);
    out
}

/// The UTF-8 bytes of the canonical text: the message that is signed and the AEAD associated data.
pub fn jcs_bytes(value: &Value) -> Vec<u8> {
    jcs_string(value).into_bytes()
}
