# FileFilter Studio

<img src="assets/icon-1024.png" width="96" alt="橙色叠层漏斗图标">

**当前源码：1.1.0（build 4）。** [可核验的迭代记录](CHANGELOG.md)。

[English](README.md) · [设计思路](docs/design.md) · [迭代记录](CHANGELOG.md)

FileFilter Studio 是一个 macOS 文件整理工具。打开收件箱，就能看到下载的文件分别要去哪里。把分错的文件拖到正确的文件夹，确认后再一起归档。

![1.0.0 版使用虚构文件的流向图](docs/board.png)

## 本地运行

准备 Xcode 命令行工具、Node.js 22、npm 和当前稳定版 Rust，在项目根目录执行以下命令。

```sh
npm ci
bash build-native.sh
npm test
npm start
```

首次启动默认查看下载文件夹，自动归档已关闭。建议先按[英文说明](README.md)使用临时目录体验。需要独立应用时，运行 `bash build-app.sh --studio`，生成的应用位于 `dist`，使用本地临时签名。

## 工作流程

1. 在「收件箱」用「流向」看整批分配，用「列表」核对单个文件。
2. 拖动文件调整去向。「采纳建议」只确认分配结果。
3. 点击「一键归档」后，文件才会移动。进入「归档记录」查看结果。目标文件已被修改时，撤回可能被拒绝。

公开版只预设图片、音频、视频和三维模型的通用规则。自定义索引为空。测试截图中的文件均为虚构样本。可选语义模型、数据目录和测试方法见[开发说明](CONTRIBUTING.md)和[隐私说明](SECURITY.md)。
