# Third-party notices

seatd's own code is under the MIT License in [`LICENSE`](LICENSE)
(Copyright (c) 2026 Marcos (@marcospaulo)). This file lists the third-party software
seatd uses, so the copyright and license notices those licenses require
travel with seatd. A distribution of seatd in binary form must include
`LICENSE` and this file with the binaries. The release packer includes both
in the full suite and standalone `seatd-pipe` archives. The additional
requirements for publishing compiled executables are in section 7. Versions are the ones pinned by `bun.lock` and
`packages/screen-engine/native/Cargo.lock` when this file was last updated;
if a lockfile changes a version, this file must change with it.

What a release contains:

- **The multi-call `seatd` executable (and its `seatd-daemon`, `seatd-holder`,
  `seat`, `seatd-attach`, `seatd-send`, `seatd-pipe`, `seatd-web` and
  `seatd-workflows` entrypoints, plus standalone `seatd-pipe` builds)** contains seatd's own TypeScript
  workspace packages. No npm package is a server runtime dependency: every
  `dependencies` entry in every workspace `package.json` is an `@seatd/*`
  workspace package (enforced by `no-runtime-npm-packages` in
  `.dependency-cruiser.mjs`; see `docs/architecture.md`).
- **The bundled `seatd-web` browser frontend** (compiled into the multi-call
  `seatd` binary for the `seatd-web` entrypoint) additionally embeds the two
  browser packages in section 2 into the page it serves.
- **`libseatd_screen`** (the native screen engine loaded through `bun:ffi`)
  contains the vendored code in section 1 and the Rust crates in section 3,
  statically linked.
- Sections 4, 5 and 6 list software that is **not** in any release artifact:
  build-time Rust crates, crates the lockfile names for platforms seatd does
  not build for, and npm development tooling. They are listed so the audit
  is complete without reading the lockfiles.

License names are SPDX identifiers as each package declares them. Where a
package offers a choice of licenses that includes MIT, seatd uses it under
the MIT option, and the table keeps the full declared expression so the
choice stays visible. No shipped dependency carries an Apache-2.0 `NOTICE`
file, so no `NOTICE` text is reproduced. The MIT text, the Apache License
2.0 text, the simdutf BSD-style notice and the two Unicode notices needed
by the notes below are in the appendix.

## 1. Vendored code

### rio-vt 0.5.28

- **Upstream:** the `rio-vt` crate from the Rio terminal project,
  https://github.com/raphamorim/rio (path `rio-vt/`), published at
  https://crates.io/crates/rio-vt/0.5.28. The crates.io package records
  upstream commit `37624389e8dde79ba25a8147a5e809c01d16d1c9`.
- **Vendored at:** `packages/screen-engine/native/vendor/rio-vt/`, wired in
  through `[patch.crates-io]` in `packages/screen-engine/native/Cargo.toml`,
  with default features off. The copies of the README, examples, benchmarks
  and tests from the crates.io package were not kept; `src/` and the
  manifest were, plus seatd's `PATCHES.md`.
- **seatd's changes:** five patches, listed in
  `packages/screen-engine/native/vendor/rio-vt/PATCHES.md` and marked
  `seatd patch` in the source: overline (SGR 53/55), alternate scroll off by
  default, urxvt mouse coordinates (mode 1015), headless resource limits and graphics exclusion,
  and read-only checkpoint state. seatd's changes are
  under seatd's own MIT License.
- **License:** MIT, declared in the vendored `Cargo.toml`
  (`license = "MIT"`). The crates.io package contains no `LICENSE` file;
  the upstream repository's `LICENSE` reads:

> MIT License
>
> Copyright (c) 2022-present Raphael Amorim

  File headers in the vendored source carry the same name in the form
  "Copyright (c) 2023-present, Raphael Amorim."

- **Earlier origins inside rio-vt.** File headers in the vendored source say
  parts were originally taken from Alacritty
  (https://github.com/alacritty/alacritty). Two different licenses are
  involved, and they are not the same:

  - Under the Apache License 2.0 only. Every vendored file that credits
    Alacritty, with the origin its own header pins, is:
    - from `alacritty_terminal` in the Alacritty repository at commit
      `e35e5ad14fce8456afdd89f2b392b9924bb27471`: `src/crosswords/mod.rs`
      (from `alacritty_terminal/src/term/mod.rs`),
      `src/crosswords/pos.rs` in part (from
      `alacritty_terminal/src/index.rs`), `src/crosswords/search.rs`
      (from `alacritty_terminal/src/term/search.rs`),
      `src/crosswords/vi_mode.rs` (from
      `alacritty_terminal/src/vi_mode.rs`), `src/crosswords/grid/mod.rs`
      (from `alacritty_terminal/src/grid/mod.rs`),
      `src/crosswords/grid/resize.rs` (from
      `alacritty_terminal/src/grid/resize.rs`),
      `src/crosswords/grid/row.rs` (from
      `alacritty_terminal/src/grid/row.rs`),
      `src/crosswords/grid/storage.rs` (from
      `alacritty_terminal/src/grid/storage.rs`),
      `src/crosswords/grid/tests.rs` (from
      `alacritty_terminal/src/grid/tests.rs`) and `src/event/sync.rs`
      (from `alacritty_terminal/src/sync.rs`);
    - from the `alacritty` application crate at the same commit:
      `src/clipboard.rs` (from `alacritty/src/clipboard.rs`, not
      `alacritty_terminal`);
    - `src/selection.rs`, from `alacritty_terminal/src/selection.rs` at
      commit `6e7f466c68b387f41726757eed4f3e70d05479d2`;
    - `src/ansi/control.rs`, from `alacritty_terminal/src/ansi.rs` at
      commit `766a3b5582fa8ee13506c0f23c9c145ff0012078`;
    - `src/ansi/sixel.rs` and `src/ansi/graphics.rs`, from Alacritty
      pull request 4763 by ayosec;
    - `src/ansi/iterm2_image_protocol.rs`, whose header reads
      "Implementation made by ayosec" and points at a commit in that
      author's Alacritty fork,
      https://github.com/ayosec/alacritty/commit/661a64c2b35283c97bac71d29535393e909c7d19.

    `alacritty_terminal` at `e35e5ad` declares `license = "Apache-2.0"`
    and authors Christian Duerr and Joe Wilm, and several of the headers
    above state the Apache 2.0 note themselves. All of these portions
    therefore remain under the Apache License 2.0 (appendix), whatever
    the crate around them declares; seatd's MIT License does not
    relicense them.
  - The VT parser in `src/performer/parser/` has a different lineage. The
    header of `src/performer/parser/mod.rs` says, in the original words,
    "Forked from Alacritty's VTE; previously the standalone `copa`
    crate." The `vte` crate
    (https://github.com/alacritty/vte) and Rio's fork of it, the `copa`
    crate, are both dual-licensed Apache-2.0 OR MIT, unlike
    `alacritty_terminal` above. The original attribution in `vte`'s MIT
    text is "Copyright (c) 2016 Joe Wilm", and it is kept here with the
    dual license: seatd uses those portions under the MIT option (the
    Apache License 2.0 text is in the appendix either way).

## 2. Bundled browser frontend (`seatd-web`)

`apps/web/src/browser/terminal-view.adapter.ts` imports these two packages
and `terminal.css` imports `@xterm/xterm`'s stylesheet. Bun bundles them
with the terminal page that `seatd-web` compiles in and serves. They are
declared as `devDependencies` of `@seatd/web` because no
server code imports them, but they **are** distributed, inside `seatd-web`.
(`@xterm/xterm` is also used by `@seatd/feature-daemon` test helpers; that
use is not distributed.) Neither package has dependencies of its own.

| Package | Version | License | Repository |
|---|---|---|---|
| `@xterm/xterm` | 6.0.0 | MIT | [repository](https://github.com/xtermjs/xterm.js) |
| `@xterm/addon-fit` | 0.11.0 | MIT | [repository](https://github.com/xtermjs/xterm.js) |

Copyright notices, from each package's `LICENSE` file:

`@xterm/xterm` 6.0.0:

> Copyright (c) 2017-2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)
> Copyright (c) 2014-2016, SourceLair Private Company (https://www.sourcelair.com)
> Copyright (c) 2012-2013, Christopher Jeffrey (https://github.com/chjj/)

`@xterm/addon-fit` 0.11.0:

> Copyright (c) 2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)

## 3. Rust crates linked into `libseatd_screen`

These crates are compiled and statically linked into the native screen
engine library on each platform seatd builds for (Linux and macOS, arm64
and x86_64 give the same list). `rio-vt` itself is in section 1. Copyright
holders are taken from each crate's own license file; where that file
carries no copyright line, the crate manifest's authors are given and
marked "authors:".

| Crate | Version | License (as declared) | Copyright holder | Repository |
|---|---|---|---|---|
| `adler2` | 2.0.1 | 0BSD OR MIT OR Apache-2.0 | Copyright (C) Jonas Schievink | [repository](https://github.com/oyvindln/adler2) |
| `aho-corasick` | 1.1.5 | Unlicense OR MIT | Copyright (c) 2015 Andrew Gallant | [repository](https://github.com/BurntSushi/aho-corasick) |
| `base64` | 0.23.1 | MIT OR Apache-2.0 | Copyright (c) 2025 Alice Maz, Marshall Pierce | [repository](https://github.com/marshallpierce/rust-base64) |
| `bitflags` | 2.13.2 | MIT OR Apache-2.0 | Copyright (c) 2014 The Rust Project Developers | [repository](https://github.com/bitflags/bitflags) |
| `cfg-if` | 1.0.5 | MIT OR Apache-2.0 | Copyright (c) 2014 Alex Crichton | [repository](https://github.com/rust-lang/cfg-if) |
| `crc32fast` | 1.5.2 | MIT OR Apache-2.0 | Copyright (c) 2018 Sam Rijs, Alex Crichton and contributors | [repository](https://github.com/srijs/rust-crc32fast) |
| `cursor-icon` | 1.2.0 | MIT OR Apache-2.0 OR Zlib | Copyright (c) 2023 Kirill Chibisov | [repository](https://github.com/rust-windowing/cursor-icon) |
| `flate2` | 1.1.10 | MIT OR Apache-2.0 | Copyright (c) 2014-2026 Alex Crichton | [repository](https://github.com/rust-lang/flate2-rs) |
| `libc` | 0.2.191 | MIT OR Apache-2.0 | Copyright (c) The Rust Project Developers | [repository](https://github.com/rust-lang/libc) |
| `lock_api` | 0.4.14 | MIT OR Apache-2.0 | Copyright (c) 2016 The Rust Project Developers | [repository](https://github.com/Amanieu/parking_lot) |
| `memchr` | 2.8.3 | Unlicense OR MIT | Copyright (c) 2015 Andrew Gallant | [repository](https://github.com/BurntSushi/memchr) |
| `miniz_oxide` | 0.9.1 | MIT OR Zlib OR Apache-2.0 | Copyright 2013-2014 RAD Game Tools and Valve Software; Copyright 2010-2014 Rich Geldreich and Tenacious Software LLC; Copyright (c) 2017 Frommi; Copyright (c) 2017-2024 oyvindln | [repository](https://github.com/Frommi/miniz_oxide/tree/master/miniz_oxide) |
| `once_cell` | 1.21.4 | MIT OR Apache-2.0 | authors: Aleksey Kladov | [repository](https://github.com/matklad/once_cell) |
| `parking_lot` | 0.12.5 | MIT OR Apache-2.0 | Copyright (c) 2016 The Rust Project Developers | [repository](https://github.com/Amanieu/parking_lot) |
| `parking_lot_core` | 0.9.12 | MIT OR Apache-2.0 | Copyright (c) 2016 The Rust Project Developers | [repository](https://github.com/Amanieu/parking_lot) |
| `phf` | 0.13.1 | MIT | Copyright (c) 2014-2022 Steven Fackler, Yuki Okushi | [repository](https://github.com/rust-phf/rust-phf) |
| `phf_shared` | 0.13.1 | MIT | Copyright (c) 2014-2022 Steven Fackler, Yuki Okushi | [repository](https://github.com/rust-phf/rust-phf) |
| `pin-project-lite` | 0.2.17 | Apache-2.0 OR MIT | no copyright holder stated in the crate package | [repository](https://github.com/taiki-e/pin-project-lite) |
| `regex` | 1.13.1 | MIT OR Apache-2.0 | Copyright (c) 2014 The Rust Project Developers | [repository](https://github.com/rust-lang/regex) |
| `regex-automata` | 0.4.18 | MIT OR Apache-2.0 | Copyright (c) 2014 The Rust Project Developers | [repository](https://github.com/rust-lang/regex) |
| `regex-syntax` | 0.8.11 | MIT OR Apache-2.0 | Copyright (c) 2014 The Rust Project Developers | [repository](https://github.com/rust-lang/regex) |
| `rio-grapheme-width` | 0.5.28 | MIT | Copyright (c) 2018-Present Wez Furlong; Copyright (c) 2023-Present Raphael Amorim | [repository](https://github.com/raphamorim/rio) |
| `rio-graphics` | 0.5.28 | MIT | Copyright (c) 2023-present, Raphael Amorim | [repository](https://github.com/raphamorim/rio) |
| `rio-unicode` | 0.5.28 | MIT OR Apache-2.0 | Copyright 2012-2015 The Rust Project Developers (width tables, see notes) | [repository](https://github.com/raphamorim/rio) |
| `rustc-hash` | 2.1.3 | Apache-2.0 OR MIT | authors: The Rust Project Developers | [repository](https://github.com/rust-lang/rustc-hash) |
| `scopeguard` | 1.2.0 | MIT OR Apache-2.0 | Copyright (c) 2016-2019 Ulrik Sverdrup "bluss" and scopeguard developers | [repository](https://github.com/bluss/scopeguard) |
| `serde` | 1.0.229 | MIT OR Apache-2.0 | authors: Erick Tryzelaar, David Tolnay | [repository](https://github.com/serde-rs/serde) |
| `serde_core` | 1.0.229 | MIT OR Apache-2.0 | authors: Erick Tryzelaar, David Tolnay | [repository](https://github.com/serde-rs/serde) |
| `simd-adler32` | 0.3.10 | MIT | Copyright (c) 2021 Marvin Countryman | [repository](https://github.com/mcountryman/simd-adler32) |
| `simdutf` | 0.7.0 | MIT | Copyright (c) 2022 Nugine (Rust binding); Copyright 2021 The simdutf authors (bundled C++ library, see notes) | [repository](https://github.com/Nugine/simdutf-rs) |
| `siphasher` | 1.0.4 | MIT OR Apache-2.0 | Copyright 2012-2016 The Rust Project Developers; Copyright 2016-2026 Frank Denis | [repository](https://github.com/jedisct1/rust-siphash) |
| `smallvec` | 1.16.3 | MIT OR Apache-2.0 | Copyright (c) 2018 The Servo Project Developers | [repository](https://github.com/servo/rust-smallvec) |
| `tracing` | 0.1.44 | MIT | Copyright (c) 2019 Tokio Contributors | [repository](https://github.com/tokio-rs/tracing) |
| `tracing-core` | 0.1.36 | MIT | Copyright (c) 2019 Tokio Contributors | [repository](https://github.com/tokio-rs/tracing) |
| `ucd-trie` | 0.1.7 | MIT OR Apache-2.0 | Copyright (c) 2015 Andrew Gallant | [repository](https://github.com/BurntSushi/ucd-generate) |

Notes on individual crates:

- `rio-grapheme-width` is, by its own license file, a fork of
  `wezterm-char-props` from WezTerm (https://github.com/wezterm/wezterm);
  both copyright lines above are from that file.
- `rio-graphics` and `rio-unicode`, like `rio-vt`, ship no `LICENSE` file in
  their crates.io packages; their manifests declare MIT and
  MIT OR Apache-2.0 respectively. `rio-graphics`'s `src/lib.rs` header
  carries the copyright line used in the table above and says the source
  "is licensed under the MIT license found in the LICENSE file in the root
  directory of this source tree" (the upstream monorepository's root).
  `rio-unicode`'s description says its width tables were vendored from
  `unicode-width` 0.1.14 and regenerated
  for Unicode 17, and its `src/lib.rs` header carries "Copyright 2012-2015
  The Rust Project Developers" with the MIT/Apache-2.0 dual-license notice
  of that lineage.
- `simdutf` (the crate) is the Rust binding for the C++ simdutf library
  (https://github.com/simdutf/simdutf) and compiles the bundled amalgamated
  C++ source, which identifies itself as simdutf 7.7.1
  (`SIMDUTF_VERSION` in `cpp/simdutf.h`) inside crate 0.7.0. The crate's
  license file is MIT with "Copyright (c) 2022 Nugine"; the C++ library is
  dual-licensed MIT OR Apache-2.0 with "Copyright 2021 The simdutf
  authors" on its MIT text. seatd uses the MIT option for both. One part
  of the amalgamation carries its own terms on top of that: the ISA
  detection code (`include/simdutf/internal/isadetection.h` in
  `cpp/simdutf.h`) says it is from PyTorch's `torch/lib/TH/generic/simd/simd.h`,
  highly modified, under a BSD-style notice whose clause 2 requires
  binary distributions to reproduce it. It is reproduced in full in the
  appendix. A second part carries its own credit: the scalar fallback
  UTF-8 validation code (`src/scalar/utf8.h`, in `cpp/simdutf.cpp`) is
  headed "only used by the fallback kernel. credit: based on code from
  Google Fuchsia (Apache Licensed)", so that part derives from Google's
  Fuchsia project and is used here under the Apache License 2.0
  (appendix).
- `miniz_oxide` is a port of the miniz DEFLATE library; the RAD Game Tools,
  Valve Software, Rich Geldreich and Tenacious Software copyright lines
  above are from its license file.
- `flate2` is used with its `miniz_oxide` backend. Its other backends are
  not compiled (see `zlib-rs` in section 5).
- Unicode data. Three linked crates embed tables generated from the Unicode
  Character Database, and the two Unicode notices in the appendix cover
  that data (the crates' own code stays under the licenses in the
  table): `regex-syntax` (its `src/unicode_tables/`, generated by
  `ucd-generate` from Unicode 16.0.0, which `regex` and, under the features
  seatd builds, `regex-automata` use; that folder also bundles the older
  Unicode license agreement in its `LICENSE-UNICODE` file, copyright
  1991-2018, reproduced in the appendix after the V3 text),
  `rio-unicode` (width tables from EastAsianWidth.txt and UnicodeData.txt,
  and grapheme-break tables from GraphemeBreakProperty.txt, emoji-data.txt
  and DerivedCoreProperties.txt, for Unicode 17.0.0), and
  `rio-grapheme-width` (the Emoji_Presentation set, Unicode 16.0.0, and the
  emoji-variation-sequences.txt entries, through `wezterm-char-props`).
  `ucd-trie` supplies only the trie data structure those sets are stored
  in; the generated general-category table inside it is compiled only by
  its own tests.

## 4. Rust crates used only at build time

These run on the machine that builds `libseatd_screen` (procedural macros
and the C++ compiler driver for `simdutf`) and no part of them is linked
into the library, beyond the code a procedural macro generates into the
crate that invokes it. They are listed because `Cargo.lock` pins them.

| Crate | Version | License (as declared) | Repository |
|---|---|---|---|
| `cc` | 1.8.0 | MIT OR Apache-2.0 | [repository](https://github.com/rust-lang/cc-rs) |
| `find-msvc-tools` | 0.1.14 | MIT OR Apache-2.0 | [repository](https://github.com/rust-lang/cc-rs) |
| `proc-macro2` | 1.0.107 | MIT OR Apache-2.0 | [repository](https://github.com/dtolnay/proc-macro2) |
| `quote` | 1.0.47 | MIT OR Apache-2.0 | [repository](https://github.com/dtolnay/quote) |
| `serde_derive` | 1.0.229 | MIT OR Apache-2.0 | [repository](https://github.com/serde-rs/serde) |
| `shlex` | 2.0.1 | MIT OR Apache-2.0 | [repository](https://github.com/comex/rust-shlex) |
| `syn` | 2.0.119 | MIT OR Apache-2.0 | [repository](https://github.com/dtolnay/syn) |
| `syn` | 3.0.9 | MIT OR Apache-2.0 | [repository](https://github.com/dtolnay/syn) |
| `tracing-attributes` | 0.1.31 | MIT | [repository](https://github.com/tokio-rs/tracing) |
| `unicode-ident` | 1.0.27 | (MIT OR Apache-2.0) AND Unicode-3.0 | [repository](https://github.com/dtolnay/unicode-ident) |

`unicode-ident` deserves one note: its `(MIT OR Apache-2.0) AND Unicode-3.0`
expression adds the Unicode License v3 terms for the Unicode data its
identifier tables are generated from. Unicode-3.0 is a permissive license;
the crate is build-time only here.

## 5. Rust crates in `Cargo.lock` that seatd does not build

`Cargo.lock` resolves one graph for every platform, so it names crates that
only a Windows, WebAssembly or Redox build, or a feature seatd never turns
on, would compile. None of these is compiled or linked for seatd's Linux
and macOS targets, and none is distributed. All are permissively licensed,
so adding such a target later changes this section, not the licensing
picture.

| Crate | Version | License (as declared) | Repository |
|---|---|---|---|
| `bumpalo` | 3.20.3 | MIT OR Apache-2.0 | [repository](https://github.com/fitzgen/bumpalo) |
| `futures-core` | 0.3.34 | MIT OR Apache-2.0 | [repository](https://github.com/rust-lang/futures-rs) |
| `futures-task` | 0.3.34 | MIT OR Apache-2.0 | [repository](https://github.com/rust-lang/futures-rs) |
| `futures-util` | 0.3.34 | MIT OR Apache-2.0 | [repository](https://github.com/rust-lang/futures-rs) |
| `js-sys` | 0.3.106 | MIT OR Apache-2.0 | [repository](https://github.com/wasm-bindgen/wasm-bindgen/tree/master/crates/js-sys) |
| `redox_syscall` | 0.5.18 | MIT | [repository](https://gitlab.redox-os.org/redox-os/syscall) |
| `rustversion` | 1.0.23 | MIT OR Apache-2.0 | [repository](https://github.com/dtolnay/rustversion) |
| `slab` | 0.4.12 | MIT | [repository](https://github.com/tokio-rs/slab) |
| `wasm-bindgen` | 0.2.129 | MIT OR Apache-2.0 | [repository](https://github.com/wasm-bindgen/wasm-bindgen) |
| `wasm-bindgen-macro` | 0.2.129 | MIT OR Apache-2.0 | [repository](https://github.com/wasm-bindgen/wasm-bindgen/tree/master/crates/macro) |
| `wasm-bindgen-macro-support` | 0.2.129 | MIT OR Apache-2.0 | [repository](https://github.com/wasm-bindgen/wasm-bindgen/tree/main/crates/macro-support) |
| `wasm-bindgen-shared` | 0.2.129 | MIT OR Apache-2.0 | [repository](https://github.com/wasm-bindgen/wasm-bindgen/tree/master/crates/shared) |
| `web-time` | 1.1.0 | MIT OR Apache-2.0 | [repository](https://github.com/daxpedda/web-time) |
| `windows-link` | 0.2.1 | MIT OR Apache-2.0 | [repository](https://github.com/microsoft/windows-rs) |
| `windows-sys` | 0.61.2 | MIT OR Apache-2.0 | [repository](https://github.com/microsoft/windows-rs) |
| `zlib-rs` | 0.6.8 | Zlib | [repository](https://github.com/trifectatechfoundation/zlib-rs) |

## 6. npm development tooling (not distributed)

Nothing in this section is distributed with seatd or runs in seatd. These
packages are the development tools and their transitive dependencies,
resolved in `bun.lock`: Biome, dependency-cruiser, knip, ast-grep,
TypeScript and the Bun type definitions at the workspace root, and
Playwright for `apps/web` browser tests. They are fetched from npm when a
developer installs the workspace; this repository does not vendor them.
Platform packages (the `@ast-grep/cli-*`, `@biomejs/cli-*` and
`@oxc-*/binding-*` families) are the same project and version built for
different operating systems and CPUs; only the host's is installed.

| Package | Version | License | Repository |
|---|---|---|---|
| `@ast-grep/cli` | 0.51.0 | MIT | [repository](https://github.com/ast-grep/ast-grep) |
| `@ast-grep/cli-darwin-arm64` | 0.51.0 | MIT | [repository](https://github.com/ast-grep/ast-grep) |
| `@ast-grep/cli-darwin-x64` | 0.51.0 | MIT | [repository](https://github.com/ast-grep/ast-grep) |
| `@ast-grep/cli-linux-arm64-gnu` | 0.51.0 | MIT | [repository](https://github.com/ast-grep/ast-grep) |
| `@ast-grep/cli-linux-x64-gnu` | 0.51.0 | MIT | [repository](https://github.com/ast-grep/ast-grep) |
| `@ast-grep/cli-win32-arm64-msvc` | 0.51.0 | MIT | [repository](https://github.com/ast-grep/ast-grep) |
| `@ast-grep/cli-win32-ia32-msvc` | 0.51.0 | MIT | [repository](https://github.com/ast-grep/ast-grep) |
| `@ast-grep/cli-win32-x64-msvc` | 0.51.0 | MIT | [repository](https://github.com/ast-grep/ast-grep) |
| `@biomejs/biome` | 2.5.15 | MIT OR Apache-2.0 | [repository](https://github.com/biomejs/biome) |
| `@biomejs/cli-darwin-arm64` | 2.5.15 | MIT OR Apache-2.0 | [repository](https://github.com/biomejs/biome) |
| `@biomejs/cli-darwin-x64` | 2.5.15 | MIT OR Apache-2.0 | [repository](https://github.com/biomejs/biome) |
| `@biomejs/cli-linux-arm64` | 2.5.15 | MIT OR Apache-2.0 | [repository](https://github.com/biomejs/biome) |
| `@biomejs/cli-linux-arm64-musl` | 2.5.15 | MIT OR Apache-2.0 | [repository](https://github.com/biomejs/biome) |
| `@biomejs/cli-linux-x64` | 2.5.15 | MIT OR Apache-2.0 | [repository](https://github.com/biomejs/biome) |
| `@biomejs/cli-linux-x64-musl` | 2.5.15 | MIT OR Apache-2.0 | [repository](https://github.com/biomejs/biome) |
| `@biomejs/cli-win32-arm64` | 2.5.15 | MIT OR Apache-2.0 | [repository](https://github.com/biomejs/biome) |
| `@biomejs/cli-win32-x64` | 2.5.15 | MIT OR Apache-2.0 | [repository](https://github.com/biomejs/biome) |
| `@emnapi/core` | 1.11.2 | MIT | [repository](https://github.com/toyobayashi/emnapi) |
| `@emnapi/runtime` | 1.11.2 | MIT | [repository](https://github.com/toyobayashi/emnapi) |
| `@emnapi/wasi-threads` | 1.2.2 | MIT | [repository](https://github.com/toyobayashi/emnapi) |
| `@napi-rs/wasm-runtime` | 1.2.5 | MIT | [repository](https://github.com/napi-rs/napi-rs) |
| `@oxc-parser/binding-android-arm-eabi` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `@oxc-parser/binding-android-arm64` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `@oxc-parser/binding-darwin-arm64` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `@oxc-parser/binding-darwin-x64` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `@oxc-parser/binding-freebsd-x64` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `@oxc-parser/binding-linux-arm-gnueabihf` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `@oxc-parser/binding-linux-arm-musleabihf` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `@oxc-parser/binding-linux-arm64-gnu` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `@oxc-parser/binding-linux-arm64-musl` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `@oxc-parser/binding-linux-ppc64-gnu` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `@oxc-parser/binding-linux-riscv64-gnu` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `@oxc-parser/binding-linux-riscv64-musl` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `@oxc-parser/binding-linux-s390x-gnu` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `@oxc-parser/binding-linux-x64-gnu` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `@oxc-parser/binding-linux-x64-musl` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `@oxc-parser/binding-openharmony-arm64` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `@oxc-parser/binding-win32-arm64-msvc` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `@oxc-parser/binding-win32-ia32-msvc` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `@oxc-parser/binding-win32-x64-msvc` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `@oxc-project/types` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `@oxc-resolver/binding-android-arm-eabi` | 11.24.2 | MIT | [repository](https://github.com/oxc-project/oxc-resolver) |
| `@oxc-resolver/binding-android-arm64` | 11.24.2 | MIT | [repository](https://github.com/oxc-project/oxc-resolver) |
| `@oxc-resolver/binding-darwin-arm64` | 11.24.2 | MIT | [repository](https://github.com/oxc-project/oxc-resolver) |
| `@oxc-resolver/binding-darwin-x64` | 11.24.2 | MIT | [repository](https://github.com/oxc-project/oxc-resolver) |
| `@oxc-resolver/binding-freebsd-x64` | 11.24.2 | MIT | [repository](https://github.com/oxc-project/oxc-resolver) |
| `@oxc-resolver/binding-linux-arm-gnueabihf` | 11.24.2 | MIT | [repository](https://github.com/oxc-project/oxc-resolver) |
| `@oxc-resolver/binding-linux-arm-musleabihf` | 11.24.2 | MIT | [repository](https://github.com/oxc-project/oxc-resolver) |
| `@oxc-resolver/binding-linux-arm64-gnu` | 11.24.2 | MIT | [repository](https://github.com/oxc-project/oxc-resolver) |
| `@oxc-resolver/binding-linux-arm64-musl` | 11.24.2 | MIT | [repository](https://github.com/oxc-project/oxc-resolver) |
| `@oxc-resolver/binding-linux-ppc64-gnu` | 11.24.2 | MIT | [repository](https://github.com/oxc-project/oxc-resolver) |
| `@oxc-resolver/binding-linux-riscv64-gnu` | 11.24.2 | MIT | [repository](https://github.com/oxc-project/oxc-resolver) |
| `@oxc-resolver/binding-linux-riscv64-musl` | 11.24.2 | MIT | [repository](https://github.com/oxc-project/oxc-resolver) |
| `@oxc-resolver/binding-linux-s390x-gnu` | 11.24.2 | MIT | [repository](https://github.com/oxc-project/oxc-resolver) |
| `@oxc-resolver/binding-linux-x64-gnu` | 11.24.2 | MIT | [repository](https://github.com/oxc-project/oxc-resolver) |
| `@oxc-resolver/binding-linux-x64-musl` | 11.24.2 | MIT | [repository](https://github.com/oxc-project/oxc-resolver) |
| `@oxc-resolver/binding-openharmony-arm64` | 11.24.2 | MIT | [repository](https://github.com/oxc-project/oxc-resolver) |
| `@oxc-resolver/binding-wasm32-wasi` | 11.24.2 | MIT | [repository](https://github.com/oxc-project/oxc-resolver) |
| `@oxc-resolver/binding-win32-arm64-msvc` | 11.24.2 | MIT | [repository](https://github.com/oxc-project/oxc-resolver) |
| `@oxc-resolver/binding-win32-x64-msvc` | 11.24.2 | MIT | [repository](https://github.com/oxc-project/oxc-resolver) |
| `@tybys/wasm-util` | 0.10.4 | MIT | [repository](https://github.com/toyobayashi/wasm-util) |
| `@types/bun` | 1.4.5 | MIT | [repository](https://github.com/DefinitelyTyped/DefinitelyTyped) |
| `@types/node` | 26.6.5 | MIT | [repository](https://github.com/DefinitelyTyped/DefinitelyTyped) |
| `acorn` | 8.19.0 | MIT | [repository](https://github.com/acornjs/acorn) |
| `acorn-jsx` | 5.3.2 | MIT | [repository](https://github.com/acornjs/acorn-jsx) |
| `acorn-jsx-walk` | 2.0.0 | MIT | [repository](https://github.com/sderosiaux/acorn-jsx-walk) |
| `acorn-loose` | 8.5.2 | MIT | [repository](https://github.com/acornjs/acorn) |
| `acorn-walk` | 8.3.5 | MIT | [repository](https://github.com/acornjs/acorn) |
| `ansi-styles` | 4.3.0 | MIT | [repository](https://github.com/chalk/ansi-styles) |
| `bun-types` | 1.4.5 | MIT | [repository](https://github.com/oven-sh/bun) |
| `chalk` | 4.1.2 | MIT | [repository](https://github.com/chalk/chalk) |
| `color-convert` | 2.0.1 | MIT | [repository](https://github.com/Qix-/color-convert) |
| `color-name` | 1.1.4 | MIT | [repository](https://github.com/colorjs/color-name) |
| `commander` | 15.0.0 | MIT | [repository](https://github.com/tj/commander.js) |
| `dependency-cruiser` | 18.6.0 | MIT | [repository](https://github.com/sverweij/dependency-cruiser) |
| `detect-libc` | 2.1.2 | Apache-2.0 | [repository](https://github.com/lovell/detect-libc) |
| `enhanced-resolve` | 5.26.0 | MIT | [repository](https://github.com/webpack/enhanced-resolve) |
| `es-errors` | 1.3.0 | MIT | [repository](https://github.com/ljharb/es-errors) |
| `fd-package-json` | 2.0.0 | MIT | [repository](https://github.com/es-tooling/fd-package-json) |
| `fdir` | 6.5.0 | MIT | [repository](https://github.com/thecodrr/fdir) |
| `formatly` | 0.11.4 | MIT | [repository](https://github.com/JoshuaKGoldberg/formatly) |
| `function-bind` | 1.1.2 | MIT | [repository](https://github.com/Raynos/function-bind) |
| `get-tsconfig` | 4.14.3 | MIT | [repository](https://github.com/privatenumber/get-tsconfig) |
| `global-directory` | 4.0.1 | MIT | [repository](https://github.com/sindresorhus/global-directory) |
| `graceful-fs` | 4.2.11 | ISC | [repository](https://github.com/isaacs/node-graceful-fs) |
| `has-flag` | 4.0.0 | MIT | [repository](https://github.com/sindresorhus/has-flag) |
| `hasown` | 2.0.4 | MIT | [repository](https://github.com/inspect-js/hasOwn) |
| `ignore` | 7.0.12 | MIT | [repository](https://github.com/kaelzhang/node-ignore) |
| `ini` | 4.1.1 | ISC | [repository](https://github.com/npm/ini) |
| `interpret` | 3.1.1 | MIT | [repository](https://github.com/gulpjs/interpret) |
| `is-core-module` | 2.17.0 | MIT | [repository](https://github.com/inspect-js/is-core-module) |
| `is-installed-globally` | 1.0.1 | MIT | [repository](https://github.com/sindresorhus/is-installed-globally) |
| `is-path-inside` | 4.0.0 | MIT | [repository](https://github.com/sindresorhus/is-path-inside) |
| `jiti` | 2.7.0 | MIT | [repository](https://github.com/unjs/jiti) |
| `json5` | 2.2.3 | MIT | [repository](https://github.com/json5/json5) |
| `kleur` | 3.0.3 | MIT | [repository](https://github.com/lukeed/kleur) |
| `knip` | 6.41.0 | ISC | [repository](https://github.com/webpro-nl/knip) |
| `minimist` | 1.2.8 | MIT | [repository](https://github.com/minimistjs/minimist) |
| `oxc-parser` | 0.153.0 | MIT | [repository](https://github.com/oxc-project/oxc) |
| `oxc-resolver` | 11.24.2 | MIT | [repository](https://github.com/oxc-project/oxc-resolver) |
| `package-manager-detector` | 1.9.0 | MIT | [repository](https://github.com/antfu-collective/package-manager-detector) |
| `path-parse` | 1.0.7 | MIT | [repository](https://github.com/jbgutierrez/path-parse) |
| `picomatch` | 4.0.7 | MIT | [repository](https://github.com/micromatch/picomatch) |
| `playwright` | 1.64.1 | Apache-2.0 | [repository](https://github.com/microsoft/playwright) |
| `playwright-core` | 1.64.1 | Apache-2.0 | [repository](https://github.com/microsoft/playwright) |
| `prompts` | 2.4.2 | MIT | [repository](https://github.com/terkelg/prompts) |
| `rechoir` | 0.8.0 | MIT | [repository](https://github.com/gulpjs/rechoir) |
| `regexp-tree` | 0.1.27 | MIT | [repository](https://github.com/DmitrySoshnikov/regexp-tree) |
| `resolve` | 1.22.13 | MIT | [repository](https://github.com/browserify/resolve) |
| `resolve-pkg-maps` | 1.0.0 | MIT | [repository](https://github.com/privatenumber/resolve-pkg-maps) |
| `safe-regex` | 2.1.1 | MIT | [repository](https://github.com/davisjam/safe-regex) |
| `semver` | 7.8.5 | ISC | [repository](https://github.com/npm/node-semver) |
| `sisteransi` | 1.0.5 | MIT | [repository](https://github.com/terkelg/sisteransi) |
| `smol-toml` | 1.9.1 | BSD-3-Clause | [repository](https://github.com/squirrelchat/smol-toml) |
| `strip-bom` | 3.0.0 | MIT | [repository](https://github.com/sindresorhus/strip-bom) |
| `strip-json-comments` | 5.0.3 | MIT | [repository](https://github.com/sindresorhus/strip-json-comments) |
| `supports-color` | 7.2.0 | MIT | [repository](https://github.com/chalk/supports-color) |
| `supports-preserve-symlinks-flag` | 1.0.0 | MIT | [repository](https://github.com/inspect-js/node-supports-preserve-symlinks-flag) |
| `tapable` | 2.3.3 | MIT | [repository](https://github.com/webpack/tapable) |
| `tinyglobby` | 0.2.17 | MIT | [repository](https://github.com/SuperchupuDev/tinyglobby) |
| `tsconfig-paths` | 4.2.0 | MIT | [repository](https://github.com/dividab/tsconfig-paths) |
| `tsconfig-paths-webpack-plugin` | 4.2.0 | MIT | [repository](https://github.com/dividab/tsconfig-paths-webpack-plugin) |
| `tslib` | 2.8.1 | 0BSD | [repository](https://github.com/Microsoft/tslib) |
| `typescript` | 6.0.3 | Apache-2.0 | [repository](https://github.com/microsoft/TypeScript) |
| `unbash` | 5.1.0 | ISC | [repository](https://github.com/webpro-nl/unbash) |
| `undici-types` | 8.9.0 | MIT | [repository](https://github.com/nodejs/undici) |
| `undici-types` | 8.12.2 | MIT | [repository](https://github.com/nodejs/undici) |
| `walk-up-path` | 4.0.0 | ISC | [repository](https://github.com/isaacs/walk-up-path) |
| `watskeburt` | 6.0.0 | MIT | [repository](https://github.com/sverweij/watskeburt) |
| `yaml` | 2.9.1 | ISC | [repository](https://github.com/eemeli/yaml) |
| `zod` | 4.6.7 | MIT | [repository](https://github.com/colinhacks/zod) |

## 7. Toolchains and system software (not vendored)

seatd is built with Bun (https://bun.com), pinned at 1.4.5 (the root
`.tool-versions`), and, for
the screen engine, the Rust toolchain pinned in
`packages/screen-engine/native/rust-toolchain.toml`. Neither is vendored in
this repository or counted above.

Bun matters more than a compiler usually does, because
`bun build --compile` statically links the Bun runtime into every program
it produces: the daemon, the holder, the CLIs and `seatd-web` each contain
Bun. Bun itself is MIT-licensed, but two libraries it statically links
are under LGPL, in different versions:

- JavaScriptCore (and the WebKit files Bun links with it). Bun's license
  page for 1.4.5 (https://bun.com/docs/project/license, tagged source at
  https://github.com/oven-sh/bun/blob/bun-v1.4.5/docs/project/license.mdx)
  says in its own words: "Bun statically links JavaScriptCore (and
  WebKit), which is LGPL-2 licensed. WebCore files from WebKit are also
  licensed under LGPL-2." JavaScriptCore file headers in Bun's pinned
  WebKit (https://github.com/oven-sh/webkit) grant the GNU Library
  General Public License "either version 2 of the License, or (at your
  option) any later version". License texts:
  https://www.gnu.org/licenses/old-licenses/lgpl-2.0.html and
  https://webkit.org/licensing/.
- TinyCC. Bun's page lists `tinycc` as LGPL v2.1 among the libraries Bun
  statically links. Bun builds its patched TinyCC
  (https://github.com/oven-sh/tinycc at the commit pinned in
  `scripts/build/deps/tinycc.ts`, plus Bun's patch) into the runtime on
  the platforms seatd releases for (it is switched off only on Android
  and FreeBSD), and that repository's `COPYING` file is the LGPL-2.1
  text: https://www.gnu.org/licenses/old-licenses/lgpl-2.1.html.

LGPL-2.0 and LGPL-2.1 do not have identical section 6 texts, so this
file does not paraphrase them and the linked texts govern. A compiled
seatd binary may only be published once its distribution meets, for
each of the two libraries, section 6 of the LGPL version that applies
to it. In particular, the distribution must provide the complete
corresponding source of Bun's patched WebKit (at the version Bun 1.4.5
pins) and of Bun's patched TinyCC, or a written offer for it where the
applicable section 6 allows that, together with materials in a form
that lets a recipient relink the program against a modified library.
It must also ship the LGPL texts and notices, Bun's own MIT license
text, and the notices of the other libraries Bun bundles (Bun's license
page lists them). Until a release does those things, it must not
publish compiled binaries. Distributing seatd as source under the MIT
License is unaffected: this repository contains no Bun, WebKit or
TinyCC code, and whoever builds it does so with their own Bun under
Bun's terms above.

The native library likewise embeds parts of the Rust standard library
(`license = "MIT OR Apache-2.0"`). seatd also calls host programs and
libraries (systemd, libc and the like) as separate programs and system
interfaces; they are part of the host, not of seatd.

## Appendix: license texts

### MIT License

Most third-party software above is used under this license (directly, or as
the chosen option of a dual license). Each component's own copyright line,
as listed in the sections above, is the copyright line for this text:

> Permission is hereby granted, free of charge, to any person obtaining a
> copy of this software and associated documentation files (the
> "Software"), to deal in the Software without restriction, including
> without limitation the rights to use, copy, modify, merge, publish,
> distribute, sublicense, and/or sell copies of the Software, and to permit
> persons to whom the Software is furnished to do so, subject to the
> following conditions:
>
> The above copyright notice and this permission notice shall be included
> in all copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
> OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
> MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
> IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
> CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
> TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
> SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

### BSD-style notice for part of the bundled simdutf C++ library

Reproduced verbatim from `cpp/simdutf.h` in the `simdutf` crate 0.7.0
(the bundled amalgamation is simdutf 7.7.1), as its clause 2 requires of
binary distributions:

```
/* From
https://github.com/endorno/pytorch/blob/master/torch/lib/TH/generic/simd/simd.h
Highly modified.

Copyright (c) 2016-     Facebook, Inc            (Adam Paszke)
Copyright (c) 2014-     Facebook, Inc            (Soumith Chintala)
Copyright (c) 2011-2014 Idiap Research Institute (Ronan Collobert)
Copyright (c) 2012-2014 Deepmind Technologies    (Koray Kavukcuoglu)
Copyright (c) 2011-2012 NEC Laboratories America (Koray Kavukcuoglu)
Copyright (c) 2011-2013 NYU                      (Clement Farabet)
Copyright (c) 2006-2010 NEC Laboratories America (Ronan Collobert, Leon Bottou,
Iain Melvin, Jason Weston) Copyright (c) 2006      Idiap Research Institute
(Samy Bengio) Copyright (c) 2001-2004 Idiap Research Institute (Ronan Collobert,
Samy Bengio, Johnny Mariethoz)

All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright
   notice, this list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright
   notice, this list of conditions and the following disclaimer in the
   documentation and/or other materials provided with the distribution.

3. Neither the names of Facebook, Deepmind Technologies, NYU, NEC Laboratories
America and IDIAP Research Institute nor the names of its contributors may be
   used to endorse or promote products derived from this software without
   specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE
LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.
*/
```

### Unicode License V3

This notice covers the Unicode Character Database data in the generated
tables listed in section 3 (`regex-syntax`, `rio-unicode` and
`rio-grapheme-width`). Text as carried in the `unicode-ident` crate's
`LICENSE-UNICODE` file:

```
UNICODE LICENSE V3

COPYRIGHT AND PERMISSION NOTICE

Copyright © 1991-2023 Unicode, Inc.

NOTICE TO USER: Carefully read the following legal agreement. BY
DOWNLOADING, INSTALLING, COPYING OR OTHERWISE USING DATA FILES, AND/OR
SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE
TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT
DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.

Permission is hereby granted, free of charge, to any person obtaining a
copy of data files and any associated documentation (the "Data Files") or
software and any associated documentation (the "Software") to deal in the
Data Files or Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, and/or sell
copies of the Data Files or Software, and to permit persons to whom the
Data Files or Software are furnished to do so, provided that either (a)
this copyright and permission notice appear with all copies of the Data
Files or Software, or (b) this copyright and permission notice appear in
associated Documentation.

THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF
THIRD PARTY RIGHTS.

IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE
BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES,
OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA
FILES OR SOFTWARE.

Except as contained in this notice, the name of a copyright holder shall
not be used in advertising or otherwise to promote the sale, use or other
dealings in these Data Files or Software without prior written
authorization of the copyright holder.
```

### Unicode license agreement (as bundled with `regex-syntax`)

The tables in `regex-syntax`'s `src/unicode_tables/` ship with this
earlier form of the Unicode license agreement. It is reproduced verbatim
from that folder's `LICENSE-UNICODE` file in `regex-syntax` 0.8.11:

```
UNICODE, INC. LICENSE AGREEMENT - DATA FILES AND SOFTWARE

Unicode Data Files include all data files under the directories
http://www.unicode.org/Public/, http://www.unicode.org/reports/,
http://www.unicode.org/cldr/data/, http://source.icu-project.org/repos/icu/, and
http://www.unicode.org/utility/trac/browser/.

Unicode Data Files do not include PDF online code charts under the
directory http://www.unicode.org/Public/.

Software includes any source code published in the Unicode Standard
or under the directories
http://www.unicode.org/Public/, http://www.unicode.org/reports/,
http://www.unicode.org/cldr/data/, http://source.icu-project.org/repos/icu/, and
http://www.unicode.org/utility/trac/browser/.

NOTICE TO USER: Carefully read the following legal agreement.
BY DOWNLOADING, INSTALLING, COPYING OR OTHERWISE USING UNICODE INC.'S
DATA FILES ("DATA FILES"), AND/OR SOFTWARE ("SOFTWARE"),
YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE
TERMS AND CONDITIONS OF THIS AGREEMENT.
IF YOU DO NOT AGREE, DO NOT DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE
THE DATA FILES OR SOFTWARE.

COPYRIGHT AND PERMISSION NOTICE

Copyright © 1991-2018 Unicode, Inc. All rights reserved.
Distributed under the Terms of Use in http://www.unicode.org/copyright.html.

Permission is hereby granted, free of charge, to any person obtaining
a copy of the Unicode data files and any associated documentation
(the "Data Files") or Unicode software and any associated documentation
(the "Software") to deal in the Data Files or Software
without restriction, including without limitation the rights to use,
copy, modify, merge, publish, distribute, and/or sell copies of
the Data Files or Software, and to permit persons to whom the Data Files
or Software are furnished to do so, provided that either
(a) this copyright and permission notice appear with all copies
of the Data Files or Software, or
(b) this copyright and permission notice appear in associated
Documentation.

THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF
ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT OF THIRD PARTY RIGHTS.
IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS
NOTICE BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL
DAMAGES, OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE,
DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THE DATA FILES OR SOFTWARE.

Except as contained in this notice, the name of a copyright holder
shall not be used in advertising or otherwise to promote the sale,
use or other dealings in these Data Files or Software without prior
written authorization of the copyright holder.
```

### Apache License 2.0

This text covers the Alacritty-origin portions of the vendored `rio-vt`
described in section 1. No component distributed with seatd under this
license ships a `NOTICE` file.

```
                              Apache License
                        Version 2.0, January 2004
                     http://www.apache.org/licenses/

TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

1. Definitions.

   "License" shall mean the terms and conditions for use, reproduction,
   and distribution as defined by Sections 1 through 9 of this document.

   "Licensor" shall mean the copyright owner or entity authorized by
   the copyright owner that is granting the License.

   "Legal Entity" shall mean the union of the acting entity and all
   other entities that control, are controlled by, or are under common
   control with that entity. For the purposes of this definition,
   "control" means (i) the power, direct or indirect, to cause the
   direction or management of such entity, whether by contract or
   otherwise, or (ii) ownership of fifty percent (50%) or more of the
   outstanding shares, or (iii) beneficial ownership of such entity.

   "You" (or "Your") shall mean an individual or Legal Entity
   exercising permissions granted by this License.

   "Source" form shall mean the preferred form for making modifications,
   including but not limited to software source code, documentation
   source, and configuration files.

   "Object" form shall mean any form resulting from mechanical
   transformation or translation of a Source form, including but
   not limited to compiled object code, generated documentation,
   and conversions to other media types.

   "Work" shall mean the work of authorship, whether in Source or
   Object form, made available under the License, as indicated by a
   copyright notice that is included in or attached to the work
   (an example is provided in the Appendix below).

   "Derivative Works" shall mean any work, whether in Source or Object
   form, that is based on (or derived from) the Work and for which the
   editorial revisions, annotations, elaborations, or other modifications
   represent, as a whole, an original work of authorship. For the purposes
   of this License, Derivative Works shall not include works that remain
   separable from, or merely link (or bind by name) to the interfaces of,
   the Work and Derivative Works thereof.

   "Contribution" shall mean any work of authorship, including
   the original version of the Work and any modifications or additions
   to that Work or Derivative Works thereof, that is intentionally
   submitted to Licensor for inclusion in the Work by the copyright owner
   or by an individual or Legal Entity authorized to submit on behalf of
   the copyright owner. For the purposes of this definition, "submitted"
   means any form of electronic, verbal, or written communication sent
   to the Licensor or its representatives, including but not limited to
   communication on electronic mailing lists, source code control systems,
   and issue tracking systems that are managed by, or on behalf of, the
   Licensor for the purpose of discussing and improving the Work, but
   excluding communication that is conspicuously marked or otherwise
   designated in writing by the copyright owner as "Not a Contribution."

   "Contributor" shall mean Licensor and any individual or Legal Entity
   on behalf of whom a Contribution has been received by Licensor and
   subsequently incorporated within the Work.

2. Grant of Copyright License. Subject to the terms and conditions of
   this License, each Contributor hereby grants to You a perpetual,
   worldwide, non-exclusive, no-charge, royalty-free, irrevocable
   copyright license to reproduce, prepare Derivative Works of,
   publicly display, publicly perform, sublicense, and distribute the
   Work and such Derivative Works in Source or Object form.

3. Grant of Patent License. Subject to the terms and conditions of
   this License, each Contributor hereby grants to You a perpetual,
   worldwide, non-exclusive, no-charge, royalty-free, irrevocable
   (except as stated in this section) patent license to make, have made,
   use, offer to sell, sell, import, and otherwise transfer the Work,
   where such license applies only to those patent claims licensable
   by such Contributor that are necessarily infringed by their
   Contribution(s) alone or by combination of their Contribution(s)
   with the Work to which such Contribution(s) was submitted. If You
   institute patent litigation against any entity (including a
   cross-claim or counterclaim in a lawsuit) alleging that the Work
   or a Contribution incorporated within the Work constitutes direct
   or contributory patent infringement, then any patent licenses
   granted to You under this License for that Work shall terminate
   as of the date such litigation is filed.

4. Redistribution. You may reproduce and distribute copies of the
   Work or Derivative Works thereof in any medium, with or without
   modifications, and in Source or Object form, provided that You
   meet the following conditions:

   (a) You must give any other recipients of the Work or
       Derivative Works a copy of this License; and

   (b) You must cause any modified files to carry prominent notices
       stating that You changed the files; and

   (c) You must retain, in the Source form of any Derivative Works
       that You distribute, all copyright, patent, trademark, and
       attribution notices from the Source form of the Work,
       excluding those notices that do not pertain to any part of
       the Derivative Works; and

   (d) If the Work includes a "NOTICE" text file as part of its
       distribution, then any Derivative Works that You distribute must
       include a readable copy of the attribution notices contained
       within such NOTICE file, excluding those notices that do not
       pertain to any part of the Derivative Works, in at least one
       of the following places: within a NOTICE text file distributed
       as part of the Derivative Works; within the Source form or
       documentation, if provided along with the Derivative Works; or,
       within a display generated by the Derivative Works, if and
       wherever such third-party notices normally appear. The contents
       of the NOTICE file are for informational purposes only and
       do not modify the License. You may add Your own attribution
       notices within Derivative Works that You distribute, alongside
       or as an addendum to the NOTICE text from the Work, provided
       that such additional attribution notices cannot be construed
       as modifying the License.

   You may add Your own copyright statement to Your modifications and
   may provide additional or different license terms and conditions
   for use, reproduction, or distribution of Your modifications, or
   for any such Derivative Works as a whole, provided Your use,
   reproduction, and distribution of the Work otherwise complies with
   the conditions stated in this License.

5. Submission of Contributions. Unless You explicitly state otherwise,
   any Contribution intentionally submitted for inclusion in the Work
   by You to the Licensor shall be under the terms and conditions of
   this License, without any additional terms or conditions.
   Notwithstanding the above, nothing herein shall supersede or modify
   the terms of any separate license agreement you may have executed
   with Licensor regarding such Contributions.

6. Trademarks. This License does not grant permission to use the trade
   names, trademarks, service marks, or product names of the Licensor,
   except as required for reasonable and customary use in describing the
   origin of the Work and reproducing the content of the NOTICE file.

7. Disclaimer of Warranty. Unless required by applicable law or
   agreed to in writing, Licensor provides the Work (and each
   Contributor provides its Contributions) on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
   implied, including, without limitation, any warranties or conditions
   of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
   PARTICULAR PURPOSE. You are solely responsible for determining the
   appropriateness of using or redistributing the Work and assume any
   risks associated with Your exercise of permissions under this License.

8. Limitation of Liability. In no event and under no legal theory,
   whether in tort (including negligence), contract, or otherwise,
   unless required by applicable law (such as deliberate and grossly
   negligent acts) or agreed to in writing, shall any Contributor be
   liable to You for damages, including any direct, indirect, special,
   incidental, or consequential damages of any character arising as a
   result of this License or out of the use or inability to use the
   Work (including but not limited to damages for loss of goodwill,
   work stoppage, computer failure or malfunction, or any and all
   other commercial damages or losses), even if such Contributor
   has been advised of the possibility of such damages.

9. Accepting Warranty or Additional Liability. While redistributing
   the Work or Derivative Works thereof, You may choose to offer,
   and charge a fee for, acceptance of support, warranty, indemnity,
   or other liability obligations and/or rights consistent with this
   License. However, in accepting such obligations, You may act only
   on Your own behalf and on Your sole responsibility, not on behalf
   of any other Contributor, and only if You agree to indemnify,
   defend, and hold each Contributor harmless for any liability
   incurred by, or claims asserted against, such Contributor by reason
   of your accepting any such warranty or additional liability.

END OF TERMS AND CONDITIONS

```
