//! The colours of `01-foundation.css` and `22-light-look.css` that this screen needs.
use gpui::{Global, Rgba, rgb};

#[derive(Clone, Copy)]
pub struct Theme {
    pub dark: bool,
    pub ground: Rgba,
    pub card: Rgba,
    pub hover: Rgba,
    pub selected: Rgba,
    pub hairline: Rgba,
    pub hairline_strong: Rgba,
    pub row_line: Rgba,
    pub text: Rgba,
    pub text2: Rgba,
    pub text3: Rgba,
    pub accent: Rgba,
    pub selection: Rgba,
    pub speakers: [Rgba; 6],
    pub tags: [Rgba; 11],
}

impl Global for Theme {}

pub fn dark() -> Theme {
    Theme {
        dark: true,
        ground: rgb(0x101214),
        card: rgb(0x171a1d),
        hover: rgb(0x202428),
        selected: rgb(0x2b3136),
        hairline: rgb(0x343a40),
        hairline_strong: rgb(0x434a50),
        row_line: rgb(0x262b2f),
        text: rgb(0xe7e9e6),
        text2: rgb(0xb8bfbc),
        text3: rgb(0x848c89),
        accent: rgb(0xb8a8c9),
        selection: gpui::rgba(0xb8a8c955),
        speakers: [0xc9b8dc, 0x9fb0d8, 0xd3a9c0, 0x8fb6c4, 0xb0a0c0, 0xd8c6b8].map(rgb),
        tags: [
            0xb8a8c9, 0xa8b0c8, 0x8ba8c4, 0x7cb8b2, 0xc3b5db, 0xc49eb8, 0x98a6d4, 0x65ad8a,
            0x88b498, 0xd2a85c, 0x838b88,
        ]
        .map(rgb),
    }
}

pub fn light() -> Theme {
    Theme {
        dark: false,
        ground: rgb(0xeceff4),
        card: rgb(0xf7f9fc),
        hover: rgb(0xe7ebf1),
        selected: rgb(0xd6dce5),
        hairline: rgb(0xcbd1da),
        hairline_strong: rgb(0xabb4c2),
        row_line: rgb(0xd8dde4),
        text: rgb(0x101112),
        text2: rgb(0x34393e),
        text3: rgb(0x545a5d),
        accent: rgb(0x4b3962),
        selection: gpui::rgba(0x4b396240),
        speakers: [0x4c2173, 0x283e7d, 0x6a244c, 0x1b4657, 0x24521a, 0x452a16].map(rgb),
        tags: [
            0x604676, 0x516284, 0x35678c, 0x23665f, 0x715791, 0x824664, 0x435e99, 0x216646,
            0x416c48, 0x805918, 0x545a5d,
        ]
        .map(rgb),
    }
}
