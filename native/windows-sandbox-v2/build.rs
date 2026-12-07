//! Embeds the Windows version resource and an asInvoker manifest. The helper is
//! unsigned, and security software weighs an image without publisher metadata
//! as more suspicious. scripts/build-native.mjs passes the KodaX version and
//! fails the build when the staged image lacks this metadata.

use std::path::{Path, PathBuf};
use std::process::Command;

const PRODUCT_VERSION_ENV: &str = "KODAX_PRODUCT_VERSION";

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=kodax-windows-sandbox.manifest");
    println!("cargo:rerun-if-env-changed={PRODUCT_VERSION_ENV}");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    // A plain `cargo build` has no KodaX version; the crate version stands in.
    let version = std::env::var(PRODUCT_VERSION_ENV)
        .unwrap_or_else(|_| env!("CARGO_PKG_VERSION").to_owned());
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR")).join("kodax-windows-sandbox.manifest");
    let out = PathBuf::from(std::env::var_os("OUT_DIR").expect("OUT_DIR is set by cargo"));
    let script = out.join("resources.rc");
    let compiled = out.join("resources.res");
    std::fs::write(&script, resource_script(&version, &manifest)).expect("write resources.rc");
    let status = Command::new(resource_compiler())
        .arg("/nologo")
        .arg("/fo")
        .arg(&compiled)
        .arg(&script)
        .status()
        .expect("run rc.exe from the Windows SDK");
    assert!(status.success(), "rc.exe failed to compile {}", script.display());
    println!("cargo:rustc-link-arg-bins={}", compiled.display());
}

fn resource_script(version: &str, manifest: &Path) -> String {
    assert!(
        !version.is_empty()
            && version.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+')),
        "{PRODUCT_VERSION_ENV} is not a version: {version}",
    );
    let [major, minor, patch] = numeric_version(version);
    let manifest = manifest.display().to_string().replace('\\', "\\\\");
    format!(
        r#"1 VERSIONINFO
FILEVERSION {major},{minor},{patch},0
PRODUCTVERSION {major},{minor},{patch},0
FILEFLAGSMASK 0x3F
FILEFLAGS 0x0
FILEOS 0x40004
FILETYPE 0x1
FILESUBTYPE 0x0
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "040904B0"
    BEGIN
      VALUE "CompanyName", "KodaX"
      VALUE "FileDescription", "KodaX Windows sandbox helper"
      VALUE "FileVersion", "{version}"
      VALUE "InternalName", "kodax-windows-sandbox"
      VALUE "LegalCopyright", "Copyright 2026 KodaX contributors"
      VALUE "OriginalFilename", "kodax-windows-sandbox.exe"
      VALUE "ProductName", "KodaX"
      VALUE "ProductVersion", "{version}"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x409, 1200
  END
END
1 24 "{manifest}"
"#
    )
}

/// `0.7.97-rc.10` becomes `[0, 7, 97]`.
fn numeric_version(version: &str) -> [u16; 3] {
    let core = version.split(['-', '+']).next().unwrap_or_default();
    let parts = core
        .split('.')
        .map(|part| part.parse::<u16>().unwrap_or_else(|_| panic!("version part {part:?} is not numeric")))
        .collect::<Vec<_>>();
    let [major, minor, patch] = parts[..] else {
        panic!("version {version} is not major.minor.patch");
    };
    [major, minor, patch]
}

/// rc.exe ships in the Windows SDK that MSVC linking already requires; the
/// newest SDK wins, and PATH (a developer prompt) is the fallback.
fn resource_compiler() -> PathBuf {
    let kits = std::env::var_os("ProgramFiles(x86)")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Program Files (x86)"))
        .join(r"Windows Kits\10\bin");
    let arches: &[&str] = match std::env::consts::ARCH {
        "aarch64" => &["arm64", "x64", "x86"],
        "x86" => &["x86", "x64"],
        _ => &["x64", "arm64", "x86"],
    };
    let mut candidates = std::fs::read_dir(&kits)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let version = entry
                .file_name()
                .to_str()?
                .split('.')
                .map(|part| part.parse::<u32>().ok())
                .collect::<Option<Vec<_>>>()?;
            let exe = arches
                .iter()
                .map(|arch| entry.path().join(arch).join("rc.exe"))
                .find(|candidate| candidate.is_file())?;
            Some((version, exe))
        })
        .collect::<Vec<_>>();
    candidates.sort_by(|left, right| left.0.cmp(&right.0));
    candidates.pop().map(|(_, exe)| exe).unwrap_or_else(|| PathBuf::from("rc.exe"))
}
