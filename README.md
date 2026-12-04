# Ago browser

[![Check](https://github.com/zkldwxz/ago-browser/actions/workflows/check.yml/badge.svg)](https://github.com/zkldwxz/ago-browser/actions/workflows/check.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

让多个 MCP 智能体和你一起在日常使用的 Chrome、Edge 或 Chromium 里工作。

Ago browser 是一个独立的 Chrome 扩展加本机 MCP 服务。它把智能体的工作放进**有名字的标签组**：智能体 A 在「调研」组里翻资料，智能体 B 在「核对」组里复查，你自己的标签页不受影响。你在 Chrome 里看到的就是它们正在操作的那一页，随时可以接手。

```text
MCP 客户端 → ago-browser-mcp → 本机宿主 → Chromium 扩展 → 命名标签组
```

## 它解决什么

- **一个浏览器，多方共用。** 不需要为每个智能体单独启动 headless Chrome，也不需要切换 Profile。每个参与者按名字选择自己的标签组，标签组就在你正在用的窗口里。
- **名字就是工作区。** 名字用来选择在哪个标签组里工作。相同名字的调用落在同一个组，所以想各自独立工作的智能体应该取不同的名字；想在同一个组里协作，就共用一个名字。
- **点击有可见反馈。** 智能体点击按钮或链接时，页面上的点击位置会短暂显示一个圆点和所属组名，然后自动消失。你能看见是谁点了哪里。
- **人始终在场。** 智能体只能读取、点击、填写你已经授权的页面。分享一个标签页、授权一个页面，都是你在扩展弹窗里的显式操作。

## 安装

在 [GitHub Actions](https://github.com/zkldwxz/ago-browser/actions/workflows/check.yml) 选择成功的运行，在 **Artifacts** 下载与你机器匹配的包。解开下载文件及其中的 ZIP，将程序和 `extension` 目录放在固定位置。Linux 和 macOS 包也包含原生宿主所需的 Python 脚本和工具定义。

| 系统 | 构建目标 | 本机依赖 |
| --- | --- | --- |
| Linux | x86_64、ARM64，glibc 2.28+ | Python 3.10+ |
| macOS | Intel、Apple Silicon，13+ | Python 3.10+ |
| Windows | x64 | 包内 `.exe` 同时提供 MCP 服务和原生宿主 |

1. 在 Chrome 或 Chromium 打开 `chrome://extensions`，在 Edge 打开 `edge://extensions`。开启开发者模式，加载包内的 `extension` 文件夹。复制浏览器显示的扩展 ID。
2. 在解压目录运行对应的登记命令，将 `EXTENSION_ID` 替换为刚复制的值。示例登记 Edge；Chrome 使用 `chrome`，Chromium 使用 `chromium`。如果使用多个浏览器，可按各自的 ID 分别登记。
3. 在扩展管理页重新加载 Ago browser。将 MCP 客户端的 stdio `command` 指向包中 `ago-browser-mcp`（Windows 为 `ago-browser-mcp.exe`）的绝对路径，`args` 填 `[]`。

**Linux / macOS**

```sh
python3 bridge.py install EXTENSION_ID --browser edge
chmod +x ./ago-browser-mcp
```

**Windows PowerShell**

```powershell
.\ago-browser-mcp.exe install EXTENSION_ID edge
```

Linux 使用 `$XDG_CONFIG_HOME` 或 `~/.config` 下对应浏览器的 `NativeMessagingHosts`；macOS 使用 `~/Library/Application Support` 下对应浏览器的目录。Windows 写入当前用户的原生宿主注册表项和 `%LOCALAPPDATA%\Ago browser` 中的清单。移动程序或扩展目录后，请重新登记。

Linux 和 macOS 也可直接使用源码中的 `python3 /绝对路径/bridge.py mcp`。其他 Chromium 衍生浏览器需要支持 MV3、标签组和 Native Messaging，并使用该浏览器规定的宿主登记位置。

## 使用

### 选择工作区

支持 `name` 的工具省略该参数时使用默认值 `ago lite`，在 Chrome 中显示为 `Ago Lite`。自定义标签组直接显示所选名字，颜色由名字决定。

- 想让多个智能体**各自独立**工作：给每个智能体不同的名字，例如 `调研`、`核对`。
- 想让多个智能体**在同一组里**协作：让它们使用相同的名字。
- 名字只是工作区选择，不提供身份隔离或权限隔离。同一台机器上的任何 MCP 客户端都可以使用任何名字。

### 常用流程

```text
# 在名为「调研」的组里新建一个标签页
browser_create({"name": "调研", "url": "https://example.com"})

# 在同一组里再打开一个地址；active:false 表示在后台打开，不抢走你正在看的标签
browser_open({"name": "调研", "url": "https://www.iana.org/domains/reserved", "active": false})

# 列出所有受管理的组及其标签页，从中拿到 tabId
browser_list({})

# 读取某个标签页的可见文本（需要先在弹窗里授权该页）
browser_read({"name": "调研", "tabId": 123})

# 点击一个按钮；页面上会短暂显示点击位置和组名
browser_click({"name": "调研", "tabId": 123, "selector": "#submit"})

# 工作完成后把组交还给人：标签页保持打开，扩展不再管理它
browser_release({"name": "调研"})
```

`create` 要求名字未被占用，已存在时会返回错误。`reuse` 选中并聚焦已有的同名组。`open` 和 `create` 默认把新标签页切到前台；传 `"active": false` 可以在后台打开，适合你正在前台做别的事情时。

### 工具一览

| 工具 | 必填 | 可选 | 作用 |
| --- | --- | --- | --- |
| `browser_create` | — | `name` `url` `active` | 新建命名标签组，可在指定地址打开首个标签页 |
| `browser_reuse` | — | `name` | 聚焦已有的同名组 |
| `browser_open` | `url` | `name` `active` | 在已有组里打开一个地址 |
| `browser_focus` | `tabId` | `name` | 聚焦组内的某个标签页 |
| `browser_list` | — | — | 列出受管理的组及其标签页 |
| `browser_take` | — | `name` `tabId` | 把你在弹窗里分享的标签页移入命名组 |
| `browser_release` | — | `name` | 停止管理该组，标签页保持打开 |
| `browser_read` | `tabId` | `name` | 读取页面可见文本，默认最多 20000 字符 |
| `browser_click` | `tabId` `selector` | `name` | 点击可见的按钮或链接 |
| `browser_fill` | `tabId` `selector` `text` | `name` | 在普通文本框里填入内容 |
| `browser_element` | `tabId` `selector` | `name` | 返回元素的位置、尺寸和常用计算样式 |
| `browser_performance` | `tabId` | `name` | 返回文档加载、导航和绘制时间 |
| `browser_resources` | `tabId` | `name` | 返回最近 100 个资源的来源、类型、耗时和传输字节数 |

所有带 `name` 的工具中 `name` 均为可选，省略时为 `ago lite`。

### 人在回路：弹窗里的三个操作

点击 Chrome 工具栏的扩展图标打开弹窗。弹窗里有一个组名输入框（留空即 `ago lite`），以及三个按钮：

| 按钮 | 作用 | 有效期 |
| --- | --- | --- |
| **Share current tab** | 把当前标签页分享出来，供一次 `take` 命令认领。`take` 的名字必须与分享时填的组名一致 | 2 分钟，单次使用 |
| **Allow page access** | 允许智能体在这个页面上执行 `read`、`click`、`fill` 及页面检查工具 | 10 分钟，仅限已受管理组内的标签页 |
| **Release group** | 停止管理该名字的组。不关闭、不拆分任何标签页 | 立即 |

没有授权时，页面工具会返回错误而不是静默失败。

## 工作方式与边界

- **命令按序执行，不是并行。** 来自不同 MCP 客户端的命令经过同一个本机宿主排队，扩展也用单一队列逐个处理。Ago browser 提供的是「在同一个 Chrome 里协作」，不是并行执行多个 Chrome 的加速方案。
- **页面操作范围是刻意收窄的。** 只能点击 `<button>`、`<a>`、`input[type=button]` 或带 `role=button` / `role=link` 的元素；只能填写文本类 `<input>`、`<textarea>` 和 `contenteditable`。不会填写密码、支付、验证码等敏感字段，不会执行任意脚本。
- **只处理普通 http(s) 页面。** `chrome://`、扩展页、文件页等不在工作范围内。扩展不会在隐身窗口中运行。
- **一个系统用户同时连接一个浏览器配置。** 同一用户下同时运行的多个 Chrome 配置文件只有一个能连接到宿主。
- **macOS 上已登记 Chrome 且 Chrome 未运行时**，`create`、`reuse`、`take` 会在已登记宿主的前提下尝试启动 Google Chrome 并重试连接；其他平台和浏览器请先启动已启用扩展的浏览器。
- **重命名组会让它脱离管理。** 如果你在 Chrome 里手动改了标签组标题，扩展会把它视为不再受管理，不会悄悄重新接管。

## 开发与验证

### Rust MCP 服务

`ago-browser-mcp` 使用 `rmcp` 提供 13 个工具。Linux 和 macOS 通过 Unix socket 连接 Python 原生宿主。Windows 使用本地命名管道，由浏览器启动同一份 `.exe` 作为宿主。GitHub 的运行器全部使用 Ubuntu，在 Linux 上执行测试并为三个系统打包。跨平台编译与目标系统上的浏览器实测是两种验证，详见各工作流步骤。

```sh
ruff check bridge.py test_bridge.py      # Python 静态检查
python3 -m unittest -v                   # 桥接层与 MCP 协议测试
npm --prefix extension run check         # 扩展脚本语法检查
npm --prefix extension test              # 扩展逻辑单元测试
node --test inspect.test.mjs             # 页面检查函数测试
node smoke.mjs                           # 在临时 Chrome 配置里跑完整链路
node smoke.mjs --fixture-access          # 额外验证授权后的 read / click
```

`smoke.mjs` 会启动一个无头 Chrome，在临时配置里加载扩展、登记临时宿主，经由真实的 MCP 与原生消息调用本机测试页，结束后清理临时文件。可用 `CHROME_EXECUTABLE` 环境变量指定 Chrome 可执行文件路径。

需要 `ruff`：`python3 -m pip install ruff`。

## 许可证

[MIT](LICENSE)
