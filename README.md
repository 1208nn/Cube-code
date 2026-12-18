# cube-oss-code

<p align="center">
  <img src="media/icon.png" alt="Cube OSS logo" width="160" />
</p>

[![Version](https://img.shields.io/github/package-json/v/1208nn/Cube-code.svg?style=flat-square)](package.json)
[![GitHub Release](https://img.shields.io/github/v/release/1208nn/Cube-code?style=flat-square)](https://github.com/1208nn/Cube-code/releases/latest)
[![Visual Studio Marketplace Version](https://vsmarketplacebadges.dev/version/Shy.cube-oss.svg?style=flat-square)](https://marketplace.visualstudio.com/items?itemName=Shy.cube-oss)
[![Open VSX Version](https://img.shields.io/open-vsx/v/Shy/cube-oss?style=flat-square)](https://open-vsx.org/extension/Shy/cube-oss)

[![Cube-code Release](https://img.shields.io/github/actions/workflow/status/1208nn/Cube-code/publish.yml?style=flat-square)](https://github.com/1208nn/Cube-code/actions/workflows/publish.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6.svg?style=flat-square)](https://www.typescriptlang.org)
[![License](https://img.shields.io/badge/license-GPL--3.0--or--later-green.svg?style=flat-square)](LICENSE)

在 Visual Studio Code 中管理 Cube OSS：以树形浏览 Bucket 和文件，上传、下载、重命名、删除，在代码里直接补全和预览 OSS 文件引用，还能把文件操作交给 AI 助手（如 Copilot Chat）完成。

Manage your Cube OSS in your code.

## 功能

- **资源管理器**：在活动栏的 Cube OSS 视图中浏览 Bucket、文件夹和文件，支持刷新。
- **文件操作**：上传文件、新建文件夹、下载、重命名、删除、复制文件 URL、打开；图片悬浮即可预览。
- **拖拽**：从系统或 VS Code 资源管理器拖入文件即可上传到目标 Bucket/文件夹；从 Cube OSS 视图拖出文件/文件夹可下载到本地或其他应用。
- **上传策略**：可选择保留原文件名或使用 UUID 随机名；可开启自动将常见图片格式（jpg/jpeg/png/gif/tif/bmp）转为 WebP（格式白名单可配置）。
- **代码中的文件引用**：在文本里识别 `<API URL>/files/<bucket>/<key>` 形式的链接（配置 CDN 后同样识别 CDN 域名链接），提供路径补全、跳转到远端文件、可点击链接、悬停查看文件信息与无效引用诊断。自定义引用正则可通过 `cube-oss.references.patterns` 添加。
- **默认 Bucket**：可为工作区设置默认 Bucket，视图标题会显示当前默认，并支持"仅显示默认 Bucket"的过滤切换。
- **AI 助手工具**：为 Copilot Chat 等 AI 助手提供 Bucket/文件列表、上传、获取 URL、读取内容、删除等语言模型工具（删除需用户确认）。

## 快速开始

1. 在 VS Code 扩展市场安装 **Cube OSS Storage**（`Shy.cube-oss`）。
2. 打开活动栏的 Cube OSS 视图，点击欢迎页的 **添加后端（Add Backend）** 填写名称与后端地址，按提示填写 API Key。
3. 回到 Cube OSS 视图点击刷新，即可看到 Bucket 列表。

> 文件链接使用公开的 OSS URL。密钥通过命令设置，不会写入设置文件。

## 命令

| 命令                                                                  | 说明                                        |
| --------------------------------------------------------------------- | ------------------------------------------- |
| `Cube: Set API URL` / `Set CDN URL` / `Set API Key` / `Clear API Key` | 配置后端地址、CDN 与密钥                    |
| `Cube: Refresh`                                                       | 刷新文件树                                  |
| `Cube: Upload Files...` / `New Folder...`                             | 上传文件、新建文件夹                        |
| `Cube: Download` / `Rename` / `Delete`                                | 文件管理（树中 `F2` 重命名、`Delete` 删除） |
| `Cube: Copy File URL` / `Open File`                                   | 复制链接、打开（图片悬浮预览）              |
| `Cube: Copy Relative Path`（含/不含 bucket 前缀）                     | 复制文件相对路径                            |
| `Cube: Set as Default Bucket` / `Clear Default Bucket`                | 设置/清除当前工作区的默认 Bucket            |
| `Cube: Rename` / `Set as Default Backend`（后端右键）                 | 重命名后端、设为默认后端                    |
| `Cube: Use Random File Name` / `Keep File Name`                       | 切换上传时是否使用 UUID 文件名              |
| `Cube: Convert to WebP` / `Keep Original Format`                      | 切换上传时是否转换图片格式                  |
| `Cube: Open Settings...` / 子菜单 `Settings...`                       | 打开扩展设置                                |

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
pn compile-web      # 类型检查 + lint + esbuild 打包
pn watch-web        # 开发模式监听
pn test             # 浏览器端测试（Chromium）
pn package-web      # 生产打包
```

## 许可证

[GPL-3.0-or-later](LICENSE)
