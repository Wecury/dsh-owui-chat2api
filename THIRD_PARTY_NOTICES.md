# Third-party notices

## Open WebUI chat2api — the predecessor

Versions up to 0.11 bundled a Python proxy derived from

- [Sozbo-Tang/openwebui-chat2api](https://github.com/Sozbo-Tang/openwebui-chat2api)

released under the **MIT License**:

```
MIT License

Copyright (c) 2026 openwebui-chat2api contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The 1.0 Rust proxy and WASM panel in `rust/` are a rewrite of that proxy and its
DSH control panel, with the same Open WebUI request/streaming semantics.

## Rust dependencies

`owui-server` and the WASM panel statically include crates published on crates.io at
the versions pinned in `rust/Cargo.lock`: among others `axum`, `tokio`, `hyper`
(MIT), `reqwest` (MIT OR Apache-2.0), `rusqlite` (MIT), `serde` / `serde_json`
(MIT OR Apache-2.0), `chrono` (MIT OR Apache-2.0), `wasm-bindgen` / `web-sys`
(MIT OR Apache-2.0), `uuid` (Apache-2.0 OR MIT), `futures-util`
(MIT OR Apache-2.0) and `tokio-tungstenite` (MIT). Each crate's exact licence
text ships with its source in the
Cargo registry; the full dependency graph is `rust/Cargo.lock`.

## Lucide — panel UI glyphs and the plugin mark

The control panel's 16 inline outline glyphs (`cable`, `gauge`, `box`, `chart`, `tag`,
`sliders`, `sun`, `moon`, `globe`, `refresh`, `check-circle`, `alert-triangle`, `info`,
`copy`, `eye`, `lock`) and the plugin's "cable" mark in `icon.svg` / `client.js` are
from

- [lucide-icons/lucide](https://github.com/lucide-icons/lucide) (https://lucide.dev/icons/cable)

released under the **ISC License**:

```
ISC License

Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of
Feather (MIT). All other copyright (c) for Lucide are held by Lucide Contributors
2022.

Permission to use, copy, modify, and/or distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
THIS SOFTWARE.
```

The paths are used on Lucide's 24×24 grid; this plugin only sets the stroke width and
colour so they match their neighbours in the DSH sidebar.

## Fonts

The panel uses the operating system's UI sans and monospace font stacks; no font files
are bundled.
