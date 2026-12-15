//! Five-field cron expressions evaluated in UTC.
//!
//! Task and deploy schedules share this parser; `subject` names the owner in
//! error messages so each caller keeps its own wording.

use std::collections::BTreeSet;

use crate::policy::{PolicyError, PolicyResult};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedCron {
    pub fields: Vec<String>,
    pub minute: BTreeSet<u32>,
    pub hour: BTreeSet<u32>,
    pub day: BTreeSet<u32>,
    pub month: BTreeSet<u32>,
    pub weekday: BTreeSet<u32>,
}

pub fn cron_pattern() -> regex::Regex {
    regex::Regex::new(r"^[0-9*/,?\- ]{1,128}$").expect("cron pattern")
}

fn is_wildcard(value: &str) -> bool {
    value == "*" || value == "?"
}

fn invalid(subject: &str, label: &str) -> PolicyError {
    PolicyError::new(format!("{subject} cron {label} is invalid."), 65)
}

fn parse_integer(
    value: &str,
    min: u32,
    max: u32,
    label: &str,
    subject: &str,
) -> PolicyResult<u32> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(invalid(subject, label));
    }
    let parsed: u32 = value
        .parse()
        .map_err(|_| PolicyError::new(format!("{subject} cron {label} is out of range."), 65))?;
    if parsed < min || parsed > max {
        return Err(PolicyError::new(
            format!("{subject} cron {label} is out of range."),
            65,
        ));
    }
    Ok(parsed)
}

fn field_values(
    field: &str,
    min: u32,
    max: u32,
    label: &str,
    subject: &str,
    sunday_seven_allowed: bool,
) -> PolicyResult<BTreeSet<u32>> {
    if field.is_empty() || !cron_pattern().is_match(field) {
        return Err(invalid(subject, label));
    }
    let upper = if sunday_seven_allowed { max + 1 } else { max };
    let mut values = BTreeSet::new();
    for raw_part in field.split(',') {
        if raw_part.is_empty() {
            return Err(invalid(subject, label));
        }
        let segments: Vec<&str> = raw_part.split('/').collect();
        if segments.len() > 2 {
            return Err(PolicyError::new(
                format!("{subject} cron {label} step is invalid."),
                65,
            ));
        }
        let base = segments[0];
        let step = if segments.len() == 2 {
            parse_integer(
                segments[1],
                1,
                max - min + 1,
                &format!("{label} step"),
                subject,
            )?
        } else {
            1
        };
        let mut start = min;
        let mut end = max;
        if !is_wildcard(base) {
            let range: Vec<&str> = base.split('-').collect();
            if range.len() > 2 {
                return Err(PolicyError::new(
                    format!("{subject} cron {label} range is invalid."),
                    65,
                ));
            }
            if range.len() == 2 {
                start = parse_integer(range[0], min, upper, label, subject)?;
                end = parse_integer(range[1], min, upper, label, subject)?;
                if start > end {
                    return Err(PolicyError::new(
                        format!("{subject} cron {label} range is reversed."),
                        65,
                    ));
                }
            } else {
                start = parse_integer(base, min, upper, label, subject)?;
                end = if segments.len() == 2 { max } else { start };
            }
        }
        let mut value = start;
        while value <= end {
            values.insert(if sunday_seven_allowed && value == 7 {
                0
            } else {
                value
            });
            value += step;
        }
    }
    Ok(values)
}

pub fn parse_cron_schedule(cron: &str, subject: &str) -> PolicyResult<ParsedCron> {
    if !cron_pattern().is_match(cron) {
        return Err(PolicyError::new(format!("{subject} cron is invalid."), 65));
    }
    let fields: Vec<String> = cron.split_whitespace().map(str::to_string).collect();
    if fields.len() != 5 {
        return Err(PolicyError::new(
            format!("{subject} cron must contain five fields."),
            65,
        ));
    }
    Ok(ParsedCron {
        minute: field_values(&fields[0], 0, 59, "minute", subject, false)?,
        hour: field_values(&fields[1], 0, 23, "hour", subject, false)?,
        day: field_values(&fields[2], 1, 31, "day-of-month", subject, false)?,
        month: field_values(&fields[3], 1, 12, "month", subject, false)?,
        weekday: field_values(&fields[4], 0, 6, "day-of-week", subject, true)?,
        fields,
    })
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let day_of_era = z - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = month_prime + if month_prime < 10 { 3 } else { -9 };
    (year + i64::from(month <= 2), month, day)
}

pub fn utc_parts(milliseconds: i64) -> (i64, i64, i64, i64, i64, i64) {
    let seconds = milliseconds.div_euclid(1000);
    let days = seconds.div_euclid(86_400);
    let second_of_day = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = second_of_day / 3600;
    let minute = second_of_day % 3600 / 60;
    // 1970-01-01 was a Thursday.
    let weekday = (days + 4).rem_euclid(7);
    (year, month, day, hour, minute, weekday)
}

pub fn matches_parsed_cron(milliseconds: i64, parsed: &ParsedCron) -> bool {
    let (_, month, day, hour, minute, weekday) = utc_parts(milliseconds);
    if !parsed.minute.contains(&(minute as u32))
        || !parsed.hour.contains(&(hour as u32))
        || !parsed.month.contains(&(month as u32))
    {
        return false;
    }
    let day_match = parsed.day.contains(&(day as u32));
    let weekday_match = parsed.weekday.contains(&(weekday as u32));
    let day_wildcard = is_wildcard(&parsed.fields[2]);
    let weekday_wildcard = is_wildcard(&parsed.fields[4]);
    if day_wildcard && weekday_wildcard {
        return true;
    }
    if day_wildcard {
        return weekday_match;
    }
    if weekday_wildcard {
        return day_match;
    }
    day_match || weekday_match
}

pub fn cron_matches(milliseconds: i64, cron: &str, subject: &str) -> PolicyResult<bool> {
    Ok(matches_parsed_cron(
        milliseconds,
        &parse_cron_schedule(cron, subject)?,
    ))
}

pub fn minute_floor(milliseconds: i64) -> i64 {
    milliseconds - milliseconds.rem_euclid(60_000)
}

/// A slot is the UTC minute at which a cron fires, written as a string that
/// sorts by time.
pub fn slot_key(milliseconds: i64) -> String {
    let (year, month, day, hour, minute, _) = utc_parts(milliseconds);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}Z")
}

/// The most recent minute, at or before `now`, that the schedule fires at,
/// looking back at most `lookback_minutes`.
pub fn latest_cron_slot(parsed: &ParsedCron, now: i64, lookback_minutes: u32) -> Option<i64> {
    let current = minute_floor(now);
    for offset in 0..lookback_minutes {
        let candidate = current - i64::from(offset) * 60_000;
        if matches_parsed_cron(candidate, parsed) {
            return Some(candidate);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::status::parse_timestamp;

    #[test]
    fn cron_fields_are_parsed_and_bounded() {
        let parsed = parse_cron_schedule("*/5 0-6 1,15 * 1-5", "Deploy").unwrap();
        assert_eq!(parsed.fields.len(), 5);
        assert!(parsed.minute.contains(&55));
        assert!(parsed.hour.contains(&6));
        assert!(parsed.weekday.contains(&5));
        for invalid in [
            "* * * *",
            "60 * * * *",
            "* 24 * * *",
            "* * 0 * *",
            "* * * 13 *",
            "* * * * 8",
            "5-1 * * * *",
            "*/0 * * * *",
            "1/2/3 * * * *",
            "1,,2 * * * *",
            "bad * * * *",
        ] {
            assert!(parse_cron_schedule(invalid, "Deploy").is_err(), "{invalid}");
        }
    }

    #[test]
    fn cron_matching_uses_utc_and_day_or_weekday() {
        let now = parse_timestamp("2026-01-01T00:05:30Z").unwrap();
        assert!(cron_matches(now, "*/5 * * * *", "Deploy").unwrap());
        assert!(!cron_matches(now, "*/7 * * * *", "Deploy").unwrap());
        let parsed = parse_cron_schedule("*/5 * * * *", "Deploy").unwrap();
        assert_eq!(latest_cron_slot(&parsed, now, 10), Some(parse_timestamp("2026-01-01T00:05:00Z").unwrap()));
        assert_eq!(minute_floor(now), parse_timestamp("2026-01-01T00:05:00Z").unwrap());
        assert_eq!(slot_key(now), "2026-01-01T00:05Z");
        // 2026-01-01 is a Thursday.
        assert_eq!(utc_parts(now).5, 4);
    }
}
