//! How the device verifies checksums: when to verify and what to do on mismatch. Verification is due when never verified (new install, after reset) or 7 days after previous round finished:
//! pulls with checksum when device is idle; cloud computes checksum for a range on the final chunk version on the fly; device reads the same range locally by primary key to compute its own and compares them; requests next range on match;
//! matching the final range completes a round. Where the next range starts is recorded in the database, resuming across app restarts. Reads in batches (`step`), yielding the thread between batches; if the database changes concurrently (local write, received changes),
//! verification aborts and the range size is halved (down to at most one batch), and doubled again (up to the maximum) on moving on to the next range; aborts without changing range size if connection stops or local database closes. Up to `rows_per_day` rows verified per day, waiting until next day when exhausted.
//! Mismatches are reported, recording parts of the range; next pull redownloads this range by key ranges, then re-verifies it; if mismatch persists after redownload, reports and skips to next range. Recorded in `_syncline_verified`.
//! Timestamp in milliseconds supplied by outer layer each time: core does not read system clock.
//! What it should not know: how local rows are read, how ranges are redownloaded.

use crate::checksum::RANGE_ROWS;
use crate::error::Error;
use crate::protocol::{Checksum, Cookie, PullRange};
use rusqlite::types::Value;
use rusqlite::{Connection, OptionalExtension, params_from_iter};
use serde::Serialize;
use std::collections::{HashMap, HashSet};

/// Interval after previous round before verifying again: a round reads every row in the cloud, billed, so weekly rounds read up to a
/// seventh of what daily ones would, while a new install or reset still verifies at once.
pub const INTERVAL: f64 = 7.0 * DAY;

/// Window of the row budget (`rows_per_day`).
const DAY: f64 = 24.0 * 3_600_000.0;

/// Minimum interval before requesting checksum again if previous request incomplete (one failed pull plus max backoff).
pub const ASK_AGAIN_AFTER: f64 = 60_000.0;

/// Maximum rows requested per device per day.
pub const ROWS_PER_DAY: i64 = 1_000_000;

/// Row in `_syncline_verified`.
struct State {
    at: f64,
    repaired: bool,
    next: Option<String>,
    rows: i64,
    day: f64,
    spent: i64,
    ranges: Option<String>,
}

/// Requested parameters on pull: starting range, max rows, and key ranges to redownload.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Asked {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checksum: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checksum_rows: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ranges: Option<Vec<PullRange>>,
}

mod round;

use round::Running;

/// Device state when verifying a range: still active (connection live, database open), sync data state (None if pending mutations exist or chunked pull in-flight).
pub struct Moment<'a> {
    pub live: bool,
    pub mark: Option<String>,
    pub cookie: Option<Cookie>,
    pub keys: &'a HashMap<String, Vec<String>>,
    /// Retired tables and columns ("table.column"): a retired column an app object kept in its table counts in no checksum
    pub retired: &'a HashSet<String>,
}

/// Result of one verification step: continue verifying, or completed (whether matched; None if aborted).
pub enum Progress {
    More,
    Done(Option<bool>),
}

pub struct Verifier {
    rows_per_day: i64,
    /// Range checksum computed on-the-fly by cloud with corresponding cookie; held in memory only, invalidated when cookie changes.
    expected: Option<(Cookie, Checksum)>,
    /// Timestamp when checksum was last requested in a pull.
    asked_at: f64,
    /// Range start and max rows requested in this pull (from first chunk when chunked).
    asking: Option<(String, i64)>,
    /// Key ranges requested to redownload in this pull (raw JSON), set by each new pull; its final chunk landing clears them from the database.
    ranges_asked: Option<String>,
    /// Rows requested not yet recorded in database, committed in transaction on landing, and when they were last requested: a day later
    /// they count no more, as pulls that never land would otherwise use up the budget of every day after.
    unrecorded: (i64, f64),
    running: Option<Running>,
}

impl Verifier {
    /// `rows_per_day` is provided by caller (JS number), validated here as a positive integer.
    ///
    /// # Errors
    /// Returns an error if `rows_per_day` is not a positive integer.
    pub fn new(rows_per_day: Option<f64>) -> Result<Self, Error> {
        let rows_per_day = match rows_per_day {
            None => ROWS_PER_DAY,
            // Positive integer (NaN, infinity fract is NaN, excluded); values exceeding i64 clamp to i64::MAX via `as`, effectively unlimited.
            #[expect(clippy::cast_possible_truncation, reason = "values exceeding i64 clamp to i64::MAX via as")]
            Some(given) if given >= 1.0 && given.fract() == 0.0 => given as i64,
            Some(given) => return Err(Error::Failed(format!("checksumRowsPerDay must be a positive integer: {given}"))),
        };
        Ok(Verifier {
            rows_per_day,
            expected: None,
            asked_at: f64::NEG_INFINITY,
            asking: None,
            ranges_asked: None,
            unrecorded: (0, f64::NEG_INFINITY),
            running: None,
        })
    }

    /// Parameters to include on this pull: new pulls (not continuing) include ranges to redownload; when verification is due, device idle (no pending mutations), and enough time passed since last request, includes checksum and checksumRows,
    /// recording timestamp and counting against daily budget. Continuing pulls repeat initial request if within retry window.
    ///
    /// # Errors
    /// Returns an error if reading database fails or recorded ranges cannot be parsed.
    pub fn request(&mut self, db: &Connection, idle: bool, continued: bool, now: f64) -> Result<Asked, Error> {
        if continued {
            return Ok(match &self.asking {
                Some((checksum, rows)) if !elapsed(self.asked_at, ASK_AGAIN_AFTER, now) && idle => Asked {
                    checksum: Some(checksum.clone()),
                    checksum_rows: Some(*rows),
                    ranges: None,
                },
                _ => Asked::default(),
            });
        }
        let state = state(db)?;
        self.ranges_asked.clone_from(&state.ranges);
        let ranges = state
            .ranges
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .map_err(|error| Error::Failed(error.to_string()))?;
        self.asking = None;
        let mut asked = Asked {
            ranges,
            ..Asked::default()
        };
        if elapsed(self.asked_at, ASK_AGAIN_AFTER, now) && self.due(&state, now) && idle {
            let rows = state.rows.min(self.budget(&state, now).2);
            self.asking = Some((state.next.clone().unwrap_or_default(), rows));
            self.asked_at = now;
            self.unrecorded = (self.unrecorded_at(now) + rows, now);
            asked.checksum = Some(state.next.unwrap_or_default());
            asked.checksum_rows = Some(rows);
        }
        Ok(asked)
    }

    /// Whether pull is needed for verification: mismatch requires redownload by range, or lacks checksum for cookie version while idle, sufficient time elapsed, and verification is due.
    ///
    /// # Errors
    /// Returns an error if reading the database fails.
    pub fn wants(&self, db: &Connection, cookie: Option<&Cookie>, idle: bool, now: f64) -> Result<bool, Error> {
        let state = state(db)?;
        if state.ranges.is_some() {
            return Ok(true);
        }
        Ok(self.expected_at(cookie).is_none() && idle && elapsed(self.asked_at, ASK_AGAIN_AFTER, now) && self.due(&state, now))
    }

    /// Final chunk of pull landed (within landing transaction): requested ranges have been redownloaded; ranges recorded afterwards are
    /// retained. Keeps the ranges asked: a rolled-back landing retried as a continued pull asks nothing anew.
    ///
    /// # Errors
    /// Returns an error if writing to the database fails.
    pub fn pulled(&self, db: &Connection) -> rusqlite::Result<()> {
        if let Some(ranges) = &self.ranges_asked {
            db.execute(
                "UPDATE _syncline_verified SET ranges = NULL WHERE space = '' AND ranges = ?",
                [ranges],
            )?;
        }
        Ok(())
    }

    /// Received changes landed at cookie (within landing transaction): records requested rows for today into database; records checksum for this version if final chunk included it, waiting to verify.
    ///
    /// # Errors
    /// Returns an error if reading or writing the database fails.
    pub fn advanced(&mut self, db: &Connection, cookie: Cookie, checksum: Option<Checksum>, now: f64) -> Result<(), Error> {
        if self.unrecorded_at(now) > 0 {
            let (day, spent, _) = self.budget(&state(db)?, now);
            update(db, &[("day", Value::Real(day)), ("spent", Value::Integer(spent))])?;
        }
        self.unrecorded.0 = 0;
        if let Some(checksum) = checksum {
            self.expected = Some((cookie, checksum));
        }
        Ok(())
    }

    /// Reset (cookie lost, full resync): restarts verification from beginning after full resync, requested on the full resync; pending redownloads discarded, daily budget preserved.
    /// Drops the checksum waiting to be verified: passing it would record progress past ranges the new round has yet to check.
    ///
    /// # Errors
    /// Returns an error if writing to the database fails.
    pub fn reset(&mut self, db: &Connection) -> rusqlite::Result<()> {
        self.asked_at = f64::NEG_INFINITY;
        self.expected = None;
        update(
            db,
            &[
                ("at", Value::Integer(0)),
                ("repaired", Value::Integer(0)),
                ("next", Value::Null),
                ("rows", Value::Null),
                ("ranges", Value::Null),
            ],
        )
    }

    fn expected_at(&self, cookie: Option<&Cookie>) -> Option<&Checksum> {
        self.expected
            .as_ref()
            .filter(|(at, _)| Some(at) == cookie)
            .map(|(_, checksum)| checksum)
    }

    /// Verification due: never verified, after reset, or 7 days after previous round completed (or once the clock is set back
    /// before it); daily row budget not exhausted.
    fn due(&self, state: &State, now: f64) -> bool {
        elapsed(state.at, INTERVAL, now) && self.budget(state, now).2 > 0
    }

    fn unrecorded_at(&self, now: f64) -> i64 {
        let (rows, at) = self.unrecorded;
        if elapsed(at, DAY, now) { 0 } else { rows }
    }

    /// Daily budget tracking: start timestamp, rows requested today (including unrecorded), and remaining budget; resets when day elapsed.
    fn budget(&self, state: &State, now: f64) -> (f64, i64, i64) {
        let fresh = elapsed(state.day, DAY, now);
        let used = if fresh { 0 } else { state.spent } + self.unrecorded_at(now);
        (if fresh { now } else { state.day }, used, self.rows_per_day - used)
    }
}

/// Whether `span` has passed since `since`; a clock set back before `since` counts as passed, so a clock that once ran ahead
/// does not hold verification off until it catches up again.
fn elapsed(since: f64, span: f64, now: f64) -> bool {
    now - since >= span || now < since
}

fn state(db: &Connection) -> rusqlite::Result<State> {
    let row = db
        .query_row(
            "SELECT at, repaired, next, rows, day, spent, ranges FROM _syncline_verified WHERE space = ''",
            [],
            |row| {
                Ok(State {
                    at: row.get::<_, Option<f64>>(0)?.unwrap_or(0.0),
                    repaired: row.get::<_, Option<i64>>(1)? == Some(1),
                    next: row.get(2)?,
                    rows: row.get::<_, Option<i64>>(3)?.unwrap_or(RANGE_ROWS),
                    day: row.get::<_, Option<f64>>(4)?.unwrap_or(0.0),
                    spent: row.get::<_, Option<i64>>(5)?.unwrap_or(0),
                    ranges: row.get(6)?,
                })
            },
        )
        .optional()?;
    Ok(row.unwrap_or(State {
        at: 0.0,
        repaired: false,
        next: None,
        rows: RANGE_ROWS,
        day: 0.0,
        spent: 0,
        ranges: None,
    }))
}

/// Updates recorded fields in database (inserts default row if none exists).
fn update(db: &Connection, fields: &[(&str, Value)]) -> rusqlite::Result<()> {
    db.execute(
        "INSERT OR IGNORE INTO _syncline_verified (space, at, repaired) VALUES ('', 0, 0)",
        [],
    )?;
    let sets: Vec<String> = fields.iter().map(|(name, _)| format!("{name} = ?")).collect();
    db.execute(
        &format!("UPDATE _syncline_verified SET {} WHERE space = ''", sets.join(", ")),
        params_from_iter(fields.iter().map(|(_, value)| value)),
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOUR: f64 = 3_600_000.0;
    const COOKIE: Cookie = Cookie { version: 1, nonce: 1 };
    /// A time past the interval after the epoch, as a device that never verified counts its last round at 0.
    const START: f64 = 1_000.0 * HOUR;

    /// Checksum start and rows a new pull from an idle device asks for at `now`.
    fn asked(verifier: &mut Verifier, db: &Connection, now: f64) -> (Option<String>, Option<i64>) {
        let asked = verifier.request(db, true, false, now).unwrap();
        (asked.checksum, asked.checksum_rows)
    }

    #[test]
    fn a_spent_daily_budget_asks_for_nothing_until_the_day_is_over() {
        let db = crate::internal::prepared_in_memory();
        let mut verifier = Verifier::new(Some(300.0)).unwrap();
        assert_eq!(asked(&mut verifier, &db, START), (Some(String::new()), Some(300)));
        verifier.advanced(&db, COOKIE, None, START).unwrap();
        // Past the minute in which an unanswered request is not repeated.
        assert_eq!(asked(&mut verifier, &db, START + 60_000.0), (None, None));
        assert_eq!(asked(&mut verifier, &db, START + 24.0 * HOUR), (Some(String::new()), Some(300)));
    }

    #[test]
    fn requests_no_pull_answered_count_against_their_own_day_only() {
        let db = crate::internal::prepared_in_memory();
        let mut verifier = Verifier::new(Some(300.0)).unwrap();
        assert_eq!(asked(&mut verifier, &db, START), (Some(String::new()), Some(300)));
        assert_eq!(asked(&mut verifier, &db, START + 23.0 * HOUR), (None, None));
        // Offline since: the next day has its budget, and what a landing then records is that day's
        assert_eq!(asked(&mut verifier, &db, START + 24.0 * HOUR), (Some(String::new()), Some(300)));
        verifier.advanced(&db, COOKIE, None, START + 24.0 * HOUR).unwrap();
        assert_eq!(state(&db).unwrap().spent, 300);
    }

    #[test]
    fn a_reset_keeps_what_the_day_spent_and_forgets_the_checksum_waiting_to_be_verified() {
        let db = crate::internal::prepared_in_memory();
        let mut verifier = Verifier::new(Some(300.0)).unwrap();
        asked(&mut verifier, &db, START);
        let checksum = serde_json::from_str(r#"{"parts":[],"sum":0,"rows":300,"next":"k","tables":null}"#).unwrap();
        verifier.advanced(&db, COOKIE, Some(checksum), START).unwrap();
        assert!(verifier.expected_at(Some(&COOKIE)).is_some());
        verifier.reset(&db).unwrap();
        assert!(verifier.expected_at(Some(&COOKIE)).is_none());
        // Not answered, then reset: still spent today
        let mut unanswered = Verifier::new(Some(400.0)).unwrap();
        asked(&mut unanswered, &db, START + 25.0 * HOUR);
        unanswered.reset(&db).unwrap();
        assert_eq!(asked(&mut unanswered, &db, START + 26.0 * HOUR), (None, None));
    }

    #[test]
    fn the_budget_day_starts_at_the_first_request_not_at_a_landing_that_asked_nothing() {
        let db = crate::internal::prepared_in_memory();
        let mut verifier = Verifier::new(Some(300.0)).unwrap();
        verifier.advanced(&db, COOKIE, None, START).unwrap();
        assert_eq!(asked(&mut verifier, &db, START + 12.0 * HOUR), (Some(String::new()), Some(300)));
        verifier.advanced(&db, COOKIE, None, START + 12.0 * HOUR).unwrap();
        assert_eq!(asked(&mut verifier, &db, START + 24.0 * HOUR + 60_000.0), (None, None));
        assert_eq!(asked(&mut verifier, &db, START + 36.0 * HOUR), (Some(String::new()), Some(300)));
    }
}
