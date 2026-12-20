fn main() {
    // 前端资源（renderer/）改动时必须让 cargo 重跑这个 build script，
    // 否则 tauri-codegen 不会重新把 JS/CSS 打进二进制 ——
    // 表现是「改了前端但 exe 里还是旧的」（我踩过一次）。
    println!("cargo:rerun-if-changed=../renderer");
    tauri_build::build()
}
