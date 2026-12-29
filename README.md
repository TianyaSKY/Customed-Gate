# Customed Gate

为 omp 与 Pi Coding Agent 提供自定义 LLM 服务商（中转站）管理的独立双宿主插件。通过原生 `/login`、`/gate` 和 `/model` 工作，不修改宿主源码或 `models.yml` / `models.json`，无需重启会话。

[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Tests](https://img.shields.io/badge/tests-node%20--test-blue.svg)](#开发与测试)

## 介绍

- **原生入口**：`/login` 列表项与 `/login customed-gate`，管理界面 `/gate`，模型通过原生 `/model` 选择。
- **四种协议**：OpenAI Chat Completions、OpenAI Responses、Anthropic Messages、Google Generative AI。
- **模型管理**：搜索、批量启停、手动添加/合并、参数覆盖、已知模型自动填充、连接测试。
- **可控同步**：不自动同步；手动更新保留禁用状态、手动参数与手动模型；失败或列表不完整时保留旧数据。
- **安全隔离**：密钥与请求头遮蔽输入；使用宿主原生凭据存储；两端状态与凭据完全隔离；缺凭据 fail-closed；外部明文 HTTP 二次确认；跨来源重定向阻断。
- **实测宿主**：omp `19.8.15`、Pi `1.8.0`。

![架构图](docs/images/architecture.png)

*架构：共享核心统一处理协议、同步、安全与界面；omp 与 Pi 适配器独立接入原生凭据和运行时，状态与凭据完全隔离。*

## 演示视频

使用本地模拟中转与占位密钥录制，不含真实凭据。

| 内容 | 视频 |
| --- | --- |
| 功能与架构说明 | [GIF](docs/media/overview.gif) · [MP4](docs/media/overview.mp4) |
| omp 实操（添加、模型管理、测试连接、对话） | [GIF](docs/media/demo-omp.gif) · [MP4](docs/media/demo-omp.mp4) |
| Pi 实操（添加、模型管理、测试连接、对话） | [GIF](docs/media/demo-pi.gif) · [MP4](docs/media/demo-pi.mp4) |

## 界面说明

![服务商管理界面](docs/images/gate-home.png)

*服务商管理：API Key 仅显示末四位，展示启用模型数量，以及管理模型、更新、修改、测试连接和删除入口。*

![模型管理界面](docs/images/models.png)

*模型管理：支持搜索、单项/批量启停与参数编辑；禁用操作立即生效，其他服务商不受影响。*

![测试连接确认](docs/images/test-connection.png)

*测试连接：发送前明确显示目标模型与费用提示；取消不会发送任何请求，测试不会切换当前会话模型。*

![原生模型对话](docs/images/native-chat.png)

*原生对话：通过宿主原生 `/model` 选择模型后即可对话，请求使用已保存的 API Key 与自定义请求头。*

## 快速安装

从 GitHub 直接安装，宿主会自动下载并缓存，无需手动 `git clone`：

```bash
# omp
omp plugin install git:github.com/TianyaSKY/Customed-Gate

# Pi
pi install git:github.com/TianyaSKY/Customed-Gate
```

卸载：

```bash
omp plugin uninstall customed-gate
pi remove git:github.com/TianyaSKY/Customed-Gate
```

> 两端独立安装，只需安装实际使用的一端。若本机有多个 Pi，请确认 `pi --version` 为 `1.8.0`。

## 手动安装

使用本地已有代码目录：

```bash
# omp
omp plugin install /path/to/Customed-Gate

# Pi
pi install /path/to/Customed-Gate
```

本地卸载与单次试用（不安装）：

```bash
# 卸载
omp plugin uninstall customed-gate
pi remove /path/to/Customed-Gate

# 单次加载
omp -e /path/to/Customed-Gate/src/adapters/omp/index.ts
pi -e /path/to/Customed-Gate
```

## 使用

1. 在会话中运行 `/login` 选择 `Customed Gate · 自定义服务商`，或直接 `/login customed-gate`。
2. 也可运行 `/gate` 后按 `A` / `Enter` 添加，或使用 `/gate add`。
3. 填写名称、协议、Base URL、API Key（遮蔽输入）及可选请求头，提交后自动获取模型。
4. 通过原生 `/model` 选择模型并对话。

模型参数按字段取值：手动设置优先，其次是服务商列表明确返回的参数，再按完整模型 ID 匹配当前宿主内置目录和插件已知模型。缺少可靠信息时使用保守默认值，未知价格不按免费展示。目录价格仅供参考，以服务商实际计费为准。已有服务商按 `U` 更新即可获取列表中的参数，不会覆盖手动设置。

`/gate` 常用按键：`A` 添加、`M` 管理模型、`U` 更新、`Shift+U` 更新全部、`E` 修改、`T` 测试连接、`D` 删除、`Enter` 确认、`Esc` 返回。完整子命令：`/gate add|edit|delete|models|update|update all`。

## 安全与存储

| 宿主 | 状态文件 | 凭据存储 |
| --- | --- | --- |
| omp | `~/.omp/agent/customed-gate/omp/state.json` | omp 原生 `agent.db` 的 `auth_credentials` 表 |
| Pi | `~/.pi/agent/customed-gate/pi/state.json` | Pi 原生 `auth.json` |

状态文件仅保存非敏感元数据，权限 `0600`；不写入 `models.yml` / `models.json`；不共享凭据库。宿主差异与完整验收记录见 [docs/verification.md](docs/verification.md)。

## 开发与测试

```bash
node --test test/*.test.ts
# 或
npm test
```

测试覆盖模型参数识别与校验、协议请求、同步规则、服务层回滚、凭据隔离、URL/重定向安全及 UI 控制器。真实宿主验收结果见 [docs/verification.md](docs/verification.md)。

## 许可证

[MIT](LICENSE) © 2026 TianyaSKY
