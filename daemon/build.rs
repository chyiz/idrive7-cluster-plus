use std::env;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-changed=cpp/vsomeip_bridge.h");
    println!("cargo:rerun-if-changed=cpp/vsomeip_bridge.cpp");
    println!("cargo:rerun-if-env-changed=VSOMEIP_INCLUDE_DIR");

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
