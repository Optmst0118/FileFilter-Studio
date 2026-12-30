# FileFilter Studio

<img src="assets/icon-1024.png" width="96" alt="Orange layered funnel application icon">

**Current source: 1.1.0 (build 4).** See the [verified development history](CHANGELOG.md).

[简体中文](README.zh-CN.md) · [Design](docs/design.md) · [Development history](CHANGELOG.md) · [Privacy](SECURITY.md)

FileFilter Studio is a macOS inbox for downloaded files. Review where a batch will go, drag exceptions to another folder, then archive the batch. The history view lets you inspect a move and undo it when the destination still matches the receipt.

![Routing board with 14 synthetic files and four destinations](docs/board.png)

The earlier 1.0.0 screenshot uses the actual renderer with sample data. The interface is in Chinese.

## Try it locally

Use macOS, Xcode command line tools, Node.js 22 with npm and a current stable Rust toolchain with Cargo. Run from the repository root.

```sh
npm ci
bash build-native.sh
npm test
npm start
```

The development app watches Downloads by default. Automatic archiving is off. To try a disposable inbox first, run the following instead of `npm start`.

```sh
sandbox="$(mktemp -d)"
mkdir -p "$sandbox/Downloads"
printf 'sample' > "$sandbox/Downloads/Note.txt"
HOME="$sandbox" ./node_modules/.bin/electron .
```

1. Open **收件箱** and switch between **流向** (routing board) and **列表** (list).
2. Check the target folder, then drag any exceptions. Accepting a suggestion and moving the file are separate steps.
3. Select **一键归档** to move the batch. Check **归档记录** for receipts and available undo actions.

Run `bash build-app.sh --studio` to build `dist/FileFilter Studio.app` with native settings and menu controls. This is a local ad hoc build. Node headers must be available under the Node installation or via `NODE_INCLUDE_DIR`.

## Matching

The public defaults include extension rules for images, audio, video and 3D models. The optional user-defined indexes start empty. PDF and image extraction use macOS frameworks. The optional embedding model is loaded locally and is excluded from Git. See [development notes](CONTRIBUTING.md) for the files and test options.
