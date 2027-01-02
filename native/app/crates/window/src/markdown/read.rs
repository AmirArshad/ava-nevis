//! Reads the Markdown of a model. Its words are never trusted: there are no links, no pictures and no HTML, and only the
//! sources that the app itself gives become something to press. The rules are those of `markdown-render-helpers.js`.
use std::rc::Rc;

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
    },
    Rule,
}

#[derive(Default)]
pub(super) struct Document {
    pub blocks: Vec<Block>,
    pub texts: Vec<Text>,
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
fn without_own_signs(text: &str) -> String {
    text.replace([BOX, crate::text::ISOLATE, crate::text::ISOLATE_END], "")
}

pub(super) fn read(text: &str, citations: &[Citation], kind: Kind) -> Document {
    let mut reader = Reader {
        kind,
        citations,
        document: Document::default(),
    };
    let text = without_own_signs(text);
    let tree = if is_too_much(&text) {
        None
    } else {
        markdown::to_mdast(&text, &options()).ok()
    };
    let nodes = tree.as_ref().and_then(Node::children);
    let blocks = match nodes.filter(|nodes| cells_in(nodes, 0) <= MAX_CELLS) {
        Some(nodes) => reader.blocks(nodes, None, 0),
        None => {
            let content = Content::from(text);
            vec![Block::Paragraph(reader.keep(content, Vec::new(), "\n\n"))]
        }
    };
    reader.document.blocks = blocks;
    reader.document
}

struct Reader<'a> {
    kind: Kind,
    citations: &'a [Citation],
    document: Document,
}

/// Where a list, quote or table begins among the texts, so that most of them can decide its side.
type Side = Option<bool>;

impl Reader<'_> {
    fn keep(&mut self, content: Content, citations: Vec<Citation>, gap: &'static str) -> usize {
        self.document.texts.push(Text {
            content: Rc::new(content),
            citations,
            gap,
        });
        self.document.texts.len() - 1
    }

    /// `side` is the one of the list, quote or table around these blocks.
    fn blocks(&mut self, nodes: &[Node], side: Side, depth: usize) -> Vec<Block> {
        nodes.iter().filter_map(|node| self.block(node, side, depth)).collect()
    }

    fn block(&mut self, node: &Node, side: Side, depth: usize) -> Option<Block> {
        if depth > MAX_DEPTH {
            return None;
        }
        let rtl = || side.unwrap_or_else(|| self.side_of(node));
        Some(match node {
            Node::Paragraph(paragraph) => {
                let line = self.line(&paragraph.children, "");
                Block::Paragraph(self.keep_line(line, side, "\n\n", false)?)
            }
            Node::Heading(heading) => {
                let line = self.line(&heading.children, "");
                Block::Heading(self.keep_line(line, side, "\n\n", false)?)
            }
            Node::List(list) => {
                let rtl = rtl();
                let items = list.children.iter().map(|item| self.item(item, rtl, depth)).collect();
                Block::List {
                    start: list.ordered.then(|| list.start.unwrap_or(1)),
                    rtl,
                    items,
                }
            }
            Node::Blockquote(quote) => {
                let rtl = rtl();
                let blocks = self.blocks(&quote.children, Some(rtl), depth + 1);
                Block::Quote { rtl, blocks }
            }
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
            Node::Table(table) => {
                let rtl = rtl();
                let rows = table.children.iter().filter_map(Node::children);
                let rows = rows.map(|cells| self.cells(cells, rtl)).collect();
                Block::Table { rtl, rows }
            }
            Node::ThematicBreak(_) => Block::Rule,
            _ => return None,
        })
    }

    fn cells(&mut self, cells: &[Node], rtl: bool) -> Vec<usize> {
        let cells = cells.iter().enumerate().filter_map(|(number, cell)| {
            let line = self.line(cell.children()?, "");
            self.keep_line(line, Some(rtl), if number == 0 { "\n" } else { "\t" }, true)
        });
        cells.collect()
    }

    fn item(&mut self, item: &Node, rtl: bool, depth: usize) -> Vec<Block> {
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
        let first = self.keep_line(line, Some(rtl), "\n", true).map(Block::Paragraph);
        first
            .into_iter()
            .chain(self.blocks(rest, Some(rtl), depth + 1))
            .collect()
    }

    /// The side of a list, quote or table: the one of most texts in it. The first one decides when both are as frequent.
    fn side_of(&self, node: &Node) -> bool {
        let mut found = Vec::new();
        self.directions(node, 0, &mut found);
        let rtl = found.iter().filter(|rtl| **rtl).count();
        if rtl * 2 == found.len() {
            found.first().copied().unwrap_or(false)
        } else {
            rtl * 2 > found.len()
        }
    }

    fn directions(&self, node: &Node, depth: usize, found: &mut Vec<bool>) {
        match node {
            Node::Paragraph(_) | Node::Heading(_) | Node::TableCell(_) => {
                let line = self.line(node.children().map_or(&[], Vec::as_slice), "");
                found.extend(direction::of(&line.content));
            }
            _ if depth > MAX_DEPTH => {}
            _ => {
                for child in node.children().into_iter().flatten() {
                    self.directions(child, depth + 1, found);
                }
            }
        }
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
    fn keep_line(&mut self, mut line: Line, side: Side, gap: &'static str, stays: bool) -> Option<usize> {
        if line.content.text.is_empty() && !stays {
            return None;
        }
        line.content.direction = match direction::of(&line.content).or(side) {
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
