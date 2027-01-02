//! Reads the Markdown of a model. Its words are never trusted: there are no links, no pictures and no HTML, and only the
//! sources that the app itself gives become something to press. The rules are those of `markdown-render-helpers.js`.
use std::{borrow::Cow, rc::Rc};

use gpui_kit::SharedString;
use markdown::{Constructs, ParseOptions, mdast::Node};

use super::{
    Citation, Kind, direction,
    words::{Piece, isolate_quotes, without_tags},
};
use crate::text::{BOX, Content, Direction, Mark};

/// Longer or deeper than any answer. Past it the words are shown as they are, because reading them could take too long.
const MAX_LENGTH: usize = 200_000;
const MAX_DEPTH: usize = 24;
/// The parser needs four times as long for twice as many lines or cells. Every row is drawn with the cells of the widest.
const MAX_LINES: usize = 4000;
const MAX_CELLS: usize = 4000;

/// One text that is drawn and selected as a whole.
#[derive(PartialEq)]
pub(super) struct Text {
    pub content: Rc<Content>,
    /// One for each box in the text.
    pub citations: Vec<Citation>,
    /// What is copied between it and the one before.
    pub gap: &'static str,
}

/// Texts are named by their place in `Document::texts`.
pub(super) enum Block {
    Paragraph(usize),
    Heading(usize),
    List {
        /// The number of the first item, when they have one.
        start: Option<u32>,
        rtl: bool,
        items: Vec<Vec<Block>>,
    },
    Quote {
        rtl: bool,
        blocks: Vec<Block>,
    },
    Code {
        text: usize,
        /// The words as they came, for the button that copies them.
        raw: SharedString,
    },
    /// The first row is the header.
    Table {
        rtl: bool,
        rows: Vec<Vec<usize>>,
        /// Precomputed column width weights so rendering never recomputes them per frame.
        shares: Vec<f32>,
    },
    Rule,
}

#[derive(Default)]
pub(super) struct Document {
    pub blocks: Vec<Block>,
    pub texts: Vec<Text>,
    /// Maps each index in `texts` to its top-level index in `blocks`.
    pub block_of: Vec<usize>,
}

impl Document {
    /// Length of the leading prefix of top-level blocks whose resolved content is identical to `other`.
    pub(super) fn common_prefix_blocks(&self, other: &Self) -> usize {
        self.blocks
            .iter()
            .zip(&other.blocks)
            .take_while(|(a, b)| self.block_eq(a, other, b))
            .count()
    }

    fn text_eq(&self, a: usize, other: &Self, b: usize) -> bool {
        match (self.texts.get(a), other.texts.get(b)) {
            (Some(ta), Some(tb)) => ta == tb,
            _ => false,
        }
    }

    fn block_eq(&self, a: &Block, other: &Self, b: &Block) -> bool {
        match (a, b) {
            (Block::Paragraph(x), Block::Paragraph(y)) | (Block::Heading(x), Block::Heading(y)) => {
                self.text_eq(*x, other, *y)
            }
            (
                Block::List {
                    start: s1,
                    rtl: r1,
                    items: i1,
                },
                Block::List {
                    start: s2,
                    rtl: r2,
                    items: i2,
                },
            ) => {
                s1 == s2
                    && r1 == r2
                    && i1.len() == i2.len()
                    && i1.iter().zip(i2).all(|(a_blocks, b_blocks)| {
                        a_blocks.len() == b_blocks.len()
                            && a_blocks
                                .iter()
                                .zip(b_blocks)
                                .all(|(ab, bb)| self.block_eq(ab, other, bb))
                    })
            }
            (Block::Quote { rtl: r1, blocks: b1 }, Block::Quote { rtl: r2, blocks: b2 }) => {
                r1 == r2 && b1.len() == b2.len() && b1.iter().zip(b2).all(|(ab, bb)| self.block_eq(ab, other, bb))
            }
            (Block::Code { text: t1, raw: r1 }, Block::Code { text: t2, raw: r2 }) => {
                r1 == r2 && self.text_eq(*t1, other, *t2)
            }
            (
                Block::Table {
                    rtl: r1,
                    rows: rows1,
                    shares: sh1,
                },
                Block::Table {
                    rtl: r2,
                    rows: rows2,
                    shares: sh2,
                },
            ) => {
                r1 == r2
                    && sh1 == sh2
                    && rows1.len() == rows2.len()
                    && rows1.iter().zip(rows2).all(|(row1, row2)| {
                        row1.len() == row2.len() && row1.iter().zip(row2).all(|(c1, c2)| self.text_eq(*c1, other, *c2))
                    })
            }
            (Block::Rule, Block::Rule) => true,
            _ => false,
        }
    }
}

fn options() -> ParseOptions {
    ParseOptions {
        constructs: Constructs {
            // A tag stays as the words that it is. So do names for links and notes, which nothing here could follow.
            html_flow: false,
            html_text: false,
            definition: false,
            gfm_autolink_literal: false,
            gfm_footnote_definition: false,
            gfm_label_start_footnote: false,
            ..Constructs::gfm()
        },
        ..ParseOptions::gfm()
    }
}

/// Whether the text is not one to read but one that was made to keep the app busy.
fn is_too_much(text: &str) -> bool {
    let is_deep = |line: &str| {
        let opens = line.trim_end_matches(['-', '*', '_', ' ']).chars();
        let opens = opens.take_while(|c| matches!(c, '>' | '-' | '*' | '+' | ' ' | '\t' | '.' | ')' | '0'..='9'));
        opens.filter(|c| matches!(c, '>' | '-' | '*' | '+' | '.' | ')')).count() > MAX_DEPTH
    };
    text.len() > MAX_LENGTH
        || text.matches('\n').count() > MAX_LINES
        || text.matches('|').count() > MAX_CELLS
        || text.matches(['*', '_', '~', '[']).count() > MAX_LENGTH / 40
        || text.lines().any(is_deep)
}

/// The cells that all tables in it are drawn with.
fn cells_in(nodes: &[Node], depth: usize) -> usize {
    let cells = nodes.iter().map(|node| match node {
        Node::Table(table) => {
            let rows = table.children.iter().filter_map(Node::children);
            table.children.len() * rows.map(Vec::len).max().unwrap_or(0)
        }
        _ if depth > MAX_DEPTH => 0,
        _ => cells_in(node.children().map_or(&[], Vec::as_slice), depth + 1),
    });
    cells.sum()
}

/// What BOX and the marks around quotes mean is for the app to say. Markdown can also write them as `&#xFFFC;`.
pub(super) fn without_own_signs(text: &str) -> Cow<'_, str> {
    const OWN: [char; 3] = [BOX, crate::text::ISOLATE, crate::text::ISOLATE_END];
    if text.contains(OWN) {
        Cow::Owned(text.replace(OWN, ""))
    } else {
        Cow::Borrowed(text)
    }
}

pub(super) fn read(text: &str, citations: &[Citation], kind: Kind) -> Document {
    let mut reader = Reader {
        kind,
        citations,
        document: Document::default(),
        votes: None,
    };
    let text = without_own_signs(text);
    let tree = if is_too_much(&text) {
        None
    } else {
        markdown::to_mdast(&text, &options()).ok()
    };
    let nodes = tree.as_ref().and_then(Node::children);
    let blocks = match nodes.filter(|nodes| cells_in(nodes, 0) <= MAX_CELLS) {
        Some(nodes) => reader.blocks(nodes, false, 0),
        None => {
            let content = Content::from(text.into_owned());
            vec![Block::Paragraph(reader.keep(content, Vec::new(), "\n\n"))]
        }
    };
    reader.document.block_of = vec![0; reader.document.texts.len()];
    for (top, block) in blocks.iter().enumerate() {
        mark_block_of(block, top, &mut reader.document.block_of);
    }
    reader.document.blocks = blocks;
    reader.document
}

fn mark_block_of(block: &Block, top: usize, block_of: &mut [usize]) {
    match block {
        Block::Paragraph(n) | Block::Heading(n) | Block::Code { text: n, .. } => {
            if let Some(slot) = block_of.get_mut(*n) {
                *slot = top;
            }
        }
        Block::List { items, .. } => {
            for item in items {
                for child in item {
                    mark_block_of(child, top, block_of);
                }
            }
        }
        Block::Quote { blocks, .. } => {
            for child in blocks {
                mark_block_of(child, top, block_of);
            }
        }
        Block::Table { rows, .. } => {
            for row in rows {
                for &n in row {
                    if let Some(slot) = block_of.get_mut(n) {
                        *slot = top;
                    }
                }
            }
        }
        Block::Rule => {}
    }
}

fn set_block_rtl(block: &mut Block, value: bool) {
    match block {
        Block::List { rtl, items, .. } => {
            *rtl = value;
            for item in items {
                for child in item {
                    set_block_rtl(child, value);
                }
            }
        }
        Block::Quote { rtl, blocks } => {
            *rtl = value;
            for child in blocks {
                set_block_rtl(child, value);
            }
        }
        Block::Table { rtl, .. } => *rtl = value,
        Block::Paragraph(_) | Block::Heading(_) | Block::Code { .. } | Block::Rule => {}
    }
}

struct Reader<'a> {
    kind: Kind,
    citations: &'a [Citation],
    document: Document,
    /// Direction votes collected during a single-pass parse of a top-level list, quote, or table.
    votes: Option<Vec<bool>>,
}

impl Reader<'_> {
    fn keep(&mut self, content: Content, citations: Vec<Citation>, gap: &'static str) -> usize {
        self.document.texts.push(Text {
            content: Rc::new(content),
            citations,
            gap,
        });
        self.document.texts.len() - 1
    }

    fn resolve_container(&mut self, in_container: bool, build: impl FnOnce(&mut Self) -> Block) -> Block {
        if in_container {
            return build(self);
        }
        let first_text = self.document.texts.len();
        self.votes = Some(Vec::new());
        let mut block = build(self);
        let votes = self.votes.take().unwrap_or_default();
        let rtl_count = votes.iter().filter(|rtl| **rtl).count();
        let rtl = if rtl_count * 2 == votes.len() {
            votes.first().copied().unwrap_or(false)
        } else {
            rtl_count * 2 > votes.len()
        };
        let fallback = if rtl { Direction::Rtl } else { Direction::Ltr };
        for text in &mut self.document.texts[first_text..] {
            if let Some(content) = Rc::get_mut(&mut text.content)
                && content.direction == Direction::Auto
            {
                content.direction = fallback;
            }
        }
        set_block_rtl(&mut block, rtl);
        block
    }

    fn table_shares(&self, rows: &[Vec<usize>]) -> Vec<f32> {
        let columns = rows.iter().map(Vec::len).max().unwrap_or(0);
        let length = |number: &usize| {
            self.document.texts.get(*number).map_or(0, |text| {
                // A source is as wide as its name and time, with the edges of its button.
                let sources = text
                    .citations
                    .iter()
                    .map(|citation| citation.short_title().chars().count() + 10);
                text.content.text.chars().count() + sources.sum::<usize>()
            })
        };
        (0..columns)
            .map(|column| {
                let longest = rows.iter().filter_map(|row| row.get(column)).map(length).max();
                longest.unwrap_or(0).clamp(6, 48) as f32
            })
            .collect()
    }

    /// `in_container` is true inside a top-level list, quote, or table whose direction is being voted on.
    fn blocks(&mut self, nodes: &[Node], in_container: bool, depth: usize) -> Vec<Block> {
        nodes
            .iter()
            .filter_map(|node| self.block(node, in_container, depth))
            .collect()
    }

    fn block(&mut self, node: &Node, in_container: bool, depth: usize) -> Option<Block> {
        if depth > MAX_DEPTH {
            return None;
        }
        Some(match node {
            Node::Paragraph(paragraph) => {
                let line = self.line(&paragraph.children, "");
                Block::Paragraph(self.keep_line(line, "\n\n", false)?)
            }
            Node::Heading(heading) => {
                let line = self.line(&heading.children, "");
                Block::Heading(self.keep_line(line, "\n\n", false)?)
            }
            Node::List(list) => self.resolve_container(in_container, |this| {
                let items = list.children.iter().map(|item| this.item(item, depth)).collect();
                Block::List {
                    start: list.ordered.then(|| list.start.unwrap_or(1)),
                    rtl: false,
                    items,
                }
            }),
            Node::Blockquote(quote) => self.resolve_container(in_container, |this| {
                let blocks = this.blocks(&quote.children, true, depth + 1);
                Block::Quote { rtl: false, blocks }
            }),
            Node::Code(code) => {
                let content = Content {
                    // A tab has no width of its own in a line of text.
                    text: code.value.replace('\t', "    ").into(),
                    marks: Vec::new(),
                    direction: Direction::Ltr,
                };
                Block::Code {
                    text: self.keep(content, Vec::new(), "\n\n"),
                    raw: code.value.clone().into(),
                }
            }
            Node::Table(table) => self.resolve_container(in_container, |this| {
                let rows = table.children.iter().filter_map(Node::children);
                let rows: Vec<Vec<usize>> = rows.map(|cells| this.cells(cells)).collect();
                let shares = this.table_shares(&rows);
                Block::Table {
                    rtl: false,
                    rows,
                    shares,
                }
            }),
            Node::ThematicBreak(_) => Block::Rule,
            _ => return None,
        })
    }

    fn cells(&mut self, cells: &[Node]) -> Vec<usize> {
        let cells = cells.iter().enumerate().filter_map(|(number, cell)| {
            let line = self.line(cell.children()?, "");
            self.keep_line(line, if number == 0 { "\n" } else { "\t" }, true)
        });
        cells.collect()
    }

    fn item(&mut self, item: &Node, depth: usize) -> Vec<Block> {
        let Node::ListItem(item) = item else { return Vec::new() };
        let tick = match item.checked {
            Some(true) => "☑ ",
            Some(false) => "☐ ",
            None => "",
        };
        // The marker stands beside a text, also when the item has none.
        let (own, rest) = match item.children.split_first() {
            Some((Node::Paragraph(own), rest)) => (own.children.as_slice(), rest),
            _ => (&[][..], item.children.as_slice()),
        };
        let line = self.line(own, tick);
        let first = self.keep_line(line, "\n", true).map(Block::Paragraph);
        first.into_iter().chain(self.blocks(rest, true, depth + 1)).collect()
    }

    fn line(&self, nodes: &[Node], start: &str) -> Line {
        let mut line = Line {
            content: start.to_owned().into(),
            ..Line::default()
        };
        let mut text = start.to_owned();
        self.inline(nodes, Mark::default(), &mut line, &mut text, 0);
        line.content.text = text.trim_end().to_owned().into();
        let end = line.content.text.len();
        line.content.marks.retain_mut(|(range, _)| {
            range.end = range.end.min(end);
            range.start < range.end
        });
        line
    }

    /// Nothing for a text without a word, unless its place has to stay.
    fn keep_line(&mut self, mut line: Line, gap: &'static str, stays: bool) -> Option<usize> {
        if line.content.text.is_empty() && !stays {
            return None;
        }
        let own = direction::of(&line.content);
        if let (Some(votes), Some(rtl)) = (&mut self.votes, own) {
            votes.push(rtl);
        }
        line.content.direction = match own {
            Some(true) => Direction::Rtl,
            Some(false) => Direction::Ltr,
            None => Direction::Auto,
        };
        Some(self.keep(line.content, line.citations, gap))
    }

    fn inline(&self, nodes: &[Node], mark: Mark, line: &mut Line, text: &mut String, depth: usize) {
        for node in nodes {
            let inner = match node {
                Node::Strong(_) => Mark { strong: true, ..mark },
                Node::Emphasis(_) => Mark { italic: true, ..mark },
                Node::Delete(_) => Mark { struck: true, ..mark },
                _ => mark,
            };
            match node {
                Node::Text(words) => self.words(&words.value, mark, line, text),
                Node::InlineCode(code) => {
                    line.last = None;
                    line.add(text, &code.value, Mark { code: true, ..mark });
                }
                Node::Break(_) => {
                    line.last = None;
                    text.push('\n');
                }
                // Its words are all that stays of a picture.
                Node::Image(image) => {
                    line.last = None;
                    line.add(text, &without_own_signs(&image.alt), mark);
                }
                _ if depth < MAX_DEPTH * 2 => {
                    let children = node.children().map_or(&[][..], Vec::as_slice);
                    self.inline(children, inner, line, text, depth + 1);
                }
                _ => line.add(text, &without_own_signs(&node.to_string()), inner),
            }
        }
    }

    fn words(&self, words: &str, mark: Mark, line: &mut Line, text: &mut String) {
        // In an answer each line stays one, as in a message. A summary is written for lines that flow.
        let words = without_tags(&without_own_signs(words), self.kind == Kind::Chat);
        for (number, words) in words.split('\n').enumerate() {
            if number > 0 {
                line.last = None;
                text.truncate(text.trim_end_matches(' ').len());
                text.push('\n');
            }
            let words = isolate_quotes(words);
            if self.kind == Kind::Summary {
                line.add(text, &words, mark);
                continue;
            }
            for piece in Piece::all(&words) {
                match piece {
                    Piece::Words(words) => {
                        if !words.trim().is_empty() {
                            line.last = None;
                        }
                        line.add(text, words, mark);
                    }
                    Piece::Source(id) => {
                        // One that the app does not know was made up, so nothing of it is shown.
                        let Some(citation) = self.citations.iter().rfind(|known| known.evidence_id == id) else {
                            continue;
                        };
                        if line.last.as_ref().is_some_and(|last| last.is_same_place(citation)) {
                            text.truncate(line.after_last);
                            continue;
                        }
                        line.add(text, &BOX.to_string(), Mark::default());
                        line.citations.push(citation.clone());
                        line.last = Some(citation.clone());
                        line.after_last = text.len();
                    }
                }
            }
        }
    }
}

#[derive(Default)]
struct Line {
    content: Content,
    citations: Vec<Citation>,
    /// The source that stands right before this place. The same one is not drawn again beside it.
    last: Option<Citation>,
    after_last: usize,
}

impl Line {
    fn add(&mut self, text: &mut String, words: &str, mark: Mark) {
        let start = text.len();
        text.push_str(words);
        if mark == Mark::default() || words.is_empty() {
            return;
        }
        match self.content.marks.last_mut() {
            Some((range, last)) if range.end == start && *last == mark => range.end = text.len(),
            _ => self.content.marks.push((start..text.len(), mark)),
        }
    }
}
