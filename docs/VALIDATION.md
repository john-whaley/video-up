# 本地验证记录

## 管理页刷新后恢复会话

管理员页初始化请求同源 `GET /api/auth/session`（`credentials: 'same-origin'`）。返回 200 且 JSON 为 `{"authenticated":true}` 时显示管理面板；401 时显示登录表单；其他 HTTP 状态、无效响应或网络错误会显示可理解的错误提示。公开视频列表不参与登录状态判断。

可重复浏览器验证：在有效登录状态打开 `/admin`，刷新后应仍显示管理面板；清除登录 cookie 后刷新，应显示登录表单和登录提示；让 session 请求返回 500 或断网，应看到“无法确认登录状态”或“无法连接服务器”提示。检查 Network 面板确认请求为 `GET /api/auth/session` 且带同源凭据，页面初始化不以 `GET /api/videos` 判定会话。

日期：2026-12-21。版本：package.json `0.1.2`，本次基线为 `0.1.1` 提交 `1c6b5e2`（首次实现 `9e45ee8`）；当前修复提交可用 `git rev-parse HEAD` 获取准确标识。工作区 `D:\MyProjects\video-up`。本机 Windows / Node v24.16.0 / npm 11.13.0 / Git 2.54.0.windows.1。

## SQLite、存储目录权限与旧布局迁移

应用初始化或打开数据库时，把 DATA_DIR 及默认 DATA_DIR/sqlite、DATA_DIR/media 收紧为 0700，SQLite 主文件收紧为 0600；media/files 和 media/staging 在创建及重开时收紧为 0700。显式 SQLITE_DIR、MEDIA_DIR 的父目录视为运维方管理的挂载边界，保留原权限；应用仍将其内部 files/staging 收紧为 0700。这样可关闭应用管理目录的遗留宽权限，同时不改用户自定义共享挂载的访问策略。

旧 DATA_DIR 迁移使用同文件系统硬链接作为原子 no-replace 操作，再删除源；遇到 EXDEV 时使用 COPYFILE_EXCL，fsync 目标后才删除源。目标已存在时迁移报错且不覆盖目标、不删除源；清理冲突目标后可重试。定向测试实际在 /tmp 与 /dev/shm 两个文件系统验证冲突保留和重试，目录权限测试也确认既有目录与 SQLite 文件被收紧、自定义父目录权限保持。

## 0.1.2 上传错误生命周期修复

副手指出超大部分头可能在 400 之后触发进程退出。新增子进程测试先在未修复基线上确切复现：用 chunked 请求写入超过 16 KiB 的部分头，保持请求体未结束，收到 400 后原进程 exit 1，stderr 包含 Multipart._destroy 的未处理 `Unexpected end of form`。先前一次性发送完整 multipart 的测试不会稳定触发销毁时的第二次 error，不能替代这个场景。

最小修复：请求和 busboy parser 的错误监听持续保留到销毁过程，文件输入流在验证及 pipeline 建立之前也安装错误监听；重复 error 仍拒绝同一个已结算 Promise，不使用全局 uncaughtException 或吞掉清理流程。无状态的输入解析错误映射到 400，保留带 code/status 的错误以维持 ENOSPC 等磁盘 507 和超限 413 的语义；原临时文件、数据库和并发标志清理保持执行。

新增真实子进程回归依次发送未结束的超大头、完整超大头、错误头语法、文件内容未结束的 multipart、无效 MIME 和中断请求；检查 400（MIME 为原有 415）、staging/未发布记录清理，并在同一进程的新连接请求 `/healthz` 得到 200。随后正常上传返回 201、原件下载字节一致，进程仍运行且 stderr 为空。原管理路径编码鉴权 P3、内建头限制、上传/下载/Range、磁盘错误和崩溃恢复测试均保留并通过。未增加依赖，未更改认证或公开端点。

## 0.1.1 定向修复

管理 HTML 从 `public/admin.html` 移至 `views/admin.html`；解码后的 Express 路由参数统一匹配管理页仅由管理路由提供，静态中间件无法再读取该 HTML。登录使用 `/api/auth/login` 建立 HttpOnly 会话 Cookie；GET/HEAD 对 `/admin`、`/admin.html`、`/%61dmin.html`、`/admin%2ehtml` 均验证未登录被拒绝、登录后为 200，另验证私有文件路径和双重编码路径不暴露页面。

删除 busboy 1.6.0 不使用的 `limits.headerPairs` 配置，未增加依赖或自定义 multipart 解析器。核对本机锁定版本 `lib/types/multipart.js`：内建头大小上限 16 * 1024 字节、固定对数计数阈值 2000；计数阈值之后的头不再保留，不代表会按对数拒绝整个请求。新增真实 HTTP multipart 回归：60 对额外部分头仍成功，超过内建 16 KiB 的部分头返回 400，失败后无临时文件/额外公开记录。README 已明确这些实际行为。

## 初始远端核对

`git ls-remote --symref https://github.com/john-whaley/video-up.git` 成功退出 0 且输出无引用；GitHub API repo size=0，commits 返回 HTTP 409 `Git Repository is empty.`。确认远端无历史后才 `git init -b main` 并添加 origin；没有 clone 覆盖、force、push、PR 或发布操作。初始本地目录含隐藏项为 0，未访问 idit/gamingtest。

## 自动验证

本轮验证：`npm test` 30/30 通过（含同盘与跨设备冲突迁移重试、目录权限实测）；`node --check src/*.js public/*.js` 全部通过；`git diff --check` 通过。

`npm install`：69 packages，审计 70 packages，0 vulnerabilities。`npm audit --omit=dev`：found 0 vulnerabilities（仅代表当前公告库已知结果）。`npm ls --depth=0`：Express 5.3.0、busboy 1.6.0、better-sqlite3 13.2.0。better-sqlite3 本机安装并加载成功。

最终 `npm test` 输出：

```text
tests 15
suites 0
pass 15
fail 0
cancelled 0
skipped 0
todo 0
```

覆盖：缺失凭据/非法配置拒绝启动，公开空列表；管理页及其静态路径保护，错凭据 401、Origin 不符 403、认证限流 429；有效 MP4/WebM 上传，UTF-8 文件名；公开播放页/媒体/下载、下载原字节；HTTP 200/HEAD/普通/开放末尾/后缀 206/416 与 Content-Range；同原名不同 ID，重启保留记录；路径/扩展名/MIME/容器头校验；64 字节上限成功、65 字节超限清理（与生产 2 GiB 相同代码路径）；多文件、坏 multipart、chunked 未知长度请求；并发 409；中断/200ms 测试超时清理；低磁盘预检、ENOSPC 写入错误和发布前失败注入；第二实例拒绝启动；真正的子进程在文件发布后、SQLite ready 提交前 exit(77)，重启自动清理锁/文件/元数据；独占发布名冲突保留已有文件；ready 文件缺失拒绝启动。

测试中两条 `Request failed; internal details omitted` 是故意注入的发布故障和文件碰撞，预期 500；不包含凭据或路径。测试使用临时目录，结束时关闭服务并清理，不使用真实视频，也不上传外部素材。

`node --check` 检查 src/app.js、src/server.js、public/site.js、public/admin.js；`git diff --check` 无错误。最终另检查缺失凭据的实际命令行启动退出非零。

## 浏览器观察

临时 loopback 服务 `127.0.0.1:31479`，随机临时凭据、临时 DATA_DIR。Orca 内置浏览器 GET `/` 返回 200，显示“视频列表”和“还没有视频。”，console entries=[]。390×844 手机视口观察正常，DOM `innerWidth=390`、`documentElement.scrollWidth=390`；已查看截图。未进行真实视频上传、播放解码、拖动或管理员 Cookie 登录交互验证，不能将 HTTP 合成字节测试写成端到端播放测试。

## 未验证与交接

无可用 Linux WSL、Nginx 或 FFmpeg，未接触 VPS/域名/生产配置。尚需独立测试人员核验 Linux 原生依赖安装、systemd/Nginx 配置语法及实效、HTTPS/续期、真实磁盘满/断电环境、完整备份恢复演练、真实 H.264/AAC 与 WebM 编码在目标浏览器中的播放拖动，以及管理页 Cookie 登录、上传/进度交互。未执行真实 2 GiB 写入；大小边界以缩小配置和 2 GiB 配置上限断言验证。无性能/并发播放负载结论。

独立测试发现缺陷后继续修复；未获得最终批准前保持仅本地，不 push/PR/发布。原项目代码未选择公开分发许可证，参考项目未复制代码。
