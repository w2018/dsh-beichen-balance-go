# dsh-beichen-balance-go

北尘（Sub2API 系）中转站余额的 **dsh-go 原生插件**：输入框上方一行余额，点开是原生面板，看用量、改设置、导入 Key 都不用离开 App。

由 PC 版 [w2018/dsh-beichen-balance](https://github.com/w2018/dsh-beichen-balance) 移植而来，但实现换了：网页半区（React + CSS + `sidebar.footer.action`）和 Host 的 4 个回环 HTTP 路由全部删除，插件直接运行在引擎进程里请求上游，**凭证不经过任何页面、不进对话、不进网页**。

```
输入框上方：余额 ¥12.34 · 今日 ¥0.42      ← 一行，点按打开面板
「+」面板：导入余额Key                    ← 读剪贴板，本地校验后保存
面板：概览（余额 / 今日 / 请求 / 词元 / RPM / TPM / 近 14 天柱图） + 设置
```

## 功能

| 能力 | 说明 |
| --- | --- |
| 状态条 | 输入框上方常驻，低余额变警示色；点按打开余额面板 |
| 余额面板 | 余额、今日实际扣费、今日请求数、今日词元、RPM/TPM、套餐名、近 14 天每日扣费柱图、更新时间 |
| 设置面板 | 服务地址、用量路径、API Key、刷新间隔、低余额阈值、货币符号、超时、状态条样式 |
| 连接测试 | 「测试连接」直接请求上游并回报状态码/错误类型，不改动已保存配置 |
| 剪贴板导入 Key | 输入框「+」→「导入余额Key」，匹配 `sk-…` 或 16–200 位非空白字符，先请求上游校验通过才落盘 |
| 自动刷新 | 按 `intervalSec` 轮询；面板打开时缓存超过 20 秒补查一次；`0` 表示只在手动刷新时查询 |
| 错误分类 | `config` / `timeout` / `network` / `auth` / `upstream` / `parse`，状态条与面板分别给出人话提示 |

## 安装

前置：dsh-go App（桥接协议 v1，`dshGoBridge` 0.4.x）+ 本机引擎可用。

```bash
# 目录放到任意位置，然后注册进 web profile
dsh plugin --profile web add /root/.dsh/dsh-go/plugins/local-beichen-balance

# 确认已进入 profile bundles
node -e "console.log(require('/root/.dsh/profiles/web/package.json').dsh.profile.bundles)"
```

装好后到 App「引擎」页重启引擎（改 `package.json` 会被自动重读，改 `lib/` 必须重启）。

卸载：

```bash
dsh plugin --profile web remove local-beichen-balance
rm -rf /root/.dsh/dsh-go/plugins/local-beichen-balance
```

## 在 App 里在哪

| 位置 | 内容 |
| --- | --- |
| 输入框上方状态条 | 默认简洁：`余额 ¥12.34 · 今日 ¥0.42` |
| 聊天页插件弹层 / 对话详情页插件页签 / 全部功能 | 「中转站余额」面板 |
| 「中转站余额」面板 → 设置 | 「余额设置」面板 |
| 输入框「+」面板 | 「导入余额Key」 |

状态条有三种样式，在「余额设置 → 状态条样式」切换：

| 样式 | 示例 | 适用 |
| --- | --- | --- |
| `simple`（默认） | `余额 ¥12.34 · 今日 ¥0.42` | 只想看两项，任何机型都不会被截 |
| `compact` | `余¥12.34 今0.42 请12 词2.5M` | 想在一行里塞下请求数与词元 |
| `full` | `余额 ¥12.34 · 今日 ¥0.42 · 请求 12 · 词元 2.50M` | 平板/宽屏；手机会被组件宽度截断 |

> App 端状态条组件的可视宽度大约只放得下 24 个半角字符，桥接层 `LIMITS.textChars.stripText` 再放宽也只能决定“上送多少字”，最终是否省略由 App 组件决定。

## 配置与数据

| 项目 | 值 |
| --- | --- |
| 数据目录 | `~/.dsh/dsh-go/plugins/local-beichen-balance/data/`（可用环境变量 `DSH_BEICHEN_DIR` 覆盖） |
| 普通配置 | `beichen-balance.json`，0600 |
| 密钥 | `beichen-balance.secrets.json`，0600，原子写入 |
| 环境变量 Key | 未保存 Key 时回退读取 `BEICHEN_API_KEY` |
| 清除 Key | 设置里保存空 Key 或点「清除 Key」 |

默认值：

| 字段 | 默认 |
| --- | --- |
| `baseUrl` | `https://api.beichenapi.com` |
| `path` | `/v1/usage` |
| `intervalSec` | `120`（最小 30） |
| `lowBalance` | `5` |
| `currencySymbol` | `$` |
| `timeoutMs` | `15000` |
| `stripStyle` | `simple` |

## 上游接口

```
GET {baseUrl}{path}
Authorization: Bearer <Key>
Accept: application/json
User-Agent: dsh-go-beichen-balance/0.1
```

响应字段映射沿用 PC 版，兼容多种写法：

- 余额：`balance` / `remaining`
- 今日：`usage.today.actual_cost` / `cost` / `requests` / `total_tokens`
- 累计：`usage.total.actual_cost`
- 速率：`usage.rpm` / `usage.tpm`
- 套餐：`planName` / `plan.name`
- 每日：`daily_usage[]`（`date` + 扣费/请求/词元）

## 安全

- Key 只存在于本机数据目录（0600）与引擎进程内存，视图数据、状态条、日志都不含明文 Key（设置页只显示 `sk-t****7890` 形式掩码）。
- 剪贴板导入先校验再用，校验失败不会覆盖原 Key。
- 保存行为有诊断日志：`/tmp/beichen-save.log` 只记录字段名与长度，不记录值。
- 请求全部由引擎进程直接发出，没有本地 HTTP 端口，不暴露给局域网。

## 兼容性

- 引擎：`>=0.2.1-rc.2 <0.3.0-0 || >=0.3.0-alpha.1 <0.4.0-0`
- 桥接协议：`dshGo v1`（`dshGoBridge` 0.4.x）
- 纯 ESM，无构建步骤，无第三方依赖（只用 Node 内置 `fs`/`path`/`fetch`）
- 建议把桥接的 `LIMITS.textChars.stripText` 从 24 放宽到 120（可选，仅影响 `full` 样式能上送多少字）

## 开发

```bash
# 语法
node --check lib/index.js lib/store.js

# 官方检查器（含宿主半侧加载与视图校验）
node ~/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs . --load --lang zh
```

目录：

```
package.json          dshGo 清单（状态条、面板、加号工具、wants: clipboard）
cordis.patch.yml      insert local-beichen-balance
lib/index.js          dshGo 半区：状态条、两个面板、加号工具、视图 v2
lib/store.js          配置持久化、Key 掩码、上游查询与错误分类
```

## 变更记录

| 版本 | 内容 |
| --- | --- |
| 0.1.0 | 首个 dsh-go 原生版：状态条 + 余额面板 + 设置面板 + 剪贴板导入 Key；移除网页半区与回环路由 |
| 0.1.0+ | 状态条加入「今日请求数 / 词元」，并提供 simple / compact / full 三种样式，默认 simple |

## 相关

- PC 版：[w2018/dsh-beichen-balance](https://github.com/w2018/dsh-beichen-balance)
- dsh-go 插件规范：`~/.dsh/skills/dsh-go-plugin/`
