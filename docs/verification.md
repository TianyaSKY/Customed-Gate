# Customed Gate 双宿主安装与验收记录

记录日期：2026-12-29
需求基线：`REQUIREMENTS.md`（文档版本 1.1）

## 1. 实测环境与交付方式

| 项目 | omp | Pi Coding Agent |
| --- | --- | --- |
| 实测版本 | `omp/19.8.15` | `1.8.0` |
| 实测可执行文件 | `/home/tianya/.local/bin/omp` | `/home/tianya/.local/bin/pi` |
| Node.js | `v24.21.0` | `v24.21.0` |
| 同一发布包入口 | `package.json` → `omp.extensions` → `src/adapters/omp/index.ts` | `package.json` → `pi.extensions` → `src/adapters/pi/index.ts` |
| 本地安装命令 | `omp plugin install /home/tianya/tools/Customed-Gate` | `pi install /home/tianya/tools/Customed-Gate` |
| 安装后查看 | `omp plugin list` 显示 `customed-gate@0.1.0` | `pi list` 包含 `/home/tianya/tools/Customed-Gate` |
| 卸载命令 | `omp plugin uninstall customed-gate` | `pi remove /home/tianya/tools/Customed-Gate` |
| 单次加载命令（测试用） | `omp -e .../src/adapters/omp/index.ts --no-skills --no-context-files --no-rules --motion=none` | `/home/tianya/.local/bin/pi -e /home/tianya/tools/Customed-Gate --no-extensions --offline` |

说明：

- 本机 PATH 中还存在另一个 nvm 路径下的旧版 Pi `1.4.0`；本次所有宿主实测均显式使用 `/home/tianya/.local/bin/pi`（`1.8.0`）。README 与卸载/安装命令均以目标版本为准。
- 所有宿主实测均在独立临时目录（`/tmp/cg-*` 下的 `HOME` 与项目目录）中执行，未修改真实用户 `/home/tianya/.omp` 或 `/home/tianya/.pi` 配置。
- 测试使用受控本地 HTTP 模拟服务与可辨识测试密钥/请求头；除显式测试连接与对话用例外，均核对了未发送聊天请求。

## 2. 自动化单元测试

命令：

```bash
cd /home/tianya/tools/Customed-Gate
export PATH=/home/tianya/.nvm/versions/node/v24.21.0/bin:$PATH
node --test test/*.test.ts
```

结果：`45` 个测试，`45` 通过，`0` 失败。

覆盖文件与重点：

- `test/core.test.ts`：已知模型参数与保守默认值、参数校验与负价格/窗口校验、手动覆盖合并、同步新增/移除/去重/手动保留、密钥遮蔽、宽度计算、按宿主存储与跨宿主拒绝。
- `test/url.test.ts`：Base URL 规范化、禁止凭据/查询参数/片段、回环 HTTP 判定、外部 HTTP 风险确认判定、路径前缀与版本段去重、宿主 SDK Base URL 规范化（`hostBaseUrl`）。
- `test/protocols.test.ts`：四种协议列表与测试连接请求格式、自定义请求头、分页完整性与失败分类（401/403/404/405/429/5xx/超时/网络/解析/空/不完整）、同源重定向保持凭据、跨来源重定向阻断且目标零命中。
- `test/service.test.ts`：新增校验与无残留失败、编辑仅改名零网络请求、地址改变凭据确认、404 手动模式、删除当前模型阻止/取消/确认/最后空状态、模型启用禁用与当前模型提示、更新与更新全部、测试连接最小请求、缺凭据 fail-closed、宿主应用失败回滚。
- `test/app.test.ts`：空状态宽/窄布局、输入框字母快捷键不误触发与密钥遮蔽、300 模型搜索/单项切换/批量禁用启用且不影响其他服务商、删除当前服务商阻止与取消、模型参数自动填充与输出大于窗口校验、登录流程成功/取消回调。

## 3. 双宿主实际安装验证（AC-18 基础）

在全新隔离 `HOME` 下分别执行：

- **omp**：`omp plugin install /home/tianya/tools/Customed-Gate --dry-run` 显示将链接；正式安装输出 `✓ Linked customed-gate`，`omp plugin list` 显示 `● customed-gate@0.1.0`。不传 `-e` 启动后运行 `/gate`，界面正常显示 `Customed Gate · 服务商管理`、`尚未添加服务商`、宿主标识 `omp`。卸载后 `omp plugin list` 显示 `No plugins installed`。
- **Pi**：`/home/tianya/.local/bin/pi install /home/tianya/tools/Customed-Gate` 输出 `Installed ...`，`~/.pi/agent/settings.json` 仅增加本地包声明；不传 `-e` 启动后 `/gate` 正常显示管理界面与宿主标识 `Pi`。`/home/tianya/.local/bin/pi remove /home/tianya/tools/Customed-Gate` 后 `settings.json` 的 `packages` 回到 `[]`，模型列表恢复无自定义服务商。

两端分别验证：同一发布包独立加载；安装一端不影响另一端；安装/卸载过程未改写 `models.yml` 或 `models.json`。

## 4. 真实宿主端到端验证摘要

使用 PTY 驱动真实 omp 与 Pi 交互界面，配合受控 HTTP 模拟服务。以下项目逐一执行并核对请求日志、状态文件与凭据存储：

### omp（19.8.15）

- `/login` 原生列表同时保留内置 Google/OpenAI/Anthropic 登录项，并出现唯一的 `Customed Gate · 自定义服务商`；`/login customed-gate` 直达流程可用。
- 原生登录流程中协议选择、Base URL、API Key（遮蔽输入，返回 `•` 圆点）、自定义请求头名称/值（值遮蔽）、手动模式、404 手动回退、认证失败重试、取消无残留均验证通过。
- `/gate` 管理界面：添加、模型管理（搜索/切换/批量/手动添加/参数/已知模型填充）、测试连接确认与取消、仅改名不请求网络、更新模型列表、删除当前使用中阻止/取消/确认、最后一条删除空状态、登录后重启不自动同步。
- 四种协议实际对话通过：请求路径分别为 `/chat/v1/chat/completions`、`/resp/v1/responses`、`/anth/v1/messages?beta=true`（携带 `x-api-key` 与宿主 Bearer）、`/gem/v1beta/models/m-gem:streamGenerateContent?alt=sse`，均携带自定义请求头。
- 同地址两把密钥分别添加为两个服务商：改名保留模型且零网络请求；重启并切换项目后分别调用同名模型，各自的 POST 仅使用自己的密钥与请求头。
- 安全场景：404 手动模式；`127.0.0.2` 明文 HTTP 取消（不发送请求）与确认（发送请求）；修改地址凭据确认取消/确认；跨来源重定向被拒绝且目标服务命中 0 次；同源重定向保持凭据。
- 更新全部部分场景：服务商 A 新增/移除模型并保留非敏感参数；服务商 B 返回 500 时旧模型保留；手动维护服务商 C 跳过且不请求；手动添加并禁用的同名模型在远端出现、下架两轮更新中始终保持单条记录、手动参数与禁用状态不变；重复更新无重复记录。
- 重启不同步：服务器模型列表改变后重启 omp，插件状态文件字节完全不变，无聊天 POST；观察到 omp 宿主自身对自定义 provider 发起的同源指纹探测 GET（详见第 6 节）。
- `/gate` 子命令 `/gate add|models|edit|delete|update|update all` 均进入对应流程；未知子命令显示提示；60×24 窄终端界面正常渲染。

### Pi（1.8.0）

- `/login` 首屏原生选择器显示 `Sign in with an account` / `Sign in with an API key` 等原有入口；API key 服务商列表中包含唯一的 `Customed Gate · 自定义服务商`，`/login customed-gate` 可直达并在宿主登录对话框内打开遮蔽的 Gate 界面；取消无残留。
- 完成登录后配置写入 `~/.pi/agent/customed-gate/pi/state.json`，宿主 `auth.json` 中写入 `customed-gate` 占位凭据（`customed-gate-configured`，非用户密钥）；真实服务商密钥与请求头值写入对应服务商凭据记录。Pi 1.8.0 宿主会额外显示一条“no default model is configured”原生错误横幅，但服务商已保存且可用，详见第 6 节。
- 原生 `/model`（Ctrl+L）显示已添加模型并完成对话；四种协议请求路径与请求头验证通过（与 omp 相同的规范化路径规则）。
- `/gate` 管理界面：添加（遮蔽）、模型搜索/单项切换/批量/手动添加合并/参数校验/已知模型自动填充、测试连接取消与确认、仅改名不请求网络、更新模型列表、删除当前阻止/取消/确认与凭据清理。
- 同地址两把密钥鉴权隔离、模型切换后对话使用对应密钥；404 手动模式添加模型并对话；`127.0.0.2` 明文 HTTP 取消/确认；修改地址凭据确认取消/确认；跨来源重定向被拒绝且目标零命中。
- 更新全部部分场景与 omp 相同的三方结果（新增/移除、失败保留、手动跳过、手动模型保留、重复更新无重复）；重启不主动同步，状态字节不变且零网络请求。
- `/gate` 子命令全部进入对应流程、未知子命令提示、60×24 窄终端渲染均通过。

## 5. 验收用例逐项结果

说明：

- 「PASS（宿主实测）」表示在真实宿主 TUI 中通过 PTY 驱动执行并核对请求/状态/凭据。
- 「PASS（共享核心单测）」表示该行为由两端共用的核心代码测试覆盖，适配器仅做宿主桥接；同一组测试对两端生效。
- 未单独列出的安全/边界细节均在 `test/*.test.ts` 中用独立测试服务验证。

| 编号 | omp 记录 | Pi 记录 | 证据摘要 |
| --- | --- | --- | --- |
| AC-01 | PASS（宿主实测） | PASS（宿主实测） | 原生 `/login` 列表保留原项并显示唯一插件入口；`/login customed-gate` 直达；`/gate` 全部子命令与窄终端流程通过；本地安装/启动验证通过。 |
| AC-02 | PASS（宿主实测 + 共享核心单测） | PASS（宿主实测 + 共享核心单测） | 真实宿主宽/窄终端（60×24）操作；`test/app.test.ts` 验证多服务商键盘切换、取消返回、输入名称时字母快捷键不触发。 |
| AC-03 | PASS（宿主实测） | PASS（宿主实测） | 四种协议分别完成登录与显式模型调用，核对路径前缀、请求格式、自定义请求头；首次获取模型列表的请求日志只有列表 GET，无聊天 POST。 |
| AC-04 | PASS（宿主实测） | PASS（宿主实测） | omp 两密钥改名/跨项目重启对话；Pi 两密钥鉴权隔离/切换对话；均核对各自密钥与请求头，改名保留模型。 |
| AC-05 | PASS（宿主实测） | PASS（宿主实测） | 404 手动模式保存、明确「对话未验证」、手动添加模型并选用对话；不误报已验证。 |
| AC-06 | PASS（共享核心单测） | PASS（共享核心单测） | `protocols.test.ts` 与 `service.test.ts` 覆盖认证拒绝、限流、超时、无效响应、空/不完整列表、保存与宿主应用失败回滚；失败无残留、编辑失败保留旧配置。 |
| AC-07 | PASS（宿主实测） | PASS（宿主实测） | 外部 HTTP 取消零请求/确认后请求；修改地址未确认前新地址零命中；跨来源重定向目标零命中；回环 HTTP 无需风险确认。 |
| AC-08 | PASS（宿主实测 + 共享核心单测） | PASS（宿主实测 + 共享核心单测） | 当前服务商删除阻止；取消保留；确认删除清理配置与活跃凭据；最后一条删除返回空状态；服务层单测覆盖同域其他服务商与历史保留。 |
| AC-09 | PASS（宿主实测 + 共享核心单测） | PASS（宿主实测 + 共享核心单测） | 测试前目标与费用提示；取消无 POST；确认仅发送最小测试消息，不含当前聊天内容，不切换当前会话模型。 |
| AC-10 | PASS（宿主实测） | PASS（宿主实测） | 重启不同步（状态字节不变、无聊天 POST；omp 宿主探测见第 6 节）；更新全部 A 新增/移除、B 失败保留、C 手动跳过；重复更新幂等。 |
| AC-11 | PASS（共享核心单测） | PASS（共享核心单测） | 第二页失败标记不完整且不删本地；空列表保留原数据；重复 ID 去重。 |
| AC-12 | PASS（宿主实测 + 共享核心单测） | PASS（宿主实测 + 共享核心单测） | 更新全部测试中手动禁用同名模型在远端出现/下架后均为单条记录，手动参数与禁用状态保留。 |
| AC-13 | PASS（共享核心单测 + 宿主实测） | PASS（共享核心单测 + 宿主实测） | `test/app.test.ts` 300 模型搜索、单项切换、全部禁用/启用且其他服务商不变；宿主实测验证模型列表操作与 `/model` 选择刷新（小规模）。 |
| AC-14 | PASS（共享核心单测 + 宿主实测） | PASS（共享核心单测 + 宿主实测） | 已知/未知模型能力与价格显示、负价格与输出超窗口校验、手动参数更新后保留；Pi 实测已知模型自动填充。 |
| AC-15 | PASS（共享核心单测 + 宿主实测） | PASS（共享核心单测 + 宿主实测） | 服务层测试当前模型被移除/禁用时返回明确提示且不自动切换、不重发；界面结果/模型操作展示对应警告并保持会话模型不变。 |
| AC-16 | PASS（宿主实测 + 隔离扫描） | PASS（宿主实测 + 隔离扫描） | 输入与展示遮蔽；omp 原生登录流程使用遮蔽提示；Pi 非 TUI 回退路径经代码核对只显示 `/gate add` 指引并抛出错误，不提供明文密钥输入；对隔离 HOME 内状态、设置、日志、会话、历史扫描测试密钥/请求头字面量 0 命中（排除宿主凭据库本身）；状态文件 0600。 |
| AC-17 | PASS（宿主实测） | PASS（宿主实测） | 安装/使用前后 `~/.omp/agent/models.yml` 与 `~/.pi/agent/models.json` 未生成/未修改；卸载或停用插件后自定义模型从宿主模型列表消失；内置服务商与其他配置未被修改。 |
| AC-18 | PASS（宿主实测） | PASS（宿主实测） | 隔离干净环境分别安装同一发布包；各自独立加载、重载、显示界面；干净环境仅一个插件登录项与一组管理命令；安装一端不装另一端。 |
| AC-19 | PASS（双宿主实测） | PASS（双宿主实测） | 共享 HOME/项目：omp 先添加后 Pi 不出现；Pi 用同名同地址不同密钥添加；两端分别调用同名模型，各自仅发送自己的密钥与请求头。 |
| AC-20 | PASS（双宿主实测） | PASS（双宿主实测） | 两端同时存在时在 Pi 改名/禁模型/更新全部，omp 状态字节不变、无额外聊天请求且仍可对话；交换在 omp 改名/禁模型，Pi 状态不变；重启后各自配置与凭据保持。 |
| AC-21 | PASS（双宿主实测） | PASS（双宿主实测） | 移除 Pi 凭据后 Pi 模型选择器不再提供该服务商且无 POST，omp 同 URL 服务商继续使用 omp 密钥；删除 Pi 服务商并卸载插件后 omp 仍正常；交换两端重复（禁用 omp 凭据后无 POST、删除/卸载 omp 后 Pi 重新添加并使用独立密钥）。 |

## 6. 已知宿主差异与限制

1. **omp 启动/刷新探测（宿主行为）**
   对于自定义未标记类型的 `openai-completions` provider，omp 19.8.15 会在启动、运行时刷新等时向 provider 地址发起同源指纹探测 GET：`/models`（按 base 路径）、`/`、`/.well-known/serviceinfo`、`/live`、`/v1/cluster/auth`、`/v1/system/info`、`/version`，并携带该 provider 保存的凭据与请求头。插件本身在重启时不拉取模型列表、不修改状态，也不发送聊天 POST；探测请求均为同一 provider 来源。该行为解释了重启测试中 omp 侧的同源 GET 记录。

2. **omp Anthropic 认证头**
   omp 对自定义 `anthropic-messages` provider 默认发送 `Authorization: Bearer <key>`。适配器在 provider 请求头中补充 `x-api-key: <key>`（用户未显式提供同名头时），以保证 Anthropic 兼容端点可以正常认证；因此请求可能同时包含 Bearer 与 `x-api-key`，测试中已成功完成对话。

3. **omp 凭据删除为软删除**
   通过宿主 API 移除凭据后，omp `auth_credentials` 中活跃行被移除，历史行保留且 `disabled_cause='deleted by user'`。插件不再能读取或使用这些凭据，符合 FR-06「删除指使其不能再被插件使用，不承诺物理擦除宿主数据库历史记录」。

4. **Pi 1.8.0 登录完成提示横幅**
   Pi 的 `completeProviderAuthentication` 使用固定的内置默认模型映射；自定义登录提供者保存成功后，宿主会显示一条“Saved API key ..., but no default model is configured ...”错误样式横幅。服务商配置与凭据实际已保存并可在 `/model` 中选择使用；插件在登录成功回调中额外发送成功通知（含模型数量）。这是 Pi 宿主固定逻辑，扩展 API 无法关闭该横幅。

5. **Pi 的 `/login` 服务商列表**
   Pi 会列出所有暴露 `auth.apiKey` 的 provider；配置了自定义服务商后，这些服务商也会出现在 `/login` 的 API key 列表中（属于宿主枚举行为）。干净环境仅出现一个 `Customed Gate · 自定义服务商` 插件登录入口。

6. **未知价格与宿主数值模型**
   插件界面将未知模型价格显示为「未知」；Pi/omp 的模型元数据要求数值型 cost，因此传给宿主的元数据中未知价格使用 `0`，但插件状态保存的是「显式未知」，不会在更新后变成已知免费，界面和说明保持未知语义。

7. **Anthropic Base URL 版本段**
   共享核心与宿主 SDK 的地址规范化覆盖 `/v1` 版本段及无版本段路径（由 `hostBaseUrl` 补齐/去除相应段）以及任意路径前缀；Anthropic 协议请使用常规 `/v1` 或无版本段地址。若使用非 `/v1` 的 Anthropic 版本段，宿主 SDK 固定追加 `/v1/messages`，可能出现版本段不一致。

8. **验收范围说明**
   安装、登录、`/gate` 全流程、四种协议、安全确认、双宿主隔离与共存、更新全部部分场景等均在真实宿主中执行；`AC-06`、`AC-11`、`AC-14`、`AC-15` 的穷举错误注入与边界组合由两端共用的核心自动化测试覆盖，未在每个宿主 UI 中逐一重复注入所有故障组合。

## 7. 清理与隔离确认

- 自动化测试与端到端验证产物仅位于 `/tmp/cg-*`（临时 HOME、项目目录、模拟服务、PTY 驱动脚本与日志），不属于发布包。
- 发布目录 `/home/tianya/tools/Customed-Gate` 仅包含源码、单元测试、文档、`docs/images` 界面配图与 `docs/media` 演示视频，无临时日志或凭据；演示视频使用本地模拟中转与占位密钥录制。
- 真实用户配置（`/home/tianya/.omp`、`/home/tianya/.pi`）在验证期间未被插件或测试写入。
