//! Where a comment points in a document, and how that survives everything that happens to files.
//!
//! While a document is open on the server, each comment's two ends are pinned to characters of the
//! CRDT (`StickyIndex`), so concurrent edits move the range exactly and never by guesswork. CRDT
//! positions die with the in-memory document, so whenever the document is written to disk the range
//! is also captured as an [`Anchor`]: offset, quoted text, the text around it and a hash of the
//! whole file. When the file is loaded again:
//!
//! - same hash: the offset is exact, however often the quote repeats;
//! - different hash (git push, restore, upload): the quote is searched and accepted only when its
//!   surroundings single it out. A copy that already looked similar when the anchor was captured
//!   (`rival`) raises the bar, so deleting one of two similar passages never moves its comment to
//!   the other one.
//!
//! A comment whose text cannot be found with confidence is *detached*: it keeps its last good
//! anchor, is shown without a highlight, and attaches again if the text comes back.

use base64::{Engine, engine::general_purpose::STANDARD as B64};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    ops::Range,
};
use yrs::{
    Assoc, Doc, IndexedSequence, StickyIndex, TextRef, Transact,
    updates::{decoder::Decode, encoder::Encode},
};

/// Characters of context kept on each side of the quote.
const CONTEXT: usize = 120;
/// Matching context characters that count as evidence for a place.
const EVIDENCE: usize = 16;
/// How much better than any alternative a place must match.
const MARGIN: usize = 8;
/// A quote with more copies than this is only trusted at its exact offset.
const MAX_COPIES: usize = 2000;
/// Longest text one comment may cover before its stored quote stops following it.
const MAX_QUOTE_BYTES: usize = 64 * 1024;
/// Bytes searched for similar passages per capture of a document (all its anchors together).
const RIVAL_BUDGET: usize = 64 * 1024 * 1024;

/// The stored form of a comment's place.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Anchor {
    /// Offset in UTF-16 units, as the editor counts.
    pub start: u32,
    /// 1-based line, for lists.
    pub line: u32,
    pub quote: String,
    pub prefix: String,
    pub suffix: String,
    /// How well the most similar other copy of the quote matched the context (`None`: no other
    /// copy, `u32::MAX`: unknown).
    pub rival: Option<u32>,
    pub doc_hash: String,
}

/// How hard to look for a lost anchor.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Search {
    /// Exact copies of the quote only (cheap enough for every save).
    Exact,
    /// Also re-wrapped text and quotes that were edited between intact surroundings.
    Thorough,
}

enum Pick {
    NoCopy,
    Unsure,
    At(Range<usize>),
}

/// Offsets of one text in bytes, UTF-16 units and lines, with checkpoints so lookups are fast.
pub struct Units<'a> {
    pub text: &'a str,
    marks: Vec<(usize, u32, u32)>,
}

impl<'a> Units<'a> {
    pub fn new(text: &'a str) -> Self {
        let mut marks = vec![(0, 0, 1)];
        let (mut units, mut line) = (0u32, 1u32);
        for (n, (at, c)) in text.char_indices().enumerate() {
            if n > 0 && n % 512 == 0 {
                marks.push((at, units, line));
            }
            units += c.len_utf16() as u32;
            line += u32::from(c == '\n');
        }
        Units { text, marks }
    }

    /// UTF-16 offset and line of a byte offset (which must be a character boundary).
    fn of_byte(&self, byte: usize) -> (u32, u32) {
        let i = self.marks.partition_point(|m| m.0 <= byte) - 1;
        let (at, units, line) = self.marks[i];
        let part = &self.text[at..byte];
        (
            units + part.chars().map(|c| c.len_utf16() as u32).sum::<u32>(),
            line + part.matches('\n').count() as u32,
        )
    }

    /// Byte offset of a UTF-16 offset; `None` when out of range or inside a character.
    pub fn byte_of(&self, units: u32) -> Option<usize> {
        let i = self.marks.partition_point(|m| m.1 <= units) - 1;
        let (at, mut seen, _) = self.marks[i];
        for (off, c) in self.text[at..].char_indices() {
            if seen >= units {
                return (seen == units).then_some(at + off);
            }
            seen += c.len_utf16() as u32;
        }
        (seen == units).then_some(self.text.len())
    }

    fn units(&self, r: &Range<usize>) -> Range<u32> {
        self.of_byte(r.start).0..self.of_byte(r.end).0
    }
}

fn tail(s: &str, chars: usize) -> &str {
    s.char_indices()
        .rev()
        .take(chars)
        .last()
        .map_or("", |(i, _)| &s[i..])
}

fn head(s: &str, chars: usize) -> &str {
    s.char_indices().nth(chars).map_or(s, |(i, _)| &s[..i])
}

/// Byte offsets of every (possibly overlapping) copy of `quote`; `None` when there are too many.
fn copies(text: &str, quote: &str) -> Option<Vec<usize>> {
    let step = quote.chars().next()?.len_utf8();
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(i) = text[from..].find(quote) {
        if out.len() == MAX_COPIES {
            return None;
        }
        out.push(from + i);
        from += i + step;
    }
    Some(out)
}

/// Context characters around `at` that match, counted outwards from the quote.
fn score(text: &str, at: usize, quote: &str, prefix: &str, suffix: &str) -> usize {
    let left = text[..at]
        .chars()
        .rev()
        .zip(prefix.chars().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let right = text[at + quote.len()..]
        .chars()
        .zip(suffix.chars())
        .take_while(|(a, b)| a == b)
        .count();
    left + right
}

/// Long enough that an unrelated passage would not contain the same words by chance.
fn distinctive(quote: &str) -> bool {
    quote.chars().count() >= 32 && quote.split_whitespace().count() >= 4
}

fn pick(text: &str, quote: &str, prefix: &str, suffix: &str, rival: Option<u32>) -> Pick {
    let Some(copies) = copies(text, quote) else {
        return Pick::Unsure;
    };
    let mut scored: Vec<(usize, usize)> = copies
        .iter()
        .map(|&at| (score(text, at, quote, prefix, suffix), at))
        .collect();
    scored.sort_unstable_by(|a, b| b.cmp(a));
    let Some(&(best, at)) = scored.first() else {
        return Pick::NoCopy;
    };
    let second = scored.get(1).map(|s| s.0);
    let rival = rival.map(|r| r as usize);
    let full = prefix.chars().count() + suffix.chars().count();
    let needed = EVIDENCE.min((full / 2).max(4));
    let beats = |other: Option<usize>| {
        other.is_none_or(|o| best >= o.saturating_add(MARGIN) || (best == full && o < full))
    };
    let supported = best >= needed || (scored.len() == 1 && rival.is_none() && distinctive(quote));
    if supported && beats(second) && beats(rival) {
        Pick::At(at..at + quote.len())
    } else {
        Pick::Unsure
    }
}

/// Collapses runs of whitespace to one space; the second value maps each output byte to its
/// source byte.
fn squash(s: &str) -> (String, Vec<u32>) {
    let mut out = String::with_capacity(s.len());
    let mut map = Vec::with_capacity(s.len());
    for (i, c) in s.char_indices() {
        if c.is_whitespace() {
            if !out.ends_with(' ') {
                out.push(' ');
                map.push(i as u32);
            }
        } else {
            out.push(c);
            map.extend((0..c.len_utf8()).map(|k| (i + k) as u32));
        }
    }
    (out, map)
}

/// Shared character pairs, 0 (nothing in common) to 1 (same text).
fn similarity(a: &str, b: &str) -> f64 {
    let pairs = |s: &str| {
        let mut m: HashMap<(char, char), i32> = HashMap::new();
        for p in s.chars().zip(s.chars().skip(1)) {
            *m.entry(p).or_default() += 1;
        }
        m
    };
    if a == b {
        return 1.0;
    }
    let (x, y) = (pairs(a), pairs(b));
    let total: i32 = x.values().chain(y.values()).sum();
    if total == 0 {
        return 0.0;
    }
    let common: i32 = x
        .iter()
        .map(|(p, n)| (*n).min(y.get(p).copied().unwrap_or(0)))
        .sum();
    f64::from(2 * common) / f64::from(total)
}

pub fn hash(text: &str) -> String {
    crate::util::sha256_hex(text)
}

impl Anchor {
    /// Describes `range` (bytes) of the text. `None` when it covers nothing or far too much.
    pub fn capture(
        units: &Units,
        range: Range<usize>,
        doc_hash: &str,
        find_rival: bool,
    ) -> Option<Anchor> {
        let text = units.text;
        let quote = text.get(range.clone())?;
        if quote.trim().is_empty() || quote.len() > MAX_QUOTE_BYTES {
            return None;
        }
        let prefix = tail(&text[..range.start], CONTEXT);
        let suffix = head(&text[range.end..], CONTEXT);
        let rival = if find_rival {
            match copies(text, quote) {
                None => Some(u32::MAX),
                Some(all) => all
                    .into_iter()
                    .filter(|&at| at != range.start)
                    .map(|at| score(text, at, quote, prefix, suffix) as u32)
                    .max(),
            }
        } else {
            Some(u32::MAX)
        };
        let (start, line) = units.of_byte(range.start);
        Some(Anchor {
            start,
            line,
            quote: quote.to_string(),
            prefix: prefix.to_string(),
            suffix: suffix.to_string(),
            rival,
            doc_hash: doc_hash.to_string(),
        })
    }

    /// The bytes this anchor refers to in `units`' text, if that is beyond reasonable doubt.
    pub fn locate(&self, units: &Units, doc_hash: &str, search: Search) -> Option<Range<usize>> {
        let text = units.text;
        if self.quote.is_empty() {
            return None;
        }
        if self.doc_hash == doc_hash {
            let at = units.byte_of(self.start)?;
            return text[at..]
                .starts_with(&self.quote)
                .then(|| at..at + self.quote.len());
        }
        match pick(text, &self.quote, &self.prefix, &self.suffix, self.rival) {
            Pick::At(r) => Some(r),
            Pick::NoCopy if search == Search::Thorough => self
                .locate_rewrapped(text)
                .or_else(|| self.locate_edited(text)),
            Pick::NoCopy | Pick::Unsure => None,
        }
    }

    /// The quote with different line breaks or spacing (a re-wrapped paragraph).
    fn locate_rewrapped(&self, text: &str) -> Option<Range<usize>> {
        let quote = self.quote.trim();
        let lead = self.quote.len() - self.quote.trim_start().len();
        let trail = self.quote.trim_end().len();
        let (flat, map) = squash(text);
        let (quote, _) = squash(quote);
        let (prefix, _) = squash(&format!("{}{}", self.prefix, &self.quote[..lead]));
        let (suffix, _) = squash(&format!("{}{}", &self.quote[trail..], self.suffix));
        let Pick::At(r) = pick(&flat, &quote, &prefix, &suffix, self.rival) else {
            return None;
        };
        Some(map[r.start] as usize..map[r.end - 1] as usize + 1)
    }

    /// The quote itself was edited, but what stood right before and after it is still there, once,
    /// with something similar in between.
    fn locate_edited(&self, text: &str) -> Option<Range<usize>> {
        const EDGE: usize = 32;
        if self.rival.is_some_and(|r| r as usize >= EDGE) {
            return None;
        }
        let (before, after) = (tail(&self.prefix, EDGE), head(&self.suffix, EDGE));
        let once = |edge: &str| {
            let found = copies(text, edge)?;
            (edge.chars().count() >= EVIDENCE && found.len() == 1).then(|| found[0])
        };
        let range = once(before)? + before.len()..once(after)?;
        let between = text.get(range.clone())?;
        (!between.trim().is_empty()
            && between.len() <= 2 * self.quote.len() + 40
            && similarity(between, &self.quote) >= 0.5)
            .then_some(range)
    }
}

/// An anchor to be written to the database.
#[derive(Debug, Clone)]
pub struct Row {
    pub id: i64,
    pub anchor: Anchor,
    pub detached: bool,
}

struct Tracked {
    /// `None` while detached.
    ends: Option<(StickyIndex, StickyIndex)>,
    /// The last good anchor.
    anchor: Anchor,
}

impl Tracked {
    fn row(&self, id: i64) -> Row {
        Row {
            id,
            anchor: self.anchor.clone(),
            detached: self.ends.is_none(),
        }
    }
}

/// The comments of one open document.
#[derive(Default)]
pub struct LiveAnchors(BTreeMap<i64, Tracked>);

type Ends = (StickyIndex, StickyIndex);

fn pin(doc: &Doc, text: &TextRef, r: &Range<u32>) -> Option<Ends> {
    let txn = doc.transact();
    Some((
        text.sticky_index(&txn, r.start, Assoc::After)?,
        text.sticky_index(&txn, r.end, Assoc::Before)?,
    ))
}

fn resolve(doc: &Doc, ends: &Ends) -> Option<Range<u32>> {
    let txn = doc.transact();
    let r = ends.0.get_offset(&txn)?.index..ends.1.get_offset(&txn)?.index;
    (r.start < r.end).then_some(r)
}

/// Resolves a pair of Yjs relative positions sent by a browser (base64) to UTF-16 offsets.
pub fn resolve_encoded(doc: &Doc, start: &str, end: &str) -> Option<Range<u32>> {
    let decode = |s: &str| StickyIndex::decode_v1(&B64.decode(s).ok()?).ok();
    resolve(doc, &(decode(start)?, decode(end)?))
}

fn live_bytes(doc: &Doc, ends: &Ends, units: &Units) -> Option<Range<usize>> {
    let r = resolve(doc, ends)?;
    let bytes = units.byte_of(r.start)?..units.byte_of(r.end)?;
    (!units.text[bytes.clone()].trim().is_empty()).then_some(bytes)
}

impl LiveAnchors {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn remove(&mut self, id: i64) {
        self.0.remove(&id);
    }

    /// Follows `anchor` from now on, unless `id` is already followed. Returns the refreshed row.
    pub fn load(
        &mut self,
        doc: &Doc,
        text: &TextRef,
        content: &str,
        stored: Vec<(i64, Anchor)>,
    ) -> Vec<Row> {
        if stored.is_empty() {
            return Vec::new();
        }
        let (units, h) = (Units::new(content), hash(content));
        let mut rows = Vec::new();
        for (id, anchor) in stored {
            if self.0.contains_key(&id) {
                continue;
            }
            let found = anchor.locate(&units, &h, Search::Thorough);
            let mut t = Tracked { ends: None, anchor };
            if let Some(r) = found {
                t.ends = pin(doc, text, &units.units(&r));
                if let Some(a) = Anchor::capture(&units, r, &h, true) {
                    t.anchor = a;
                }
            }
            rows.push(t.row(id));
            self.0.insert(id, t);
        }
        rows
    }

    /// Captures every anchor against the document's current `content`. The flag tells whether a
    /// comment lost or found its text since the last call.
    pub fn snapshot(&mut self, doc: &Doc, text: &TextRef, content: &str) -> (Vec<Row>, bool) {
        if self.is_empty() {
            return (Vec::new(), false);
        }
        let (units, h) = (Units::new(content), hash(content));
        let find_rivals = content.len().saturating_mul(self.0.len()) <= RIVAL_BUDGET;
        let mut changed = false;
        let mut rows = Vec::with_capacity(self.0.len());
        for (id, t) in &mut self.0 {
            let was_attached = t.ends.is_some();
            let range = match &t.ends {
                Some(ends) => live_bytes(doc, ends, &units),
                None => t.anchor.locate(&units, &h, Search::Exact),
            };
            match range {
                Some(r) => {
                    // keep: re-pinned every time, because an end whose character was deleted would
                    // otherwise take in everything typed at that spot later.
                    t.ends = pin(doc, text, &units.units(&r));
                    if let Some(a) = Anchor::capture(&units, r, &h, find_rivals) {
                        t.anchor = a;
                    }
                }
                None => t.ends = None,
            }
            changed |= was_attached != t.ends.is_some();
            rows.push(t.row(*id));
        }
        (rows, changed)
    }

    /// Repairs the anchors after the whole text was replaced from disk. That replacement is one
    /// big edit, so CRDT positions inside it collapse although most of the text is still there.
    /// Call [`Self::snapshot`] right before the replacement.
    pub fn after_replace(&mut self, doc: &Doc, text: &TextRef, content: &str) -> Vec<Row> {
        if self.is_empty() {
            return Vec::new();
        }
        let (units, h) = (Units::new(content), hash(content));
        let mut rows = Vec::with_capacity(self.0.len());
        for (id, t) in &mut self.0 {
            let live = t.ends.as_ref().and_then(|e| live_bytes(doc, e, &units));
            let same = live
                .clone()
                .filter(|r| content[r.clone()] == t.anchor.quote);
            let found = same
                .or_else(|| t.anchor.locate(&units, &h, Search::Thorough))
                .or_else(|| {
                    live.filter(|r| similarity(&content[r.clone()], &t.anchor.quote) >= 0.6)
                });
            t.ends = found.as_ref().and_then(|r| pin(doc, text, &units.units(r)));
            if let Some(a) = found.and_then(|r| Anchor::capture(&units, r, &h, true)) {
                t.anchor = a;
            }
            rows.push(t.row(*id));
        }
        rows
    }

    /// The anchors in the form browsers use: Yjs relative positions, valid for this document.
    pub fn to_json(&self) -> Value {
        json!(
            self.0
                .iter()
                .map(|(id, t)| match &t.ends {
                    Some((s, e)) => json!({ "id": id, "start": B64.encode(s.encode_v1()), "end": B64.encode(e.encode_v1()) }),
                    None => json!({ "id": id, "detached": true }),
                })
                .collect::<Vec<_>>()
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::{GetString, OffsetKind, Options, Text};

    const STORY: &str = "\\section{One}\nThe quick brown fox jumps over the lazy dog near the river bank.\n\
        \\section{Two}\nResults are shown in Table 1 and discussed below in much more detail.\n\
        \\section{Three}\nWe conclude that foxes are quick.\n";

    fn anchor(text: &str, quote: &str, nth: usize) -> Anchor {
        let at = copies(text, quote).unwrap()[nth];
        Anchor::capture(&Units::new(text), at..at + quote.len(), &hash(text), true).unwrap()
    }

    fn find<'a>(a: &Anchor, text: &'a str) -> Option<(usize, &'a str)> {
        a.locate(&Units::new(text), &hash(text), Search::Thorough)
            .map(|r| (r.start, &text[r]))
    }

    struct Live {
        doc: Doc,
        text: TextRef,
        anchors: LiveAnchors,
    }

    impl Live {
        fn new(content: &str) -> Self {
            let doc = Doc::with_options(Options {
                offset_kind: OffsetKind::Utf16,
                ..Options::default()
            });
            let text = doc.get_or_insert_text("content");
            text.insert(&mut doc.transact_mut(), 0, content);
            Live {
                doc,
                text,
                anchors: LiveAnchors::default(),
            }
        }
        fn content(&self) -> String {
            self.text.get_string(&self.doc.transact())
        }
        fn comment(&mut self, id: i64, quote: &str, nth: usize) {
            let c = self.content();
            self.anchors.load(
                &self.doc,
                &self.text,
                &c,
                vec![(id, anchor(&c, quote, nth))],
            );
        }
        /// Replaces `del` UTF-16 units at `at`.
        fn edit(&mut self, at: u32, del: u32, ins: &str) {
            let mut txn = self.doc.transact_mut();
            if del > 0 {
                self.text.remove_range(&mut txn, at, del);
            }
            self.text.insert(&mut txn, at, ins);
        }
        fn rows(&mut self) -> (Vec<Row>, bool) {
            let c = self.content();
            self.anchors.snapshot(&self.doc, &self.text, &c)
        }
        /// What `DocEntry::replace_content` does: one edit between common prefix and suffix.
        fn replace(&mut self, new: &str) -> Vec<Row> {
            self.rows();
            let old = self.content();
            let pre = old
                .bytes()
                .zip(new.bytes())
                .take_while(|(a, b)| a == b)
                .count();
            let max = old.len().min(new.len()) - pre;
            let suf = old
                .bytes()
                .rev()
                .zip(new.bytes().rev())
                .take(max)
                .take_while(|(a, b)| a == b)
                .count();
            self.edit(
                pre as u32,
                (old.len() - pre - suf) as u32,
                &new[pre..new.len() - suf],
            );
            assert_eq!(self.content(), new);
            self.anchors.after_replace(&self.doc, &self.text, new)
        }
    }

    #[test]
    fn units_convert_between_bytes_utf16_and_lines() {
        let text = "aé😀\nb".repeat(700);
        let u = Units::new(&text);
        for (byte, _) in text.char_indices() {
            let (n, line) = u.of_byte(byte);
            assert_eq!(n as usize, text[..byte].encode_utf16().count());
            assert_eq!(line as usize, 1 + text[..byte].matches('\n').count());
            assert_eq!(u.byte_of(n), Some(byte));
        }
        assert_eq!(u.byte_of(3), None, "inside a surrogate pair");
        let end = text.encode_utf16().count() as u32;
        assert_eq!(u.byte_of(end), Some(text.len()));
        assert_eq!(u.byte_of(end + 1), None);
        assert_eq!(Units::new("").byte_of(0), Some(0));
    }

    #[test]
    fn unchanged_file_uses_the_exact_offset_even_for_repeated_text() {
        let text = "same line\n".repeat(400);
        for nth in [0, 7, 200, 399] {
            assert_eq!(
                find(&anchor(&text, "same", nth), &text),
                Some((nth * 10, "same"))
            );
        }
    }

    #[test]
    fn repeated_text_in_a_changed_file_detaches_instead_of_guessing() {
        let text = "same line\n".repeat(400);
        let a = anchor(&text, "same", 200);
        assert_eq!(find(&a, &format!("{text}more\n")), None);
    }

    #[test]
    fn follows_text_moved_by_edits_elsewhere() {
        let a = anchor(STORY, "brown fox", 0);
        let new = format!("% added\n\n{}", STORY.replace("Table 1", "Table 27"));
        assert_eq!(find(&a, &new).unwrap().1, "brown fox");
    }

    #[test]
    fn short_word_needs_its_surroundings() {
        let a = anchor(STORY, "river", 0);
        assert_eq!(
            find(&a, "Nothing left but a river somewhere else entirely.\n"),
            None
        );
        assert_eq!(
            find(&a, "x near the river bank.\n\\section{Two} y")
                .unwrap()
                .1,
            "river"
        );
    }

    #[test]
    fn deleting_one_of_two_similar_passages_never_moves_its_comment_to_the_other() {
        let tail = "accuracy is reported in the table and explained in the appendix of the paper, \
            together with all hyperparameters and seeds that were used for the runs.\n";
        let text = format!("First, the {tail}Middle text.\nSecond, the {tail}End.\n");
        let without_first = format!("Middle text.\nSecond, the {tail}End.\n");
        let without_second = format!("First, the {tail}Middle text.\nEnd.\n");
        for quote in ["accuracy is reported", tail.trim()] {
            let (a, b) = (anchor(&text, quote, 0), anchor(&text, quote, 1));
            assert_eq!(find(&a, &without_first), None, "{quote}");
            assert_eq!(find(&b, &without_second), None, "{quote}");
            assert_eq!(find(&a, &without_second).unwrap().1, quote);
            assert_eq!(find(&b, &without_first).unwrap().1, quote);
        }
    }

    #[test]
    fn a_duplicated_section_is_ambiguous() {
        let a = anchor(STORY, "brown fox", 0);
        let twice = format!("{STORY}{STORY}");
        let first = find(&a, &twice);
        assert!(first.is_none() || first.unwrap().0 < STORY.len());
        let body = &STORY[14..80];
        let a = anchor(
            &format!("{}{STORY}", "p".repeat(200)),
            "Results are shown",
            0,
        );
        assert!(find(&a, body).is_none());
    }

    #[test]
    fn long_unique_passage_is_found_after_being_moved() {
        let quote = "Results are shown in Table 1 and discussed below";
        let a = anchor(STORY, quote, 0);
        let moved = format!("{quote}, somewhere new.\n{}", STORY.replace(quote, "Gone"));
        assert_eq!(find(&a, &moved), Some((0, quote)));
    }

    #[test]
    fn rewrapped_paragraph_keeps_its_comment() {
        let a = anchor(STORY, "fox jumps over the lazy", 0);
        let new = STORY
            .replace("jumps over ", "jumps\n  over\n")
            .replace("Two", "2");
        assert_eq!(find(&a, &new).unwrap().1, "fox jumps\n  over\nthe lazy");
    }

    #[test]
    fn edited_quote_between_intact_surroundings_is_found() {
        let a = anchor(STORY, "Results are shown in Table 1", 0);
        let new = format!(
            "% x\n{}",
            STORY.replace("shown in Table 1", "given in Table 2")
        );
        assert_eq!(find(&a, &new).unwrap().1, "Results are given in Table 2");
        let other = STORY.replace("Results are shown in Table 1", "Completely unrelated words");
        assert_eq!(find(&a, &other), None);
    }

    #[test]
    fn deleted_text_is_not_found() {
        let a = anchor(STORY, "brown fox", 0);
        assert_eq!(find(&a, &STORY.replace("brown fox", "")), None);
        assert_eq!(find(&a, ""), None);
        assert_eq!(
            find(&a, "brown fox"),
            None,
            "no surroundings left to confirm it"
        );
    }

    #[test]
    fn small_files_and_unicode() {
        let text = "Das größte 😀 Tier";
        let a = anchor(text, "😀", 0);
        assert_eq!((a.start, a.line), (11, 1));
        assert_eq!(find(&a, &format!("Ü {text}!")).unwrap().1, "😀");
        let whole = anchor("tiny", "tiny", 0);
        assert_eq!(find(&whole, "tiny"), Some((0, "tiny")));
        assert_eq!(find(&whole, "other tiny words"), None);
    }

    #[test]
    fn blank_or_empty_ranges_have_no_anchor() {
        let u = Units::new("a   b");
        assert!(Anchor::capture(&u, 1..4, "", true).is_none());
        assert!(Anchor::capture(&u, 2..2, "", true).is_none());
        assert!(Anchor::capture(&u, 2..99, "", true).is_none());
    }

    #[test]
    fn live_anchor_follows_edits_and_does_not_grow_at_its_edges() {
        let mut l = Live::new("one two three");
        l.comment(1, "two", 0);
        l.edit(0, 0, "zero ");
        l.edit(9, 0, "[");
        l.edit(13, 0, "]");
        assert_eq!(l.content(), "zero one [two] three");
        let (rows, changed) = l.rows();
        assert_eq!(
            (rows[0].anchor.quote.as_str(), rows[0].anchor.start),
            ("two", 10)
        );
        assert!(!rows[0].detached && !changed);
        l.edit(11, 1, "WW");
        assert_eq!(
            l.rows().0[0].anchor.quote,
            "tWWo",
            "edits inside are followed"
        );
    }

    #[test]
    fn live_anchor_among_repeated_lines_stays_on_its_own_line() {
        let mut l = Live::new(&"same line\n".repeat(50));
        l.comment(1, "same", 20);
        l.edit(0, 0, "same line\nsame line\n");
        l.edit(30, 10, "");
        assert_eq!(l.rows().0[0].anchor.start, 210);
        assert_eq!(l.rows().0[0].anchor.line, 22);
    }

    #[test]
    fn deleted_text_detaches_and_comes_back_when_restored() {
        let mut l = Live::new(STORY);
        l.comment(1, "brown fox", 0);
        let at = STORY.find("brown fox").unwrap() as u32;
        l.edit(at, 9, "");
        let (rows, changed) = l.rows();
        assert!(changed && rows[0].detached);
        assert_eq!(
            rows[0].anchor.quote, "brown fox",
            "the last good quote is kept"
        );
        l.edit(at, 0, "red cat");
        assert!(
            l.rows().0[0].detached,
            "new text in its place is not the commented text"
        );
        l.edit(at, 7, "brown fox");
        let (rows, changed) = l.rows();
        assert!(changed && !rows[0].detached);
        assert_eq!(rows[0].anchor.start, at);
    }

    #[test]
    fn replacement_from_disk_repairs_anchors_inside_the_changed_block() {
        let mut l = Live::new(STORY);
        l.comment(1, "brown fox", 0);
        l.comment(2, "Table 1", 0);
        l.comment(3, "conclude", 0);
        let new = STORY
            .replace("{One}", "{1}")
            .replace("discussed below in", "omitted")
            .replace("conclude", "believe")
            .replace("quick.\n", "quick!\n");
        let rows = l.replace(&new);
        let got: Vec<_> = rows
            .iter()
            .map(|r| (r.detached, r.anchor.quote.as_str()))
            .collect();
        assert_eq!(got[0], (false, "brown fox"));
        assert_eq!(got[1], (false, "Table 1"));
        assert!(got[2].0, "{got:?}");
        assert_eq!(
            l.rows().0[0].anchor.start as usize,
            new.find("brown fox").unwrap()
        );
        l.replace(STORY);
        assert!(
            l.rows().0.iter().all(|r| !r.detached),
            "restoring the file brings all back"
        );
    }

    #[test]
    fn small_change_inside_the_quote_keeps_the_crdt_range() {
        let mut l = Live::new("alpha beta gamma delta epsilon");
        l.comment(1, "beta gamma delta", 0);
        let rows = l.replace("alpha beta gimma delta epsilon");
        assert_eq!(
            (rows[0].detached, rows[0].anchor.quote.as_str()),
            (false, "beta gimma delta")
        );
    }

    #[test]
    fn reloading_the_saved_file_restores_every_anchor() {
        let mut l = Live::new(&format!("{}{STORY}", "same line\n".repeat(30)));
        l.comment(1, "same", 11);
        l.comment(2, "brown fox", 0);
        l.edit(0, 0, "😀 new start\n");
        let saved: Vec<_> = l.rows().0;
        let mut again = Live::new(&l.content());
        let c = again.content();
        let rows = again.anchors.load(
            &again.doc,
            &again.text,
            &c,
            saved.iter().map(|r| (r.id, r.anchor.clone())).collect(),
        );
        for (a, b) in saved.iter().zip(&rows) {
            assert!(!b.detached);
            assert_eq!(a.anchor, b.anchor);
        }
    }

    #[test]
    fn random_edits_agree_with_a_marked_model() {
        let mut seed = 7u32;
        let mut rnd = |n: u32| {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
            (seed >> 16) % n
        };
        for _ in 0..60 {
            let mut l = Live::new(&"ab ab ab\n".repeat(8));
            l.comment(1, "ab ab", 5);
            let mut model: Vec<(char, bool)> = l.content().chars().map(|c| (c, false)).collect();
            let start = copies(&l.content(), "ab ab").unwrap()[5];
            for m in &mut model[start..start + 5] {
                m.1 = true;
            }
            for step in 0..25 {
                let at = rnd(model.len() as u32) as usize;
                let del = (rnd(3) as usize).min(model.len() - at);
                let ins = ["", "ab", " ", "x"][rnd(4) as usize];
                let marked = |m: &[(char, bool)]| m.iter().any(|m| m.1);
                let inside = marked(&model[..at]) && marked(&model[at + del..]);
                // keep: text that replaces the first or last commented characters may count as
                // commented or not; text typed next to intact ones must not.
                let either = !inside && marked(&model[at..at + del]) && !ins.is_empty();
                l.edit(at as u32, del as u32, ins);
                model.splice(at..at + del, ins.chars().map(|c| (c, inside)));
                if !model.iter().any(|m| m.1 && m.0 != ' ') {
                    break;
                }
                let (rows, _) = l.rows();
                assert!(!rows[0].detached, "step {step}");
                let got = &rows[0].anchor;
                if either && got.start as usize <= at && marked(&model[got.start as usize..]) {
                    let end = got.start as usize + got.quote.len();
                    if at + ins.len() <= end {
                        for m in &mut model[at..at + ins.len()] {
                            m.1 = true;
                        }
                    }
                }
                let expected: String = model.iter().filter(|m| m.1).map(|m| m.0).collect();
                assert_eq!(got.quote, expected, "step {step}");
                let start = model.iter().position(|m| m.1).unwrap();
                assert_eq!(got.start as usize, start, "step {step}");
            }
        }
    }

    #[test]
    fn positions_from_a_browser_resolve_against_the_server_document() {
        let l = Live::new("one two three");
        let (s, e) = pin(&l.doc, &l.text, &(4..7)).unwrap();
        let enc = |i: &StickyIndex| B64.encode(i.encode_v1());
        assert_eq!(resolve_encoded(&l.doc, &enc(&s), &enc(&e)), Some(4..7));
        let other = Live::new("one two three");
        assert_eq!(resolve_encoded(&other.doc, &enc(&s), &enc(&e)), None);
        assert_eq!(resolve_encoded(&l.doc, "!!", "AA=="), None);
    }
}
