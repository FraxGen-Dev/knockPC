// The pages go into the program itself, packed for the way to the phone by native/pack.mjs. A file without its packed twin is sent as it is.
use std::{env, fs, path::Path};
fn main() {
    let root = Path::new(&env::var("CARGO_MANIFEST_DIR").unwrap()).join("../..").canonicalize().unwrap();
    let packed = root.join("native/packed");
    println!("cargo:rerun-if-changed={}", packed.display());
    println!("cargo:rerun-if-changed={}", root.join("web").display());
    let mut list = vec![];
    for dir in ["web", "web/words", "web/font"] { for f in fs::read_dir(root.join(dir)).unwrap().flatten() { if f.path().is_file() { list.push((f.path(), format!("{}{}", dir.strip_prefix("web").unwrap().trim_start_matches('/'), if dir == "web" { String::new() } else { "/".into() }) + &f.file_name().to_string_lossy())); } } }
    let x = root.join("node_modules/@xterm/xterm");
    list.push((x.join("lib/xterm.mjs"), "xterm.js".into()));
    list.push((x.join("css/xterm.css"), "xterm.css".into()));
    let mut out = String::from("pub static FILES: &[(&str, &str, &[u8], &[u8])] = &[\n");
    for (path, name) in list {
        let kind = match name.rsplit('.').next() { Some("html") => "text/html", Some("css") => "text/css", Some("woff2") => "font/woff2", _ => "text/javascript" };
        let br = packed.join(name.replace('/', "-") + ".br");
        out += &format!("({name:?}, \"{kind}; charset=utf-8\", include_bytes!({path:?}), {}),\n", if br.exists() { format!("include_bytes!({br:?})") } else { "&[]".into() });
    }
    let engine = packed.join("engine.br");
    if engine.exists() { out += &format!("(\"engine\", \"text/javascript; charset=utf-8\", &[], include_bytes!({engine:?})),\n"); }
    fs::write(Path::new(&env::var("OUT_DIR").unwrap()).join("files.rs"), out + "];\n").unwrap();
}
