//! Pure-Rust TrueType / TTC rasterizer backed by `fontdue` with bounded glyph & outline caches.
//!
//! Font resolution order:
//! 1. Stock BMW MGU fonts (`BMWTARG.ttf` Regular, `BMWTALG.ttf` Light) from `BMW_FONT_DIR`,
//!    `/var/opt/cluster-render/fonts`, `<data_dir>/fonts`, or `/mnt/dataro/dataro2/hmi/common/font`.
//! 2. Embedded `latin_auto.pack` (`LAUT1` + zlib TTF) so offline tests & fallback runs render crisp
//!    vector typography with zero external font dependencies.
//! 3. On-demand CJK / Cyrillic / system `.ttf`/`.ttc` fallbacks + `cjk_gothic.pack` (`CGOT1` + zlib)
//!    loaded lazily only when a non-ASCII glyph missing from the primary font is requested.

use std::collections::{HashMap, VecDeque};
use std::env;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use flate2::read::ZlibDecoder;
use fontdue::{Font, FontSettings};

pub const DEFAULT_MGU_FONT_DIR: &str = "/mnt/dataro/dataro2/hmi/common/font";
pub const SHARED_FONT_DIR: &str = "/var/opt/cluster-render/fonts";
pub const LATIN_PACK_FILENAME: &str = "latin_auto.pack";
pub const CJK_PACK_FILENAME: &str = "cjk_gothic.pack";

/// Maximum cached rasterized glyphs in RAM (bounded LRU).
pub const GLYPH_CACHE_MAX: usize = 640;
/// Maximum cached dilated outline masks in RAM (bounded LRU).
pub const OUTLINE_CACHE_MAX: usize = 256;

static EMBEDDED_LATIN_PACK: &[u8] = include_bytes!("assets/latin_auto.pack");

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FontStyle {
    Label,
    Bold,
    Num,
    Light,
}

impl FontStyle {
    pub fn from_name(name: &str) -> Self {
        match name {
            "bold" => Self::Bold,
            "num" => Self::Num,
            "light" => Self::Light,
            _ => Self::Label,
        }
    }

    fn embolden_strength(self) -> f32 {
        match self {
            Self::Bold => 0.32,
            Self::Num => 0.24,
            Self::Label | Self::Light => 0.0,
        }
    }
}

#[derive(Debug, Clone)]
pub struct CachedGlyph {
    pub w: usize,
    pub h: usize,
    /// Horizontal offset from pen X to left edge of bitmap (pixels).
    pub xmin: i32,
    /// Vertical offset from baseline Y to TOP edge of bitmap (negative = above baseline).
    pub top_offset: i32,
    pub advance: f32,
    pub alpha: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct OutlineGlyph {
    pub w: usize,
    pub h: usize,
    pub pad: usize,
    pub alpha: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct GlyphKey {
    style: FontStyle,
    size_px: u16,
    ch: char,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct OutlineKey {
    style: FontStyle,
    size_px: u16,
    radius: u8,
    ch: char,
}

/// R8 font atlas exported for `cluster-render` GPU `font` / `text` layers (`PROTOCOL.md`).
#[derive(Debug, Clone)]
pub struct R8FontAtlas {
    pub w: u16,
    pub h: u16,
    pub line_height: u16,
    pub pixels: Vec<u8>,
    pub glyphs_spec: String,
}

pub struct FontEngine {
    regular: Font,
    light: Option<Font>,
    cjk_fallback: Option<Font>,
    cjk_tried: bool,
    sys_fallbacks: Vec<Font>,
    sys_tried: bool,
    source_tag: String,
    search_dirs: Vec<PathBuf>,
    glyph_cache: HashMap<GlyphKey, CachedGlyph>,
    glyph_lru: VecDeque<GlyphKey>,
    outline_cache: HashMap<OutlineKey, OutlineGlyph>,
    outline_lru: VecDeque<OutlineKey>,
}

impl FontEngine {
    pub fn new(data_dir: Option<&Path>, explicit_font_dir: Option<&Path>) -> Self {
        let mut search_dirs = Vec::new();
        let mut push_dir = |p: PathBuf| {
            if !p.as_os_str().is_empty() && !search_dirs.contains(&p) {
                search_dirs.push(p);
            }
        };
        if let Some(d) = explicit_font_dir {
            push_dir(d.to_path_buf());
        }
        if let Ok(env_dir) = env::var("BMW_FONT_DIR") {
            if !env_dir.trim().is_empty() {
                push_dir(PathBuf::from(env_dir));
            }
        }
        push_dir(PathBuf::from(SHARED_FONT_DIR));
        if let Some(d) = data_dir {
            push_dir(d.join("fonts"));
            push_dir(d.to_path_buf());
        }
        push_dir(PathBuf::from(DEFAULT_MGU_FONT_DIR));
        // Local workspace fallback when running offline tests from `daemon/`
        push_dir(PathBuf::from("../apps/cluster_metrics"));
        push_dir(PathBuf::from("apps/cluster_metrics"));

        let mut regular: Option<Font> = None;
        let mut light: Option<Font> = None;
        let mut source_tag = String::from("bundled_vector_sans");

        for dir in &search_dirs {
            let rg_path = dir.join("BMWTARG.ttf");
            if let Some(f) = load_font_file(&rg_path, 0) {
                if f.lookup_glyph_index('A') != 0 && f.lookup_glyph_index('0') != 0 {
                    regular = Some(f);
                    light = load_font_file(&dir.join("BMWTALG.ttf"), 0)
                        .filter(|lf| lf.lookup_glyph_index('A') != 0);
                    source_tag = String::from("bmw_stock_ttf");
                    break;
                }
            }
        }

        let regular = regular.unwrap_or_else(|| {
            load_pack_bytes(EMBEDDED_LATIN_PACK, b"LAUT1")
                .expect("embedded latin_auto.pack must be a valid TTF")
        });

        Self {
            regular,
            light,
            cjk_fallback: None,
            cjk_tried: false,
            sys_fallbacks: Vec::new(),
            sys_tried: false,
            source_tag,
            search_dirs,
            glyph_cache: HashMap::with_capacity(128),
            glyph_lru: VecDeque::with_capacity(128),
            outline_cache: HashMap::with_capacity(64),
            outline_lru: VecDeque::with_capacity(64),
        }
    }

    pub fn source_tag(&self) -> &str {
        &self.source_tag
    }

    pub fn glyph_cache_len(&self) -> usize {
        self.glyph_cache.len()
    }

    pub fn outline_cache_len(&self) -> usize {
        self.outline_cache.len()
    }

    fn ensure_fallbacks_loaded(&mut self) {
        if !self.sys_tried {
            self.sys_tried = true;
            for dir in &self.search_dirs {
                if self.sys_fallbacks.len() >= 3 {
                    break;
                }
                let Ok(rd) = fs::read_dir(dir) else {
                    continue;
                };
                for entry in rd.flatten() {
                    if self.sys_fallbacks.len() >= 3 {
                        break;
                    }
                    let path = entry.path();
                    let Some(fname) = path.file_name().and_then(|s| s.to_str()) else {
                        continue;
                    };
                    let lower = fname.to_ascii_lowercase();
                    if !(lower.ends_with(".ttf") || lower.ends_with(".ttc")) {
                        continue;
                    }
                    if lower == "bmwtarg.ttf" || lower == "bmwtalg.ttf" {
                        continue;
                    }
                    let Ok(meta) = entry.metadata() else {
                        continue;
                    };
                    if !meta.is_file() || meta.len() < 100 * 1024 || meta.len() > 40 * 1024 * 1024 {
                        continue;
                    }
                    if let Some(f) = load_font_file(&path, 0) {
                        if has_cjk_or_cyrillic(&f) {
                            self.sys_fallbacks.push(f);
                        }
                    }
                }
            }
        }

        if !self.cjk_tried {
            self.cjk_tried = true;
            for dir in &self.search_dirs {
                let pack_path = dir.join(CJK_PACK_FILENAME);
                if let Ok(bytes) = fs::read(&pack_path) {
                    if let Some(f) = load_pack_bytes(&bytes, b"CGOT1") {
                        self.cjk_fallback = Some(f);
                        break;
                    }
                }
            }
        }
    }

    fn map_plain_fallback(ch: char) -> char {
        match ch {
            '\u{2018}' | '\u{2019}' => '\'',
            '\u{201C}' | '\u{201D}' => '"',
            '\u{2013}' | '\u{2014}' => '-',
            '\u{00A0}' | '\u{3000}' => ' ',
            '\u{FF08}' => '(',
            '\u{FF09}' => ')',
            '\u{FF5E}' => '~',
            '\u{FF01}' => '!',
            '\u{FF1F}' => '?',
            '\u{FF1A}' => ':',
            '\u{00B7}' | '\u{2022}' => '·',
            _ => ch,
        }
    }

    fn pick_font_and_char(&mut self, style: FontStyle, ch: char) -> (usize, char) {
        let primary_idx = if style == FontStyle::Light && self.light.is_some() {
            1
        } else {
            0
        };
        let primary = if primary_idx == 1 {
            self.light.as_ref().unwrap_or(&self.regular)
        } else {
            &self.regular
        };

        if ch == ' ' || primary.lookup_glyph_index(ch) != 0 {
            return (primary_idx, ch);
        }

        let mapped = Self::map_plain_fallback(ch);
        if mapped != ch && primary.lookup_glyph_index(mapped) != 0 {
            return (primary_idx, mapped);
        }

        if (ch as u32) > 0x7E {
            self.ensure_fallbacks_loaded();
            if let Some(ref cjk) = self.cjk_fallback {
                if cjk.lookup_glyph_index(ch) != 0 {
                    return (2, ch);
                }
            }
            for (idx, sf) in self.sys_fallbacks.iter().enumerate() {
                if sf.lookup_glyph_index(ch) != 0 {
                    return (3 + idx, ch);
                }
            }
            if let Some(ascii) = fold_latin_diacritic(ch) {
                let p = if primary_idx == 1 {
                    self.light.as_ref().unwrap_or(&self.regular)
                } else {
                    &self.regular
                };
                if p.lookup_glyph_index(ascii) != 0 {
                    return (primary_idx, ascii);
                }
            }
        }

        // Fall back to regular font's '?' or space
        (0, '?')
    }

    pub fn get_glyph(&mut self, style: FontStyle, size_px: f32, ch: char) -> CachedGlyph {
        let sz = size_px.round().clamp(6.0, 220.0) as u16;
        let key = GlyphKey {
            style,
            size_px: sz,
            ch,
        };
        if let Some(hit) = self.glyph_cache.get(&key) {
            return hit.clone();
        }

        let (font_slot, resolved_ch) = self.pick_font_and_char(style, ch);
        let font = match font_slot {
            1 => self.light.as_ref().unwrap_or(&self.regular),
            2 => self.cjk_fallback.as_ref().unwrap_or(&self.regular),
            n if n >= 3 => self
                .sys_fallbacks
                .get(n - 3)
                .unwrap_or(&self.regular),
            _ => &self.regular,
        };

        let (metrics, mut bitmap) = font.rasterize(resolved_ch, f32::from(sz));
        let mut w = metrics.width;
        let h = metrics.height;
        let mut advance = metrics.advance_width;

        // Subtle horizontal synthetic emboldening for Bold / Num styles matching BMW typography weight
        let emb = if font_slot >= 2 {
            if style == FontStyle::Bold {
                0.15
            } else {
                0.0
            }
        } else {
            style.embolden_strength()
        };
        if emb > 0.0 && w > 0 && h > 0 {
            let new_w = w + 1;
            let mut out = vec![0u8; new_w * h];
            for y in 0..h {
                let mut prev = 0u8;
                for x in 0..w {
                    let cur = bitmap[y * w + x];
                    let blended = (f32::from(cur) + f32::from(prev) * emb).min(255.0) as u8;
                    out[y * new_w + x] = cur.max(blended);
                    prev = cur;
                }
                out[y * new_w + w] = (f32::from(prev) * emb).min(255.0) as u8;
            }
            bitmap = out;
            w = new_w;
            advance += emb * 0.8;
        }

        let top_offset = -(metrics.ymin + h as i32);
        let glyph = CachedGlyph {
            w,
            h,
            xmin: metrics.xmin,
            top_offset,
            advance,
            alpha: bitmap,
        };

        if self.glyph_cache.len() >= GLYPH_CACHE_MAX {
            if let Some(old_key) = self.glyph_lru.pop_front() {
                self.glyph_cache.remove(&old_key);
            }
        }
        self.glyph_lru.push_back(key.clone());
        self.glyph_cache.insert(key, glyph.clone());
        glyph
    }

    pub fn get_outline_glyph(
        &mut self,
        style: FontStyle,
        size_px: f32,
        radius: u8,
        ch: char,
    ) -> OutlineGlyph {
        let sz = size_px.round().clamp(6.0, 220.0) as u16;
        let r = if radius >= 2 { 2 } else { 1 };
        let key = OutlineKey {
            style,
            size_px: sz,
            radius: r,
            ch,
        };
        if let Some(hit) = self.outline_cache.get(&key) {
            return hit.clone();
        }

        let g = self.get_glyph(style, f32::from(sz), ch);
        let pad = r as usize;
        if g.w == 0 || g.h == 0 {
            return OutlineGlyph {
                w: 0,
                h: 0,
                pad,
                alpha: Vec::new(),
            };
        }
        let ow = g.w + pad * 2;
        let oh = g.h + pad * 2;
        let mut out = vec![0u8; ow * oh];
        let p = pad as isize;
        let ri = r as isize;
        let offsets: [(isize, isize); 8] = [
            (-ri, 0),
            (ri, 0),
            (0, -ri),
            (0, ri),
            (-1, -1),
            (1, -1),
            (-1, 1),
            (1, 1),
        ];
        for &(dx, dy) in &offsets {
            let odx = (p + dx) as usize;
            let ody = (p + dy) as usize;
            for sy in 0..g.h {
                let srow = sy * g.w;
                let drow = (sy + ody) * ow + odx;
                for sx in 0..g.w {
                    let v = g.alpha[srow + sx];
                    if v > out[drow + sx] {
                        out[drow + sx] = v;
                    }
                }
            }
        }

        let entry = OutlineGlyph {
            w: ow,
            h: oh,
            pad,
            alpha: out,
        };
        if self.outline_cache.len() >= OUTLINE_CACHE_MAX {
            if let Some(old_key) = self.outline_lru.pop_front() {
                self.outline_cache.remove(&old_key);
            }
        }
        self.outline_lru.push_back(key.clone());
        self.outline_cache.insert(key, entry.clone());
        entry
    }

    pub fn measure_text(&mut self, text: &str, style: FontStyle, size_px: f32, spacing: f32) -> f32 {
        let mut width = 0.0f32;
        let mut count = 0usize;
        for ch in text.chars() {
            let g = self.get_glyph(style, size_px, ch);
            width += g.advance;
            count += 1;
        }
        if count > 1 {
            width += spacing * (count - 1) as f32;
        }
        width
    }

    /// Build a compact R8 glyph atlas + `PROTOCOL.md` `font` glyph table string for GPU `text` layers.
    pub fn build_r8_atlas(
        &mut self,
        style: FontStyle,
        size_px: u16,
        charset: &str,
    ) -> R8FontAtlas {
        let atlas_w: usize = 512;
        let mut x: usize = 1;
        let mut y: usize = 1;
        let mut row_h: usize = 0;

        struct Placed {
            code: u32,
            ax: usize,
            ay: usize,
            g: CachedGlyph,
        }
        let mut placed = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let mut max_ascent: i32 = (f32::from(size_px) * 0.8).round() as i32;

        for ch in charset.chars() {
            let code = ch as u32;
            if !seen.insert(code) {
                continue;
            }
            let g = self.get_glyph(style, f32::from(size_px), ch);
            if -g.top_offset > max_ascent {
                max_ascent = -g.top_offset;
            }
            if g.w == 0 || g.h == 0 {
                placed.push(Placed {
                    code,
                    ax: 0,
                    ay: 0,
                    g,
                });
                continue;
            }
            if x + g.w + 1 >= atlas_w {
                x = 1;
                y += row_h + 1;
                row_h = 0;
            }
            placed.push(Placed {
                code,
                ax: x,
                ay: y,
                g,
            });
            x += placed.last().map_or(0, |p| p.g.w) + 1;
            row_h = row_h.max(placed.last().map_or(0, |p| p.g.h));
        }

        let atlas_h = (y + row_h + 2).clamp(16, 2048);
        let mut pixels = vec![0u8; atlas_w * atlas_h];
        let mut specs = Vec::with_capacity(placed.len());

        for p in &placed {
            if p.g.w > 0 && p.g.h > 0 && p.ay + p.g.h <= atlas_h {
                for ry in 0..p.g.h {
                    let srow = ry * p.g.w;
                    let drow = (p.ay + ry) * atlas_w + p.ax;
                    pixels[drow..drow + p.g.w].copy_from_slice(&p.g.alpha[srow..srow + p.g.w]);
                }
            }
            let top = max_ascent + p.g.top_offset;
            specs.push(format!(
                "{}:{},{},{},{},{},{},{}",
                p.code,
                p.ax,
                p.ay,
                p.g.w,
                p.g.h,
                p.g.xmin,
                top,
                p.g.advance.round() as i32
            ));
        }

        R8FontAtlas {
            w: atlas_w as u16,
            h: atlas_h as u16,
            line_height: size_px.max(1),
            pixels,
            glyphs_spec: specs.join(" "),
        }
    }
}

fn load_font_file(path: &Path, collection_index: u32) -> Option<Font> {
    let data = fs::read(path).ok()?;
    let settings = FontSettings {
        collection_index,
        ..FontSettings::default()
    };
    Font::from_bytes(data, settings).ok()
}

fn load_pack_bytes(raw: &[u8], expected_magic: &[u8; 5]) -> Option<Font> {
    if raw.len() < 16 || &raw[..5] != expected_magic {
        return None;
    }
    let mut decoder = ZlibDecoder::new(&raw[12..]);
    let mut ttf = Vec::new();
    decoder.read_to_end(&mut ttf).ok()?;
    Font::from_bytes(ttf, FontSettings::default()).ok()
}

fn has_cjk_or_cyrillic(font: &Font) -> bool {
    let has = |ch: char| font.lookup_glyph_index(ch) != 0;
    (has('中') && has('路') && has('车')) || has('あ') || has('가') || has('П')
}

fn fold_latin_diacritic(ch: char) -> Option<char> {
    match ch {
        'À' | 'Á' | 'Â' | 'Ã' | 'Ä' | 'Å' => Some('A'),
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' => Some('a'),
        'Ç' => Some('C'),
        'ç' => Some('c'),
        'È' | 'É' | 'Ê' | 'Ë' => Some('E'),
        'è' | 'é' | 'ê' | 'ë' => Some('e'),
        'Ì' | 'Í' | 'Î' | 'Ï' => Some('I'),
        'ì' | 'í' | 'î' | 'ï' => Some('i'),
        'Ñ' => Some('N'),
        'ñ' => Some('n'),
        'Ò' | 'Ó' | 'Ô' | 'Õ' | 'Ö' | 'Ø' => Some('O'),
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' => Some('o'),
        'Ù' | 'Ú' | 'Û' | 'Ü' => Some('U'),
        'ù' | 'ú' | 'û' | 'ü' => Some('u'),
        'Ý' => Some('Y'),
        'ý' | 'ÿ' => Some('y'),
        _ => None,
    }
}
