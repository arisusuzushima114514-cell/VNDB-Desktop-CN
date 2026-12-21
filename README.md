# VNDB 视觉小说典藏馆（VNDB Desktop CN）

<p align="center">
  <img src="service-v5/public/brand-icon.png" alt="VNDB Desktop CN" width="96" height="96" />
</p>

一个面向中文玩家的 **VNDB（The Visual Novel Database）** 本地客户端与个人视觉小说典藏工具。  
采用 **零依赖 Node.js 本地服务 + 现代双主题 Web UI + 轻量 WPF / WebView2 桌面壳** 架构，兼顾离线瞬时检索、高颜值海报墙排版、浏览器式多标签页与本地私人档案安全管理。

---

## 核心特性

- **浏览器式顶部多标签页**：支持像 Chrome / Edge 一样在顶部同时打开多个标签页（如一边开着「游玩档案」对照，一边在「作品发现 / 排行榜 / 作品详情」翻找下一部想玩的游戏），每个标签页独立保留滚动位置、筛选条件与前进/后退历史，跨标签修改评分/收藏自动静默同步。
- **双引擎作品检索（60,000+ 动态离线目录 + VNDB 实时接口）**：
  - 本地离线目录毫秒级检索、排行与玩法筛选，无网也能翻榜和管档案；
  - GitHub Actions 每月自动从 VNDB 官方数据库转储生成最新离线目录快照并发布到 `catalog-latest` Release，应用内「设置与备份 → 偏好设置」支持一键检查、SHA-256 校验与**免重启热更新**；
  - 一键切换 VNDB 官方 Kana API 实时库，支持语言、平台、评分、票数、年份与标签编号精筛；
  - 海报墙与列表视图均直接展示 **VNDB 评分与票数**，高分神作与冷门条目一目了然。
- **沉浸式作品详情与阅读辅助**：
  - 封面氛围光横幅、VNDB / Bangumi / 个人评分三卡并列、个人游玩笔记直出；
  - 原生 BBCode 渲染与**可点击展开的剧透遮罩**（未展开剧透绝不外发翻译）；
  - 后台异步简介翻译队列，支持**外部 AI 翻译接入**（左侧栏独立「AI 翻译接入」专页：兼容 OpenAI 协议 / DeepSeek / 硅基流动 / 通义千问 / 智谱 / Kimi / OpenRouter / 本地 Ollama / Anthropic Claude / Google Gemini / DeepL，未接入或失败时自动无缝回退内置原生翻译）；
  - 分级标签过滤、截图全屏灯箱与成人向图片安全模糊开关。
- **高可靠图片代理与本地持久缓存**：
  - 后端内置白名单图片代理（仅限 `t.vndb.org` / `s2.vndb.org`），自动检测 Windows 系统代理 / 环境变量代理 / 常见本地代理端口并与直连智能切换；
  - 并发控流、相同 URL 去重、指数退避重试与本地磁盘缓存，离线无图时优雅展示定制 SVG 封面。
- **个人游玩档案、收藏夹、VNDB 官网同步与本地推荐引擎**：
  - 游玩档案支持列表 / 九宫格海报墙双视图、0–10 精细评分、通关日期、攻略路线、长评语、评分分布柱状图、JSON / Excel 兼容 CSV 导出与 JSON 导入；
  - 左侧导航栏独立「VNDB 官网同步」专页：免 Token 按用户名/uID 一键预览并导入 VNDB 官网公开已玩/评分/想玩列表（自动备份、不覆盖本地笔记）；绑定个人 API Token（仅存本机）后可拉取私密列表，并在打分时自由勾选是否同步评分与评语回 VNDB 官网；
  - 左侧导航栏独立「Galgame B50 成绩图生成器」：致敬舞萌 maimai DX PRiSM 彩虹拱门版式，以 100% 客观 VNDB 官方分计算 B35 历史 + B15 近一年总 Rating 与 12 档评分框（支持本地档案与任意 VNDB 用户名双数据源、3 套皮肤 + 自定义壁纸头像 + 成人封面安全模糊，一键导出高清 PNG 或复制剪贴板）；
  - 内置「QQ 机器人接入（OneBot v11）」：零依赖通过原生 WebSocket 对接 NapCatQQ / LLOneBot 小号，群聊/私聊发送 `/gal b50` 自动读取绑定的 VNDB 账号或私聊 Token 并离屏渲染回传高清 B50 成绩图（内置群聊 Token 防泄漏拦截与本地指令模拟器）；
  - 收藏夹支持备注管理、列表/海报双视图及 JSON 导入导出；
  - 纯本地数学 **Rocchio + IDF + 余弦相似度 + MMR 多样性重排** 推荐引擎，可视化展示个人正向偏好与避雷特征；
  - 内置带 SHA-256 校验与崩溃自动回滚日志的**整套档案备份与旧版迁移**机制。
- **应用版本自动检测推送与免重启一键热更新**：
  - 启动时后台静默检测 GitHub Releases 新版本（走 `/releases/latest/download/app-manifest.json`，零 API 限额），发现新版本后在界面顶部自动推送提醒与更新要点；
  - 日常前后端功能更新走 ~150 KB 增量热更新包（SHA-256 整体与逐文件双重校验、严格路径白名单，绝不触碰 `user-data/` 与 `VNDB-WPF.exe`），点击「立即热更新」自动同端口热重启服务并刷新界面，不丢登录态、不触发 Windows SmartScreen。
- **原生 Windows 桌面体验**：
  - 系统托盘常驻、可选「缩小或关闭时最小化到后台托盘」、单实例防多开唤醒、Windows 深浅色标题栏自适应，以及 Job Object 保证退出时后台服务零残留。

---

## 架构一览

```mermaid
flowchart LR
    UI["现代双主题多标签前端\n(service-v5/public)"]
    Host["WPF + WebView2 桌面壳\n(desktop-src/VndbDesktopHost.cs)"]
    Bridge["私有 IPC 桥接\n(service-v5/bridge.cjs)"]
    Server["零依赖 Node.js 服务\n(service-v5/server.js)"]
    Local["本地离线目录 & 个人档案\n(catalog.jsonl / user-data)"]
    Media["图片代理与磁盘缓存\n(src/media-proxy.mjs)"]
    Remote["VNDB Kana API / Bangumi / 翻译"]

    Host --> UI
    Host -- "stdin/stdout + Job Object" --> Bridge
    Bridge -- "IPC 握手 + 随机口令" --> Server
    UI -- "HttpOnly Cookie 会话" --> Server
    Server --> Local
    Server --> Media
    Media --> Remote
    Server --> Remote
```

---

## 快速开始

### 方式一：直接下载开箱即用包（推荐，无需配置环境）

1. 前往本仓库右侧的 **[Releases 发布页](https://github.com/arisusuzushima114514-cell/VNDB-Desktop-CN/releases)**，下载最新版本的 `VNDB-Desktop-CN-v*-win-x64.zip`。
2. 解压到任意可写目录（如 `D:\VNDB-Desktop-CN`），双击 **`VNDB-WPF.exe`** 即可直接使用（已内置 Node.js 与 61,000+ 本地离线目录）。
3. 如需桌面图标，双击目录内的 **`创建桌面快捷方式.cmd`** 即可一键生成。

> 每次推送 `v*` 版本标签（如 `v1.0.0`）或在 GitHub Actions 手动运行 `Build & Release Windows Portable`，都会自动完成测试、编译与打包并发布到 Releases。

### 方式二：源码本地浏览器模式（零编译，跨平台）

确保已安装 **Node.js 20+**，在项目根目录执行：

```bash
# Windows 可直接双击 start-web.cmd，或终端运行：
node service-v5/server.js
```

浏览器打开 `http://127.0.0.1:8787/` 即可使用（个人数据自动保存在同级目录，无需任何 `npm install`）。

> 源码仓库本身为保持轻量仅附带 30 条精简开发样本 `catalog-sample.jsonl`；启动后可在界面「设置与备份 → 偏好设置」中点击 **下载并热更新快照** 一键拉取 60,000+ 完整离线目录。

### 方式三：从源码自行编译 Windows 桌面端（WPF + WebView2）

需要 Windows 10/11 x64（系统自带 .NET Framework 4.8 与 Edge WebView2 Runtime）：

1. 从 NuGet 获取 [Microsoft.Web.WebView2](https://www.nuget.org/packages/Microsoft.Web.WebView2)，将其中的以下 3 个文件放到项目根目录：
   - `Microsoft.Web.WebView2.Core.dll`（`lib/net462/`）
   - `Microsoft.Web.WebView2.Wpf.dll`（`lib/net462/`）
   - `WebView2Loader.dll`（`runtimes/win-x64/native/`）
2. 运行一键构建脚本：

```powershell
# 编译 VNDB-WPF.exe
.\build.ps1

# 编译并同时在桌面创建快捷方式
.\build.ps1 -CreateShortcut
```

> **关于 Windows SmartScreen 提示**：本机自编译的 `.exe` 未包含商业数字签名证书，首次双击时 Windows 可能弹出「Windows 已保护你的电脑」，点击「更多信息 → 仍要运行」放行一次即可。后续若仅修改 `service-v5/` 下的前端或后端文件，无需重新编译 `VNDB-WPF.exe`。

---

## 常用快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `Ctrl + K` | 聚焦顶部全局搜索框 |
| `Ctrl + T` | 在顶部新建标签页 |
| `Ctrl + W` | 关闭当前标签页 |
| `Ctrl + Tab` / `Ctrl + Shift + Tab` | 切换下一个 / 上一个标签页 |
| `Ctrl + 1` ~ `Ctrl + 9` | 快速跳转至指定序号标签页 |
| `Ctrl + 左键` / `鼠标中键` | 在新标签页 / 后台新标签页打开作品或导航 |
| `Alt + ←` / `Alt + →` | 当前标签页后退 / 前进 |
| `F5` | 刷新当前标签页 |

---

## 测试与验证

项目自带零依赖自动化回归测试（涵盖档案校验、限速退避、MMR 多样性推荐、桌面桥接鉴权、静态资源、收藏导入去重、图片代理 SSRF 防护与优雅退出）：

```bash
node tests/smoke.mjs
```

---

## 目录结构

```text
├── desktop-src/            # Windows WPF + WebView2 原生宿主源码与原创图标
├── service-v5/
│   ├── bridge.cjs          # 桌面端进程守护与握手桥接
│   ├── server.js           # 零依赖 Node.js HTTP / API 服务
│   ├── src/                # 目录检索、图片代理、本地推荐、翻译调度、原子迁移等模块
│   ├── public/             # 现代深/浅双主题与多标签页前端
│   ├── data/               # 精简样本、标签词表、别名表与评分快照（完整 catalog.jsonl 由 catalog-latest Release 动态下发）
│   └── tools/              # 热门标签快照
├── tools/                  # VNDB 官方数据库转储 -> 离线目录快照构建脚本
├── tests/                  # 自动化回归测试
├── build.ps1               # Windows 桌面端一键编译脚本
└── start-web.cmd           # 本地 Web 模式一键启动脚本
```

---

## 数据许可与免责声明

- 本项目代码基于 **MIT License** 开源。
- 视觉小说资料数据来源于 [VNDB (vndb.org)](https://vndb.org/)，遵循 [VNDB 数据许可](https://vndb.org/d17)（仅供非商业用途）；部分外部评分参考 [Bangumi 番组计划](https://bgm.tv/)。
- 个人游玩档案、收藏夹与桌面偏好均严格保存在本地 `user-data/`（已在 `.gitignore` 中排除），不会上传至任何第三方服务器。
