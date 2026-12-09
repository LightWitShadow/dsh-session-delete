# @gundyagi/dsh-session-delete — 在侧栏删除会话

DSH 侧栏会话行的「⋯」菜单里加一个**「删除会话」**，把会话**从磁盘物理删除**（不是归档）。

- 交互 1:1 参照官方「删除工作区」：菜单项 → 确认弹窗（标题/描述带会话名、取消/删除、进行中状态、失败提示、Esc 与遮罩关闭）
- **级联删除**：删父会话时连同它的**子代理（subagent）会话**一起删，子先父后
- **删除前预览**：弹窗会先列出将被一并删除的子代理会话（数量 + 可滚动列表，每行显示标题与「运行中/已停止 · 可续/一次性」）
- 删除后所有已连接客户端**立即移除该行**；确认与预览都走带鉴权的 `/api` 通道

## 为什么需要它

DSH 0.2.0-rc.2 没有任何会话删除能力：侧栏没有入口，`sessionController` 的 19 个 remote 动词里没有 remove/delete，`sessionPersistence` 接口明确写着 "Nothing deletes session files"。会话日志只会在 `~/.dsh/sessions/` 下不断堆积。

## 安装

```powershell
# 从 npm 安装（bundle 自带 dsh.bundle.patch，会自动插入 host 行）
plugin_manager install_bundle @gundyagi/dsh-session-delete
# 或
dsh plugin --profile desktop add @gundyagi/dsh-session-delete

# 卸载
plugin_manager remove_bundle @gundyagi/dsh-session-delete
```

开发时也可以 `install_bundle <本目录绝对路径>`。

包声明了两半：`dsh.bundle.patch`（Host 行）与 `dsh.client`（Web 客户端模块）。

## 结构

| 文件 | 角色 |
|---|---|
| `index.js` | **Host 半边**：注册 `POST /api/session-delete`，执行删除与级联 |
| `client.js` | **Client 半边**：菜单项 + 确认弹窗 + 预览列表 |
| `cordis.patch.yml` | 把 Host 行插进 profile |
| `locale/en.json`、`locale/zh.json` | **DSH 插件描述**（见下节），供插件管理界面显示标题与简介 |

本包**不在自己目录下写任何文件**：运行期诊断走 DSH 自己的日志通道 `ctx.logger`（见「诊断」一节）。

## DSH 插件描述（`locale/<lang>.json`）

DSH 的插件管理界面不执行插件代码，而是通过 Node 的 ESM 解析器读取两个**已导出的资源**来取显示信息（`dsh-app-boot` 的 `readPluginMeta`）：

- `<包名>/package.json` —— 兜底取 `name`（标题）与 `description`（简介）
- `<包名>/locale/en.json` —— 精确的英文资源；同目录下**每一个** `<lang>.json` 都会按同样的包名子路径再次解析，语言名即文件名

文件格式：

```jsonc
// locale/en.json
{ "meta": { "title": "Session Delete", "description": "…" } }
// locale/zh.json —— 同样的结构，中文文案
```

因此 `package.json` 的 `exports` 必须放行这两个子路径，否则解析失败会被当成"没有元数据"（界面回落到裸包名）：

```json
"exports": {
  ".": "./index.js",
  "./client": "./client.js",
  "./package.json": "./package.json",
  "./locale/*.json": "./locale/*.json"
}
```

约定：`locale/en.json` 必须存在，`meta.title`/`meta.description` 是唯一的两个字段；文件名必须是合法语言 id（`en`、`zh`、`zh-CN`…）。也可以在 `package.json` 顶层加 `icon`（≤256 KiB 的 SVG/PNG/JPEG/WebP，相对 manifest 目录）作为插件图标。

## 接口

`POST /api/session-delete`（JSON；走 Connection 的 `/api` 共享通道，**自带 Origin 围栏 + 浏览器 cookie 鉴权**）

```jsonc
// 预览：不产生任何副作用
{ "sessionId": "session-<uuid>", "preview": true }
// → { "ok": true, "descendants": [ { "id", "label?", "mode?", "activity?", "depth?" } ], "total": 1, "truncated": false }

// 执行删除
{ "sessionId": "session-<uuid>" }
// → { "ok": true, "deleted": true, "wasLive": true, "removedFiles": true,
//     "deletedChildren": ["<uuid>"], "childFailures": [] }
// 失败：{ "ok": false, "error": "<原因>" }（HTTP 400 非法 id / 500 执行失败）
```

`sessionId` 只接受严格 UUID 形态：`session-<uuid>`（顶层会话）或 `<uuid>`（子代理会话）。因为只用于**精确目录名匹配**，任何路径分隔符都不可能进入路径拼接。

## 删除时序（关键设计）

删除分**两阶段**：`windDown()`（把会话从"活世界"里摘出来，不碰文件）与 `finish()`（删文件与缓存、通知客户端）。

```
deleteSession(父)
├─ listSubagentEntries(父)                      # subagents.listDescendants，先序（父在前）
├─ windDown(父)                                 # ★ 预检：父注销失败就在这里终止，此时一个子会话都还没动
├─ 反转 → 逐个 [windDown(子) + finish(子)]        # 保证子先父后；单个失败不阻断，记入 childFailures
└─ finish(父)

windDown(id) — 不触碰文件
├─ persistence.stat(id) → header.cwd             # 定位日志目录的依据
└─ 活会话才执行（侧栏列表 = 磁盘日志 ∪ 内存活会话，不注销则行会"闪一下又回来"）：
    ├─ ctx.parallel("workspace/session-stop")     # 停掉该会话的活动（job/终端/子代理等）
    ├─ agent.cancel({ kind: "disposed" })         # ← 与官方 agent-loop teardown 一致
    ├─ await agent.whenIdle()
    ├─ await agent.scope.dispose()                # 清 machine 自身注册
    ├─ agents.detachEntered(agents.store.get(id)) # 离开 agents 注册表（emit agent/disposed）
    ├─ sessions.store.get(id).detach()            # 离开 sessions 存储（emit session/disposed
    │                                             #  → JSONL writer 关闭 + 控制器广播 api-session/removed）
    └─ 复查两个注册表：仍在 → 报错（不假成功）

finish(id) — 只做收尾
├─ persistence.flush()                           # 句柄关闭屏障
├─ 定位目录：locate(header) 校验存在 → 否则扫描 <root>/*/<id>
├─ rm -rf（Windows 一次延时重试）→ 校验目录已消失，仍存在则报错
├─ 删 projcache：storageDomain.get("session_projcache").table("sessions").delete(id)
├─ workspaceRegistry.unpinSession / unarchiveSession（幂等）
└─ emit api-session/removed（root + 本 ctx）
```

**为什么父会话先预检**：级联是"子先父后"，如果父会话到最后一刻才发现删不掉（例如仍活着），子会话就已经被销毁了。现在把父的注销提前到最前面，**父不可删则整体不动**。

**为什么注销要这么绕**：`agent.scope.dispose()` 只清 agent 自己的注册；真正的注销（`detachAgent()`/`detachSession()`）在 `dsh-agent-loop` 的**私有 teardown 闭包**里，绑在创建该会话的 owner fiber 上，从 agent 对象无法触达。因此这里用注册表实例上的 `store` + `detachEntered`/`entry.detach()` 按**官方相同顺序**补完最后两步。源码依据：`dsh-agent-loop/lib/index.js` 的 `prepare()` teardown、`dsh-agent/lib/index.js` 的 `enter()/detachEntered()`、`dsh-session/lib/index.js` 的 `enter()/detachEntered()`。

> 注意：这两个成员在 `dsh-agent` / `dsh-session` 里是 TypeScript `private`（`private store` / `private detachEntered`），**运行期存在、类型上不可见**——所以代码用 `?.` 逐步探测，探测不到就记 `detachAgent=no-store-api` 而不是崩溃。这是对私有 API 的依赖：官方改签名时本插件会退化为"活会话删不掉"（报 `still-live` 而不是假成功），需要跟着改。

## 诊断

诊断走 **DSH 官方日志通道 `ctx.logger`**（cordis 内建服务，任何插件的 `ctx` 上都有，不需要 import 任何包）：每次尝试一条

```text
session-delete: deleted {"sessionId":"session-…","targetId":"session-…","wasLive":true,"removedFiles":true,
 "steps":["stat.cwd=…","live=true","detachAgent=ok","detachSession=ok","dir=…"]}
```

- **级别按事件名选**（`logEvent()`）：`deleted` → `info`；`rejected` / `descendant-listing-failed` / `child-failed` / `cascade-partial` → `warn`；`failed` / `still-live` / `rm-ineffective` → `error`。
- 输出因此**与 DSH 自身输出同路**：CLI 模式是宿主终端，桌面版是桌面宿主进程的 stdout（`ctx.logger` 就是官方插件用来打日志的那个 logger，官方 300+ 处都这么用）。**插件目录不再产生任何文件。**
- DSH **没有**"插件日志文件目录"，也**没有**运行期日志窗口：GUI 里唯一与日志有关的界面是插件管理器的安装输出（pnpm 的 stdout）；运行期日志由宿主自己的出口消费。所以不要在自己的目录里写日志文件。
- `steps` 只记录异常与关键节点，出现 `still-live` 或 `rm-ineffective` 说明删除被强校验拦下（没有留下假成功）。
- 想完全关掉诊断：把 `logEvent()` 的函数体改成空即可（所有调用点只要求它不抛异常）。

## 已知限制

- **子会话删除是尽力而为**：级联过程中某个子会话删除失败不会阻断其它子会话与父会话，失败项在响应 `childFailures` 与日志（`child-failed`）里报告；父会话自身的失败则发生在**任何子会话被删之前**（预检）。
- 无法删除被别的进程独占的会话目录（Windows 共享冲突时会重试一次后报 `rm-ineffective`）。
- 活会话注销有 10s 上限：超时后仍继续销毁（避免永远删不掉），此时该会话在飞的 turn 会以"上下文已销毁"结束。
- 删除**正在查看的会话**后，会话视图会停在已不存在的会话上（需要手动切到别的会话）——这是客户端的已知体验缺口。
- 与官方「归档」的区别：归档只是从列表隐藏（数据保留），本插件是**真删除、不可恢复**。

## 开发

- 发布版从 npm 安装；开发时用 `link:` 指向本目录。改源码后需重启 DSH 才会加载新的模块。
- **Host 半边改动需重启 DSH**（ESM 模块缓存）；**Client 半边改动刷新页面**即可。
- Client 半边遵守官方规范：不 require 任何 `@deepseek-ai/*` 客户端包，样式自绘且类名带 `msd-` 前缀，只用 `--dsw-alias-*` 主题 token。
- 改了 `package.json` 的 `exports` 或 `locale/*.json` 后，插件管理界面的标题/简介会跟着变（无需重启 Host，界面重新拉取即可）；`cordis.patch.yml` 的改动才需要重启。

## 测试要点

1. **冷会话**（未打开过的历史会话）：删除后目录与 projcache 一起消失，`ctx.logger` 记录应含 `wasLive:false, removedFiles:true`。
2. **活会话**（当前打开的会话）：删除后行立即消失且不再回来，记录应含 `live=true, detachAgent=ok, detachSession=ok`。
3. **带子代理的会话**：弹窗预览应列出子会话；确认后子会话与父会话文件同时消失。
4. **重复删除**：对已删除的 id 再删 → `session "…" not found`（无假成功）。
