//! ISO-8601 handling that matches the TypeScript package's `isIsoDate` + `Date.parse`.

use regex::Regex;
use std::sync::OnceLock;

fn iso_date() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.(\d{1,9}))?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$").unwrap()
    })
}

/// Days since 1970-01-01 for a proleptic Gregorian date (day may overflow the month, as in V8).
pub(crate) fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// Milliseconds since the epoch for an ISO date or zoned date-time the TypeScript
/// `isIsoDate` accepts, or `None` for anything else. A date without a time is UTC.
pub fn parse_iso_ms(text: &str) -> Option<i64> {
    let caps = iso_date().captures(text)?;
    let num = |i: usize| -> i64 { caps.get(i).map_or(0, |m| m.as_str().parse().unwrap_or(0)) };
    let days = days_from_civil(num(1), num(2), num(3));
    let millis = caps.get(7).map_or(0, |m| {
        let mut digits: String = m.as_str().chars().take(3).collect();
        while digits.len() < 3 {
            digits.push('0');
        }
        digits.parse::<i64>().unwrap_or(0)
    });
    let mut ms = days * 86_400_000 + num(4) * 3_600_000 + num(5) * 60_000 + num(6) * 1000 + millis;
    if let Some(zone) = caps.get(8) {
        let z = zone.as_str();
        if z != "Z" {
            let sign = if z.starts_with('-') { -1 } else { 1 };
            let h: i64 = z[1..3].parse().unwrap_or(0);
            let m: i64 = z[4..6].parse().unwrap_or(0);
            ms -= sign * (h * 3_600_000 + m * 60_000);
        }
    }
    Some(ms)
}

/// Whether text is an ISO 8601 date, or date and time with a zone, that names a real moment.
pub fn is_iso_date(text: &str) -> bool {
    parse_iso_ms(text).is_some()
}

fn days_in_month(y: i64, m: i64) -> i64 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 => 29,
        _ => 28,
    }
}

/// True only for the canonical `toISOString()` form of a real instant
/// (`YYYY-MM-DDTHH:MM:SS.mmmZ` with a valid calendar day).
pub fn is_canonical_instant(text: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)\.\d{3}Z$").unwrap()
    });
    let Some(c) = re.captures(text) else {
        return false;
    };
    let n = |i: usize| -> i64 { c[i].parse().unwrap_or(-1) };
    (1..=12).contains(&n(2))
        && n(3) >= 1
        && n(3) <= days_in_month(n(1), n(2))
        && n(4) < 24
        && n(5) < 60
        && n(6) < 60
}

/// Current time as a `toISOString()`-shaped UTC string.
pub fn now_iso() -> String {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64);
    format_iso(ms)
}

/// Format epoch milliseconds as `YYYY-MM-DDTHH:MM:SS.mmmZ`.
pub fn format_iso(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3_600_000,
        rem / 60_000 % 60,
        rem / 1000 % 60,
        rem % 1000
    )
}
