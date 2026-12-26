//! Universal top-down vehicle schematic asset for Right-Wing Vehicle Health & Tire Alert widgets.
//! Inflates a compact embedded 108x216 RGBA sprite once on first use (< 1 ms, ~93 KiB).

use std::io::Read;
use std::sync::OnceLock;

use flate2::read::ZlibDecoder;

pub const CAR_SCHEMATIC_W: u32 = 108;
pub const CAR_SCHEMATIC_H: u32 = 216;
pub const CAR_FRONT_AXLE_Y: i32 = 47;
pub const CAR_REAR_AXLE_Y: i32 = 167;

static BAKED_ZLIB: &[u8] = include_bytes!("assets/car_schematic.zlib");

#[derive(Debug, Clone)]
pub struct CarSchematic {
    pub w: u32,
    pub h: u32,
    pub rgba: Vec<u8>,
    pub front_axle_y: i32,
    pub rear_axle_y: i32,
}

static CACHED: OnceLock<CarSchematic> = OnceLock::new();

pub fn get_car_top_schematic() -> &'static CarSchematic {
    CACHED.get_or_init(|| {
        let expected = (CAR_SCHEMATIC_W * CAR_SCHEMATIC_H * 4) as usize;
        let mut decoder = ZlibDecoder::new(BAKED_ZLIB);
        let mut rgba = Vec::with_capacity(expected);
        if decoder.read_to_end(&mut rgba).is_err() || rgba.len() < expected {
            rgba.resize(expected, 0);
        } else {
            rgba.truncate(expected);
        }
        CarSchematic {
            w: CAR_SCHEMATIC_W,
            h: CAR_SCHEMATIC_H,
            rgba,
            front_axle_y: CAR_FRONT_AXLE_Y,
            rear_axle_y: CAR_REAR_AXLE_Y,
        }
    })
}
