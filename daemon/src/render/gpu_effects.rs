//! GPU GLSL ES 1.00 effect shaders (`brake_rail`, `right_dots`) and GPU text-layer constants
//! matching `cluster-render` `PROTOCOL.md` & Cluster+ v0.10.9.

pub const RIGHT_DOTS_W: u32 = 200;
pub const RIGHT_DOTS_H: u32 = 20;
pub const BRAKE_RAIL_LBL_W: u32 = 174;
pub const BRAKE_RAIL_LBL_H: u32 = 20;

/// GPU alpha-fade shader for Right-Wing BC page indicator dots (`u_tex` + animated `u_alpha`).
pub const DOTS_FADE_FS: &str = "\
#version 100
precision mediump float;
uniform sampler2D u_tex;
uniform float u_alpha;
varying vec2 v_uv;
void main() {
    vec4 c = texture2D(u_tex, v_uv);
    gl_FragColor = vec4(c.rgb, c.a * u_alpha);
}";

/// GPU shader for the 20-segment / 12-segment DSC hydraulic friction brake & ICE-charge rail.
/// Zero RGBA uploads on braking changes: only two small `uniform` JSON messages (`u_bar`, `u_thresh`).
pub const BRAKE_RAIL_FS: &str = "\
#version 100
precision mediump float;
uniform vec4 u_bar;
uniform vec2 u_thresh;
varying vec2 v_uv;
void main() {
    vec2 p = floor(v_uv * vec2(296.0, 31.0));
    if (p.y < 21.0 || p.y >= 28.0 || p.x < 2.0 || p.x >= u_bar.x - 2.0) {
        gl_FragColor = vec4(0.0);
        return;
    }
    float barX1 = u_bar.x - 2.0;
    float segW = (u_bar.x - 4.0) / u_bar.y;
    float idx = floor((barX1 - p.x) / segW);
    if (idx < 0.0 || idx >= u_bar.y) {
        gl_FragColor = vec4(0.0);
        return;
    }
    float sx1 = floor(barX1 - idx * segW + 0.5) - 1.0;
    float sx0 = floor(barX1 - (idx + 1.0) * segW + 0.5) + 2.0;
    if (p.x < sx0 || p.x >= max(sx0 + 2.0, sx1)) {
        gl_FragColor = vec4(0.0);
        return;
    }
    if (u_bar.z > 0.5 && idx < u_bar.z - 0.5) {
        if (idx >= u_thresh.x - 0.5) gl_FragColor = vec4(0.9373, 0.2667, 0.2667, 1.0);
        else if (idx >= u_thresh.y - 0.5) gl_FragColor = vec4(0.9765, 0.4510, 0.0863, 1.0);
        else gl_FragColor = vec4(1.0, 0.7020, 0.2784, 1.0);
    } else if (u_bar.w > 0.5 && (u_bar.y - 1.0 - idx) < u_bar.w - 0.5) {
        gl_FragColor = vec4(0.2196, 0.7804, 1.0, 1.0);
    } else {
        gl_FragColor = vec4(0.2275, 0.2431, 0.2745, 0.4902);
    }
}";

/// Compute uniform vectors `u_bar` (`[span_w, seg_n, brake_lit, chg_lit]`) and
/// `u_thresh` (`[red_at, orange_at]`) for `BRAKE_RAIL_FS`.
pub fn brake_rail_uniforms(
    span_w: u32,
    friction_g: f32,
    brake_lit: u32,
    ice_charge_lit: u32,
) -> ([f32; 4], [f32; 2], u32, u32) {
    let compact = span_w < 220;
    let seg_n: u32 = if compact { 12 } else { 20 };
    let eff_lit = if compact && brake_lit > 0 {
        if brake_lit == 1 && friction_g <= 0.02 {
            1
        } else {
            ((friction_g / 0.55) * seg_n as f32).round().clamp(1.0, seg_n as f32) as u32
        }
    } else {
        brake_lit.min(seg_n)
    };
    let chg_lit = if !compact && eff_lit == 0 {
        ice_charge_lit.min(seg_n)
    } else {
        0
    };
    let red_at = if compact { 8.0 } else { 13.0 };
    let org_at = if compact { 4.0 } else { 6.0 };
    (
        [span_w as f32, seg_n as f32, eff_lit as f32, chg_lit as f32],
        [red_at, org_at],
        eff_lit,
        chg_lit,
    )
}
