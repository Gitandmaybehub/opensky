# Third-party notices

Opensky is MIT licensed. See [LICENSE](LICENSE). Some programs inside the app come from other projects. Each one ships with its own license file beside it in the app’s `Resources` folder, and [the packaging check](scripts/verify-programs.js) makes sure the file is there.

| Program | What it does | License |
| --- | --- | --- |
| [whisper.cpp](https://github.com/ggml-org/whisper.cpp) | Turns speech into text, on Mac and Windows | MIT, in `Resources/whisper/LICENSE` |
| [llama.cpp](https://github.com/ggml-org/llama.cpp) | Runs the private AI on Mac and Windows | MIT, in `Resources/llama/LICENSE` |
| [CUA Driver](https://github.com/trycua/cua) | Works inside one window in the background, on a Mac | MIT, in `Resources/cua/LICENSE`, and below |

## CUA Driver

On a Mac, Opensky includes CUA Driver so it can work inside one app window in the background.

| | |
| --- | --- |
| Version | 0.76.7, release `cua-driver-rs-v0.76.7` |
| Source | [github.com/trycua/cua](https://github.com/trycua/cua) |
| License | MIT |
| In the app | `Contents/Resources/cua/cua-driver` and `Contents/Resources/cua/LICENSE` |
| How it gets there | [scripts/cua.js](scripts/cua.js) downloads the pinned release and checks it and its license against SHA-256 digests |

```text
MIT License

Copyright (c) 2025 Cua AI, Inc.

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

