# cube-oss-code

<p align="center">
  <img src="media/icon.png" alt="Cube OSS logo" width="160" />
</p>

[![Cube-code Release](https://jxh.shhy.in/github/actions/workflow/status/1208nn/Cube-code/publish.yml?logo=github&fill=left&event=push)](https://github.com/1208nn/Cube-code/actions/workflows/publish.yml)
[![Visual Studio Marketplace Version](https://jxh.shhy.in/visual-studio-marketplace/version-short/Shy.cube-oss?fill=left)](https://marketplace.visualstudio.com/items?itemName=Shy.cube-oss)
[![Open VSX Version](https://jxh.shhy.in/open-vsx/v/Shy/cube-oss?fill=left)](https://open-vsx.org/extension/Shy/cube-oss)
[![GitHub Release](https://jxh.shhy.in/github/v/release/1208nn/Cube-code?fill=left)](https://github.com/1208nn/Cube-code/releases/latest)

[![Version](https://jxh.shhy.in/github/package-json/v/1208nn/Cube-code?logo=nodedotjs)](package.json)
[![TypeScript](https://jxh.shhy.in/badge/TypeScript-6.0-3178C6?logo=typescript)](https://www.typescriptlang.org)
[![License](https://jxh.shhy.in/badge/license-GPL--3.0--or--later-green)](LICENSE)

在 Visual Studio Code 中管理 Cube OSS：树形浏览 Bucket 与文件，上传、下载、重命名、删除，在代码里补全和预览 OSS 文件引用，也可交给 AI 助手完成。

**纯 Web 扩展**——桌面版 VS Code、vscode.dev 与 GitHub Codespaces 均可使用。

## 功能

- **资源管理器**：树形浏览 Bucket、文件夹、文件，支持刷新。
- **文件操作**：上传、新建文件夹、下载、重命名、删除、复制文件 URL、打开；图片悬浮预览。
- **拖拽**：从系统或 VS Code 资源管理器拖入文件上传到目标 Bucket/文件夹，拖出下载到本地。
- **上传策略**：保留原名或使用 UUID；常见图片（jpg/jpeg/png/gif/tif/tiff/bmp）自动转 WebP，白名单可配置。
- **代码引用**：识别 `<API URL>/files/<bucket>/<key>`（配置 CDN 后同样识别），提供路径补全、跳转、可点击链接、悬停信息与无效引用诊断；自定义正则见 `cube-oss.references.patterns`。
- **默认 Bucket**：为工作区设默认 Bucket，可切换"仅显示默认 Bucket"。
- **AI 工具**：向 Copilot Chat 等提供列桶/列文件、上传、取 URL、读取、删除工具（删除需确认）。

## 快速开始

1. 在 VS Code 扩展市场安装 **Cube OSS Storage**（`Shy.cube-oss`）。
2. 打开 Cube OSS 视图，点击欢迎页的 **添加后端（Add Backend）** 填写名称与后端地址，按提示填写 API Key。
3. 点击刷新，即可看到 Bucket 列表。

> 文件链接使用公开的 OSS URL。密钥通过命令设置，不会写入设置文件。

## 配置

| 设置                           | 默认值                                 | 说明                                                                             |
| ------------------------------ | -------------------------------------- | -------------------------------------------------------------------------------- |
| `cube-oss.backend.entries`     | `{}`                                   | 后端列表（显示名称与 API 地址），可在设置里直接编辑                              |
| `cube-oss.backend.cdn`         | `{}`                                   | 各后端的 CDN 地址（名称 → URL），配置后公开文件地址改用 CDN 域名，建议用命令设置 |
| `cube-oss.default.bucket`      | `""`                                   | 默认 Bucket 名，配合 `default.backend` 使用，建议用命令设置                      |
| `cube-oss.download.directory`  | `""`                                   | 默认下载目录                                                                     |
| `cube-oss.webp.convert`        | `true`                                 | 上传时转换白名单图片为 WebP                                                      |
| `cube-oss.webp.extensions`     | `.jpg/.jpeg/.png/.gif/.tif/.tiff/.bmp` | 允许转换的图片扩展名                                                             |
| `cube-oss.filename.uuid`       | `false`                                | 上传文件重命名为 UUID                                                            |
| `cube-oss.references.patterns` | `[]`                                   | 额外的文件引用正则，需用命名组 `(?<bucket>...)` 和 `(?<key>...)` 捕获路径        |
| `cube-oss.insert.format`       | `relativePath`                         | “在光标处插入”的内容：相对路径、文件 URL 或自定义模板                            |
| `cube-oss.insert.template`     | `<NuxtImg src="{bucket}/{key}" />`     | 插入格式为“自定义”时使用的模板                                                   |

## 开发

要求 Node.js 与 pnpm。

```bash
pn i
pn lint             # 代码检查
pn format           # 代码格式化
pn test             # 测试
```

## 许可证

[GPL-3.0-or-later](LICENSE)
