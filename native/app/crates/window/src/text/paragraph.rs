use std::{cell::RefCell, panic::Location, rc::Rc};

use gpui_kit::{
    AnyElement, App, AvailableSpace, Bounds, CursorStyle, Element, ElementId, Entity, GlobalElementId, Hitbox,
    HitboxBehavior, Hsla, InspectorElementId, LayoutId, Pixels, Role, Size, Style, Window, accesskit, fill, point, px,
    size,
};

use super::{
    BOX, Content, ISOLATE, ISOLATE_END, TextSelection, TextStyle,
    layout::{Layout, LayoutKey},
};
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

type SharedLayout = Rc<RefCell<Option<(LayoutKey, Rc<Layout>)>>>;

#[derive(Clone)]
struct MeasureKey {
    content: Rc<Content>,
    style: TextStyle,
    code_ink: Hsla,
    boxes: Vec<Size<Pixels>>,
    wraps: bool,
    scale_factor_bits: u32,
    rem_size: Pixels,
}

impl PartialEq for MeasureKey {
    fn eq(&self, other: &Self) -> bool {
        (Rc::ptr_eq(&self.content, &other.content) || *self.content == *other.content)
            && self.style == other.style
            && self.code_ink == other.code_ink
            && self.boxes == other.boxes
            && self.wraps == other.wraps
            && self.scale_factor_bits == other.scale_factor_bits
            && self.rem_size == other.rem_size
    }
}

fn layout_with_cache(cache: &SharedLayout, key: LayoutKey, window: &Window, cx: &App) -> Rc<Layout> {
    if let Some((cached_key, cached)) = cache.borrow().as_ref()
        && *cached_key == key
    {
        return cached.clone();
    }
    let layout = Rc::new(Layout::new(
        &key.content,
        &key.style,
        &key.boxes,
        key.unfinished.clone(),
        key.wrap,
        window,
        cx,
    ));
    *cache.borrow_mut() = Some((key, layout.clone()));
    layout
}

pub struct LayoutState {
    boxes: Vec<Size<Pixels>>,
    cache: SharedLayout,
}

pub struct Prepared {
    layout: Rc<Layout>,
    bands: Vec<Bounds<Pixels>>,
    hitbox: Option<Hitbox>,
}

impl Element for Paragraph {
    /// The size of each box and the shared layout cache from `request_layout` to `prepaint`.
    type RequestLayoutState = LayoutState;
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
        global_id: Option<&GlobalElementId>,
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
        let cache = match global_id {
            Some(id) => window.with_element_state::<SharedLayout, _>(id, |state, _| {
                let cell = state.unwrap_or_default();
                (cell.clone(), cell)
            }),
            None => SharedLayout::default(),
        };
        let code_ink: Hsla = Theme::global(cx).colours.accent_strong.into();
        let scale_factor_bits = window.scale_factor().to_bits();
        let rem_size = window.rem_size();
        let measure_key = MeasureKey {
            content: self.content.clone(),
            style: self.style,
            code_ink,
            boxes: sizes.clone(),
            wraps: self.wraps,
            scale_factor_bits,
            rem_size,
        };
        let (content, style, wraps, boxes, shared) = (
            self.content.clone(),
            self.style,
            self.wraps,
            sizes.clone(),
            cache.clone(),
        );
        let id =
            window.request_keyed_measured_layout(Style::default(), measure_key, move |known, available, window, cx| {
                let room = known.width.or(match available.width {
                    AvailableSpace::Definite(width) => Some(width),
                    // The text can be cut anywhere, so it never keeps its parent from getting smaller.
                    AvailableSpace::MinContent if wraps => return size(px(0.), style.line_height),
                    AvailableSpace::MinContent | AvailableSpace::MaxContent => None,
                });
                let key = LayoutKey {
                    content: content.clone(),
                    style,
                    code_ink: Theme::global(cx).colours.accent_strong.into(),
                    boxes: boxes.clone(),
                    unfinished: None,
                    wrap: room.filter(|_| wraps),
                    scale_factor_bits: window.scale_factor().to_bits(),
                    rem_size: window.rem_size(),
                };
                let needed = layout_with_cache(&shared, key, window, cx).size();
                size(known.width.unwrap_or(needed.width), needed.height)
            });
        (id, LayoutState { boxes: sizes, cache })
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        state: &mut Self::RequestLayoutState,
        window: &mut Window,
        cx: &mut App,
    ) -> Prepared {
        let (boxes, cache) = (&mut state.boxes, &state.cache);
        let room = bounds.size.width;
        let key = LayoutKey {
            content: self.content.clone(),
            style: self.style,
            code_ink: Theme::global(cx).colours.accent_strong.into(),
            boxes: boxes.clone(),
            unfinished: None,
            wrap: self.wraps.then_some(room),
            scale_factor_bits: window.scale_factor().to_bits(),
            rem_size: window.rem_size(),
        };
        let layout = layout_with_cache(cache, key, window, cx);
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
