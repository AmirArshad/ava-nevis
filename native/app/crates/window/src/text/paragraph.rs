use std::{panic::Location, rc::Rc};

use gpui_kit::{
    AnyElement, App, AvailableSpace, Bounds, CursorStyle, Element, ElementId, Entity, GlobalElementId, Hitbox,
    HitboxBehavior, InspectorElementId, LayoutId, Pixels, Role, Size, Style, Window, accesskit, fill, point, px, size,
};

use super::{BOX, Content, ISOLATE, ISOLATE_END, TextSelection, TextStyle, layout::Layout};
use crate::theme::Theme;

/// A text that is drawn right in both directions, and that can be part of a selection.
pub struct Paragraph {
    content: Rc<Content>,
    style: TextStyle,
    boxes: Vec<AnyElement>,
    part: Option<(Entity<TextSelection>, usize)>,
    wraps: bool,
}

impl Paragraph {
    pub fn new(content: Rc<Content>, style: TextStyle) -> Self {
        Self {
            content,
            style,
            boxes: Vec::new(),
            part: None,
            wraps: true,
        }
    }

    /// Makes it the part with this number of a selection, which has to hold the same text there.
    pub fn part(mut self, selection: &Entity<TextSelection>, number: usize) -> Self {
        self.part = Some((selection.clone(), number));
        self
    }

    /// What is drawn for each U+FFFC in the text, in their order.
    pub fn boxes(mut self, boxes: Vec<AnyElement>) -> Self {
        self.boxes = boxes;
        self
    }

    /// Lines stay as long as they are.
    pub fn unbroken(mut self) -> Self {
        self.wraps = false;
        self
    }
}

/// The text without what only the drawing needs.
pub(super) fn plain(text: &str) -> String {
    text.replace([BOX, ISOLATE, ISOLATE_END], "")
}

pub struct Prepared {
    layout: Rc<Layout>,
    bands: Vec<Bounds<Pixels>>,
    hitbox: Option<Hitbox>,
}

impl Element for Paragraph {
    /// The size of each box.
    type RequestLayoutState = Vec<Size<Pixels>>;
    type PrepaintState = Prepared;

    fn id(&self) -> Option<ElementId> {
        self.part.as_ref().map(|(_, number)| ("part", *number).into())
    }

    fn source_location(&self) -> Option<&'static Location<'static>> {
        None
    }

    fn a11y_role(&self) -> Option<accesskit::Role> {
        self.part.is_some().then_some(Role::Label)
    }

    fn write_a11y_info(&self, node: &mut accesskit::Node) {
        node.set_value(plain(&self.content.text));
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        let free = size(AvailableSpace::MaxContent, AvailableSpace::MaxContent);
        let sizes: Vec<_> = self
            .boxes
            .iter_mut()
            .map(|item| item.layout_as_root(free, window, cx))
            .collect();
        let (content, style, wraps, boxes) = (self.content.clone(), self.style, self.wraps, sizes.clone());
        let id = window.request_measured_layout(Style::default(), move |known, available, window, cx| {
            let room = known.width.or(match available.width {
                AvailableSpace::Definite(width) => Some(width),
                // The text can be cut anywhere, so it never keeps its parent from getting smaller.
                AvailableSpace::MinContent if wraps => return size(px(0.), style.line_height),
                AvailableSpace::MinContent | AvailableSpace::MaxContent => None,
            });
            let needed = Layout::new(&content, &style, &boxes, None, room.filter(|_| wraps), window, cx).size();
            size(known.width.unwrap_or(needed.width), needed.height)
        });
        (id, sizes)
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        boxes: &mut Self::RequestLayoutState,
        window: &mut Window,
        cx: &mut App,
    ) -> Prepared {
        let room = bounds.size.width;
        let layout = Layout::new(
            &self.content,
            &self.style,
            boxes,
            None,
            self.wraps.then_some(room),
            window,
            cx,
        );
        let layout = Rc::new(layout);
        for (number, middle) in layout.boxes(room) {
            if let (Some(item), Some(size)) = (self.boxes.get_mut(number), boxes.get(number)) {
                item.prepaint_at(bounds.origin + middle - point(px(0.), size.height / 2.), window, cx);
            }
        }
        let bands = self.part.as_ref().map_or(Vec::new(), |(selection, number)| {
            let selection = selection.read(cx);
            selection.drew(*number, bounds, layout.clone());
            selection
                .range_in(*number)
                .map_or(Vec::new(), |range| layout.bands(&range, room))
        });
        let hitbox = self
            .part
            .as_ref()
            .map(|_| window.insert_hitbox(bounds, HitboxBehavior::Normal));
        Prepared { layout, bands, hitbox }
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut Self::RequestLayoutState,
        prepared: &mut Prepared,
        window: &mut Window,
        cx: &mut App,
    ) {
        if let Some(hitbox) = &prepared.hitbox {
            window.set_cursor_style(CursorStyle::IBeam, hitbox);
        }
        let ground = Theme::global(cx).colours.accent_glow;
        for band in &prepared.bands {
            window.paint_quad(fill(*band + bounds.origin, ground));
        }
        prepared.layout.paint(bounds, window, cx);
        for item in &mut self.boxes {
            item.paint(window, cx);
        }
    }
}
