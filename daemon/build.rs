use std::env;
use std::fs;
use std::path::{Path, PathBuf};

fn parse_json_string(bytes: &[u8], start: usize) -> Option<(String, usize)> {
    if bytes.get(start) != Some(&b'"') {
        return None;
    }
    let mut out = String::new();
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => {
                i += 1;
                if i >= bytes.len() {
                    return None;
                }
                out.push(bytes[i] as char);
                i += 1;
            }
            b'"' => return Some((out, i + 1)),
            b => {
                out.push(b as char);
                i += 1;
            }
        }
    }
    None
}

/// Extract the top-level `"version"` string from `daemon/component.json` without
/// adding external build-dependencies. Keeps `DAEMON_VERSION` synchronized when
/// `chyiz/mgu-apps`'s `release_tool.js bump-version` bumps `component.json`
/// without touching `Cargo.toml`/`Cargo.lock`.
fn read_component_version(path: &Path) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    let bytes = raw.as_bytes();
    let mut i = 0usize;
    let mut depth = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'{' => {
                depth += 1;
                i += 1;
            }
            b'}' => {
                depth = depth.saturating_sub(1);
                i += 1;
            }
            b'"' => {
                let (key, next) = parse_json_string(bytes, i)?;
                i = next;
                if depth == 1 && key == "version" {
                    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                        i += 1;
                    }
                    if i < bytes.len() && bytes[i] == b':' {
                        i += 1;
                        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                            i += 1;
                        }
                        if i < bytes.len() && bytes[i] == b'"' {
                            let (ver, _) = parse_json_string(bytes, i)?;
                            let trimmed = ver.trim();
                            if !trimmed.is_empty() {
                                return Some(trimmed.to_string());
                            }
                        }
                    }
                }
            }
            _ => i += 1,
        }
    }
    None
}

fn main() {
    println!("cargo:rerun-if-changed=component.json");
    println!("cargo:rerun-if-changed=cpp/vsomeip_bridge.h");
    println!("cargo:rerun-if-changed=cpp/vsomeip_bridge.cpp");
    println!("cargo:rerun-if-env-changed=VSOMEIP_INCLUDE_DIR");

    let pkg_version = env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.0.0".to_string());
    let manifest_dir =
        PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".to_string()));
    let comp_path = manifest_dir.join("component.json");
    let daemon_version = if comp_path.exists() {
        read_component_version(&comp_path)
            .expect("daemon/component.json must declare a non-empty top-level \"version\" string")
    } else {
        pkg_version
    };
    println!("cargo:rustc-env=CLUSTER_PLUSD_VERSION={daemon_version}");

    let mut build = cc::Build::new();
    build
        .cpp(true)
        .file("cpp/vsomeip_bridge.cpp")
        .include("cpp")
        .flag_if_supported("-std=c++14")
        .flag_if_supported("-Wall")
        .flag_if_supported("-Wextra")
        .flag_if_supported("-fvisibility=hidden");

    if let Ok(inc) = env::var("VSOMEIP_INCLUDE_DIR") {
        let p = PathBuf::from(&inc);
        if p.exists() {
            build.include(&p);
            build.define("CLUSTER_USE_EXTERNAL_VSOMEIP_HEADERS", "1");
        }
    }

    build.compile("vsomeip_bridge");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os == "linux" {
        // dlopen / dlsym require libdl on glibc 2.27; never link libvsomeip3 directly.
        println!("cargo:rustc-link-lib=dl");
        println!("cargo:rustc-link-lib=pthread");
    }
}
