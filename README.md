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

在 VS Code 中以树形结构浏览与管理 Cube OSS 文件，并在代码中补全、跳转与预览文件引用。

🎉 现已支持 S3 兼容后端（MinIO、Cloudflare R2、阿里云 OSS 等）。

## 亮点

- **纯 Web 扩展**：桌面版 VS Code、vscode.dev 与 GitHub Codespaces 均可使用。
- **多后端与 S3**：可同时管理多个 Cube 后端，也能直连 MinIO、Cloudflare R2、阿里云 OSS 等 S3 兼容存储（浏览器内 SigV4 签名，无需 SDK）。
- **AI 就绪**：内置语言模型工具，Copilot Chat 等助手可直接列出 Bucket 与文件、上传、读取、获取地址和删除文件。

## 快速开始

1. 在 VS Code 扩展市场安装 **Jinghong Cube OSS**（`Shy.cube-oss`）。
2. 打开「立方存储」视图，点击**添加后端**：Cube 后端填写名称与后端地址并设置 API Key；S3 后端按提示填写端点、区域与访问密钥。
3. 刷新后即可看到 Bucket 列表。

> 文件链接使用公开地址；API Key 与 S3 凭证保存在 SecretStorage，不会写入设置文件。

## 功能

- **文件浏览**：树形浏览 Bucket、文件夹与文件，支持设置默认后端、默认 Bucket 与 CDN 地址。
- **文件操作**：上传（支持拖拽、WebP 转换、UUID 命名）、新建文件夹、下载、重命名、删除、复制文件地址与相对路径、在光标处插入引用；拖入上传、拖出下载，图片悬浮预览。
- **在线编辑与对比**：直接编辑 OSS 文件并保存，保存前可通过「与远端对比」查看未保存的更改。
- **代码引用**：识别 `<API URL>/files/<bucket>/<key>`（配置 CDN 后的地址与 S3 后端同样识别），提供补全、跳转、悬停与无效引用诊断；自定义正则见 `cube-oss.references.patterns`。

## S3 兼容后端

“添加后端”选择 **S3 兼容**类型，即可在浏览器中直连 S3 API：

- **endpoint 即后端 URL**（path-style 访问），需填写 region（常用 `us-east-1`）。
- 凭证存入 **SecretStorage**，不写入设置文件。
- 需在 bucket 上配置 **CORS**，允许来自编辑器所在页面的跨域请求。
- 文件 URL 为未签名的公开地址 `${endpoint}/${bucket}/${key}`，请确保读取策略与用途匹配。

## 关于 Cube

**Cube（精弘存储立方）** 是精弘的对象存储服务，以 Bucket 与对象键（ObjectKey）组织文件，通过 `/files/:bucket/:key` 公开分发；本地目录与 S3 兼容存储共用一套抽象，并提供图片转 WebP、缩略图与限时直传凭证等能力。
[Cube-Go](https://github.com/zjutjh/Cube-Go) 用 Go + Gin 实现，单二进制部署，配置集中在 YAML：

- **统一存储抽象**：本地目录与 S3 兼容存储共用同一套接口，Bucket 的底层存储可随时切换，业务代码无需改动。
- **多 S3 连接**：可配置多个 S3 端点，适配 MinIO、Cloudflare R2、阿里云 OSS 等。
- **图片处理**：上传可选转 WebP，自动生成带缓存的缩略图（限制长边、去 alpha 白底）。
- **安全直传**：管理接口用 adminKey 鉴权；前端直传使用 5 分钟有效的 JWT，凭证限定 bucket、路径与文件名，密钥不暴露给浏览器。
- **健壮性**：对象键规范化防路径穿越、本地存储锁定根目录、上传大小限制、条件请求防并发覆盖。

## 配置

| 设置                           | 默认值                                 | 说明                                                              |
| ------------------------------ | -------------------------------------- | ----------------------------------------------------------------- |
| `cube-oss.backend.entries`     | `{}`                                   | 后端列表（显示名称与 API 地址）                                   |
| `cube-oss.backend.cdn`         | `{}`                                   | 各后端的 CDN 地址（后端 URL → CDN 地址）                          |
| `cube-oss.backend.types`       | `{}`                                   | 各后端的类型（URL → `cube`/`s3`），缺省为 `cube`                  |
| `cube-oss.backend.regions`     | `{}`                                   | S3 兼容后端的 SigV4 签名区域（URL → region）                      |
| `cube-oss.default.backend`     | `""`                                   | 默认后端，留空使用第一个                                          |
| `cube-oss.default.bucket`      | `""`                                   | 默认 Bucket 名                                                    |
| `cube-oss.download.directory`  | `""`                                   | 默认下载目录                                                      |
| `cube-oss.webp.convert`        | `true`                                 | 上传时将白名单内的图片转换为 WebP                                 |
| `cube-oss.webp.extensions`     | `.jpg/.jpeg/.png/.gif/.tif/.tiff/.bmp` | 允许转换的图片扩展名                                              |
| `cube-oss.filename.uuid`       | `false`                                | 上传时将文件重命名为 UUID                                         |
| `cube-oss.references.patterns` | `[]`                                   | 额外的文件引用正则，需含 `(?<bucket>...)` 与 `(?<key>...)` 命名组 |
| `cube-oss.insert.format`       | `relativePath`                         | “在光标处插入”的内容：相对路径、文件 URL 或自定义模板             |
| `cube-oss.insert.template`     | `<NuxtImg src="{bucket}/{key}" />`     | 插入格式为“自定义”时使用的模板                                    |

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
