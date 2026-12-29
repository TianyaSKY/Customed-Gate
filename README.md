# Customed Gate

> 为 omp 与 Pi Coding Agent 提供自定义 LLM 服务商（中转站）管理的独立双宿主插件。

[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Tests](https://img.shields.io/badge/tests-45%20passing-brightgreen.svg)](#测试)
[![omp](https://img.shields.io/badge/omp-19.8.15-111827.svg)](https://github.com/can1357/oh-my-pi)
[![Pi](https://img.shields.io/badge/Pi-1.8.0-111827.svg)](https://github.com/earendil-works/pi)

Customed Gate 通过原生 `/login`、`/gate` 和 `/model` 工作：不修改宿主源码，不写宿主的 `models.yml` / `models.json`，也不需要重启会话。两端共用一套核心逻辑，分别适配 omp 与 Pi 的扩展加载、登录回调、凭据访问、模型注册和终端 UI。

## 演示视频

视频使用受控本地模拟中转（`127.0.0.1:18080`）与占位密钥录制，不包含任何真实凭据。

### 功能与架构说明

![Customed Gate 功能与架构说明](docs/media/overview.gif)

[观看 MP4](docs/media/overview.mp4)

### omp 19.8.15 实操演示

添加服务商（密钥遮蔽）→ 自动获取模型 → 模型搜索与启停 → 测试连接确认 → 原生 `/model` 对话。

![omp 演示](docs/media/demo-omp.gif)

[观看 MP4](docs/media/demo-omp.mp4)

### Pi 1.8.0 实操演示

添加服务商（密钥遮蔽）→ 自动获取模型 → 模型管理 → 测试连接确认 → 原生 `/model`（Ctrl+L）选择并对话。

![Pi 演示](docs/media/demo-pi.gif)

[观看 MP4](docs/media/demo-pi.mp4)

## 功能特性

- **原生入口**：`/login` 列表项 `Customed Gate · 自定义服务商`，以及直达命令 `/login customed-gate`。
- **统一管理界面**：`/gate`、`/gate add`、`/gate edit`、`/gate delete`、`/gate models`、`/gate update`、`/gate update all`。
- **原生模型选择**：服务商与启用模型注册到宿主运行时，通过原生 `/model` 选择后即可对话。
- **四种协议**：OpenAI Chat Completions、OpenAI Responses、Anthropic Messages、Google Generative AI（Gemini）。
- **模型管理**：搜索过滤、单项/批量启用禁用、手动添加与合并、参数覆盖、已知模型参数自动填充、未知模型保守默认值。
- **可控同步**：登录后不自动同步；手动更新时处理新增/移除，保留手动模型、手动参数与禁用状态；失败、空列表、分页不完整时保留旧数据。
- **连接测试**：明确显示目标与费用提示，仅发送最小测试请求，不包含当前会话内容，不切换当前模型。
- **安全与隔离**：
  - API Key 与敏感请求头值输入/展示遮蔽，最多显示末四位；短密钥不完整显示。
  - 凭据写入各宿主原生凭据存储，两端状态、模型缓存与凭据完全隔离。
  - 缺凭据或写入失败时 fail-closed，不回退明文或借用另一端凭据。
  - 默认 HTTPS；仅 `localhost` / `127.0.0.1` / `[::1]` 回环 HTTP 免确认；外部 HTTP 需二次确认；跨来源重定向不转发凭据。
- **双宿主实测**：支持 omp 19.8.15 与 Pi 1.8.0，包含本地安装、卸载、重载、`/login`、管理界面与双端共存隔离验证。

## 项目结构

```text
src/
  core/                  共享核心：服务层、协议、同步、参数、存储、URL 安全、终端 UI
  adapters/
    omp/index.ts         omp 适配器：provider / command / login / 全屏 overlay / authStorage
    pi/index.ts          Pi 适配器：provider / command / login / overlay / runtime credentials
test/                    共享核心与 UI 控制器自动化测试（45 项）
docs/
  verification.md        双宿主安装、验收与差异记录
  media/                 README 演示 GIF 与 MP4
```

核心职责边界：

- 共享核心负责服务商管理、协议请求、同步规则、参数合并、安全校验与界面渲染。
- 适配器只处理宿主相关桥接：扩展加载、登录回调、凭据读写、模型注册/刷新与终端控件。

## 环境与安装

需要宿主及 Node.js 运行时。本次验收使用：

- Node.js `v24.21.0`
- omp `19.8.15`（`/home/tianya/.local/bin/omp`）
- Pi Coding Agent `1.8.0`（`/home/tianya/.local/bin/pi`）

> 如果本机同时安装了多个 Pi，请先确认 `pi --version` 为 `1.8.0` 再执行安装命令。本机另有一个 nvm 路径下的 Pi `1.4.0`，不属于本次验证目标。

### 从 GitHub 直接安装（无需手动 git clone）

宿主会自动从 GitHub 下载并缓存代码到自己的插件目录，不需要手动执行 `git clone`。

#### omp

```bash
omp plugin install git:github.com/TianyaSKY/Customed-Gate
omp plugin list          # 应显示 customed-gate@0.1.0
omp plugin uninstall customed-gate
```

#### Pi

```bash
pi install git:github.com/TianyaSKY/Customed-Gate
pi list                  # 应包含 git:github.com/TianyaSKY/Customed-Gate
pi remove git:github.com/TianyaSKY/Customed-Gate
```

### 本地路径安装（开发 / 离线）

如果代码已经在本地目录：

```bash
# omp
omp plugin install /path/to/Customed-Gate
omp plugin uninstall customed-gate

# Pi
pi install /path/to/Customed-Gate
pi remove /path/to/Customed-Gate
```

### 单次试用（不安装）

```bash
# omp
omp -e /path/to/Customed-Gate/src/adapters/omp/index.ts

# Pi
pi -e /path/to/Customed-Gate
```

说明：`package.json` 同时声明 `pi.extensions` 与 `omp.extensions`，但两端独立安装：安装到一端不会自动安装到另一端；每个宿主只加载自身适配器，不会重复注册命令或登录项。

## 使用说明

### 登录与添加服务商

1. 会话中运行 `/login`，选择 `Customed Gate · 自定义服务商`；或直接使用 `/login customed-gate`。
2. 也可使用 `/gate` 后按 `A` / `Enter`，或直接 `/gate add`。
3. 填写服务商名称、API 协议、Base URL、API Key（遮蔽输入），可选配置自定义请求头（值遮蔽输入）。
4. 自动模式会获取模型列表并保存；如果列表接口返回 404/405，可明确确认切换为手动模式（标记「对话未验证」），稍后手动添加模型。
5. 外部明文 HTTP 会在发送凭据前显示目标与风险并要求二次确认；拒绝不会发送请求或保存配置。
6. 取消登录/添加不会留下配置或凭据。

### `/gate` 管理界面

| 按键 | 作用 |
| --- | --- |
| `↑` / `↓` | 选择服务商或操作项 |
| `←` / `→` | 左右栏切换、协议切换、按钮切换 |
| `Tab` / `Shift+Tab` | 切换焦点区域 |
| `Enter` | 进入操作 / 展开结果 / 打开确认 |
| `Esc` | 取消或返回；服务商列表再按 `Esc` 关闭 |
| `A` | 添加服务商 |
| `M` | 管理模型 |
| `U` | 更新当前服务商模型列表 |
| `Shift+U` | 更新全部模型 |
| `E` | 修改服务商 |
| `T` | 测试连接 |
| `D` | 删除服务商 |

- 在文本输入框中，快捷键字母作为普通字符输入，不会误触发操作。
- 宽终端显示左右双栏；窄终端自动切换单栏布局，仍可用键盘完成全部操作。
- 删除正在使用的服务商会被阻止；移除/禁用当前会话模型时会给出明确提示，不自动切换模型或重发对话。

### 模型管理与参数

- 已知模型自动填充上下文窗口、最大输出、图片/推理能力与参考价格，可手动覆盖。
- 未知模型使用保守默认值，价格显示为「未知」而非免费。
- 支持 300+ 模型的搜索、单项切换、全部启用/禁用；重新打开原生 `/model` 即可看到变化。
- 手动添加同名模型自动合并为一条记录，并保留手动参数与禁用状态；远端下架手动模型不会删除它。
- 拒绝负价格、最大输出大于上下文窗口等无效输入。

## 数据存储与安全

默认位置（实际以各宿主 agent 目录为准）：

| 宿主 | 状态文件 | 凭据存储 |
| --- | --- | --- |
| omp | `~/.omp/agent/customed-gate/omp/state.json` | omp 原生 `agent.db` 的 `auth_credentials` 表 |
| Pi | `~/.pi/agent/customed-gate/pi/state.json` | Pi 原生 `auth.json`（请求头值保存在同一凭据记录的 `env` 字段） |

- 状态文件权限 `0600`，仅保存非敏感元数据：名称、Base URL、协议、请求头名称与槽位、模型列表与参数。
- 不写入 omp `models.yml` 或 Pi `models.json`。
- 不共享凭据库；状态文件带宿主标识，复制到另一端会被拒绝读取而非导入。
- 展示层遮蔽密钥与请求头值，最多末四位；短密钥不完整显示。
- 重定向：同源可跟随，跨来源直接拒绝，凭据不转发到其他来源。
- 不宣称宿主提供静态加密，仅使用宿主原生凭据机制。

宿主侧已知差异（omp 启动指纹探测、Anthropic 双认证头、软删除历史行、Pi 登录后默认模型提示横幅等）详见 [docs/verification.md](docs/verification.md)。

## 测试

```bash
node --test test/*.test.ts
# 或
npm test
```

当前 45 项自动化测试全部通过，覆盖：

- 已知/未知模型参数、校验与覆盖合并
- 同步规则（新增、移除、去重、手动保留）
- Base URL 校验、HTTP 风险判定、版本段与宿主 URL 规范化
- 四种协议模型列表/测试连接/错误分类/重定向保护
- 服务层增删改查、回滚、缺凭据 fail-closed、更新全部
- 300 模型搜索与批量操作、窄终端、输入遮蔽、登录流程等 UI 控制器行为

真实宿主安装与 AC-01 至 AC-21 分端验收结果见 [docs/verification.md](docs/verification.md)。

## 许可证

[MIT](LICENSE) © 2026 TianyaSKY
