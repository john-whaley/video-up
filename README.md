# video-up

## Credential storage and containers

Administrator credentials are never loaded from environment variables. Before the first
network-visible start, stop all writers and run `INITIAL_PASSWORD_FILE=/run/secrets/video-up-password npm run credentials -- initialize /absolute/DATA_DIR`
from an attached TTY; the password comes from a private external secret file and the tool prompts
for the username. Lost-password recovery requires the same stopped/audited state and a replacement
secret file with `npm run credentials -- reset /absolute/DATA_DIR`. Details of
password change, offline recovery, Docker acceptance, backup, restore, upgrade, and rollback are in
[`docs/PASSWORD_DOCKER.md`](docs/PASSWORD_DOCKER.md). Do not add `ADMIN_USERNAME` or
`ADMIN_PASSWORD` back to `.env` or Compose.

## Listener topology

Native and systemd starts default to `LISTEN_MODE=loopback`, which binds only
`127.0.0.1`; `HOST` is ignored and cannot alter the listener. The reviewed container
image explicitly uses the only other accepted value, `LISTEN_MODE=container`, binding
`0.0.0.0` only so a container-network proxy can reach it. This mode is not TLS protection:
the acceptance Compose contract publishes the application only as `127.0.0.1:3000:3000`
and Nginx supplies the HTTPS/HSTS public entrypoint. Do not publish `3000` publicly or use
`docker run -p 3000:3000`; a deployment operator can override image environment or port
mapping, so those commands bypass this deployment contract. Verify with
`docker compose -f compose.acceptance.yaml config`, `docker port <container>`, and
`ss -ltnp` that only loopback owns host port 3000 and that Nginx is the public listener.

简单的单管理员视频站：公开视频列表、浏览器播放和拖动、原文件下载；管理员通过 12 小时安全 Cookie 会话上传。视频流式写入和读取，元数据保存在 SQLite。无转码、多用户、评论、前端构建链或外部数据库服务。

## 本地运行

需要 Node.js **24.x**（使用受支持的最新修复版本）、npm 和本地可写磁盘。

```sh
npm ci
cp .env.example .env
# 编辑 .env 后再启动
npm start
npm test
```

Windows PowerShell 使用 `Copy-Item .env.example .env`。本地测试把 `SQLITE_DIR` 和 `MEDIA_DIR` 设置为不同的绝对路径，并把 `PUBLIC_ORIGIN` 设为 `http://127.0.0.1:3000`；访问该地址。本机 HTTP 使用不带 Secure 属性的 HttpOnly SameSite=Lax Cookie，生产 HTTPS 始终设置 Secure。凭据命令沿用 `DATA_DIR` 参数作为迁移根目录，并读取环境中的 `SQLITE_DIR`/`MEDIA_DIR`；未设置新变量时兼容旧 `DATA_DIR` 布局。上传余量检查按 `MEDIA_DIR` 所在文件系统计算。非绝对路径、非本机 HTTP Origin、未初始化凭据和不合法配置均拒绝启动。不要在命令参数、截图或日志中暴露真实凭据；`.env` 和数据目录不入 Git。

原生扩展 `better-sqlite3` 必须按目标操作系统和 CPU 架构安装；不要把 Windows 的 node_modules 复制到 Linux。若目标没有预编译包，需要 Python 3 和 C/C++ 编译工具。依赖许可证及来源见 [THIRD_PARTY.md](THIRD_PARTY.md)。

## 使用与限制

- `/` 公开列表；`GET /api/videos/:id/stream` 播放；`GET /api/videos/:id/download` 原件下载；所有 ready 视频对所有人公开，ID 不是访问控制。
- `POST /api/auth/login` 接收 `{password}` 并设置 12 小时 HttpOnly SameSite=Lax 会话 Cookie（HTTPS 下带 Secure）；`GET /api/auth/session` 使用会话 Cookie 返回 `200 {"authenticated":true}`，无效或过期会话返回 `401 {"authenticated":false}`，均禁用缓存；`DELETE /api/auth/session` 注销；`POST /api/admin/password` 接收 `{currentPassword,newPassword}` 并撤销所有会话。管理写请求要求匹配 `PUBLIC_ORIGIN` 的 Origin。
- `POST /api/videos` 需要会话，multipart 表单只有一个名为 `file` 的文件字段。登录失败累计 10 次后，该实例所有登录暂停最多 60 秒。
- 管理 HTML 位于静态目录之外，只通过鉴权路由发送；普通路径与编码路径（如 `/%61dmin.html`、`/admin%2ehtml`）同样需要有效会话 Cookie。multipart 部分头依赖 busboy 1.6.0 内建的 16 KiB 字节上限及固定 2000 对计数阈值（阈值后的头不再保留，并非按对数拒绝整个请求）；不承诺可配置的更低头对数限制。
- MP4/WebM，扩展名与 MIME `video/mp4`、`video/webm` 必须匹配；拒绝带目录分隔符或控制字符的文件名。服务端检查有限容器头，不深度解析或保证内容有效。原名仅用于显示/下载，磁盘使用 UUID 唯一名，永不按客户端路径写入，也不覆盖同名视频。
- 推荐 **MP4 / H.264 / AAC**；WebM / VP8 或 VP9 / Opus 的支持取决于浏览器和系统。HEVC 等不保证可播放。MP4/WebM 容器和 MIME 通过校验不代表编码兼容。MP4 索引位置会影响起播速度。无自动转码、修复、缩略图或编码探测；播放失败可下载原件。
- 默认单文件最多 **2147483648 字节（2 GiB）**，超出即失败；总 multipart 请求最多为文件上限 + 65536 字节。一次只处理一个上传，其他已认证上传返回 409。无断点续传，断开需重新上传；100% 上传进度只表示浏览器已发送，收到 201 才算保存成功。网络断开时先检查列表，避免重复上传。
- 默认上传绝对超时 1 小时，Node 请求超时额外 10 秒，HTTP 头 30 秒。反代限制见配置文件；慢于约 0.6 MiB/s 的完整 2 GiB 上传可能超时。停止服务最多等待 10 秒后中断连接，未完成上传会清理/在启动恢复。
- 默认预留 256 MiB 磁盘空间。接收前检查剩余空间：有 Content-Length 按总请求预算、没有长度按最大文件预算估算；该检查是保守估算，无法防止其他进程同时占满磁盘。实际写入、数据库满或配额满返回 507；清理失败会记录不含凭据的通用错误，并在重启时重试。
- 文件发送使用 Express 成熟实现，支持 200、HEAD、单范围/后缀/开放末尾 206、不可满足范围 416；多个范围及不合法 Range 可能被底层库忽略并返回完整 200。下载也支持 Range，无远端代理和内存整文件缓冲。
- 仅支持**单进程、同一台机器、本地文件系统**；不能运行 PM2 cluster、多副本、共享 NFS 或多个 DATA_DIR 写入者。`instance.lock` 阻止第二实例，已死 PID 的锁可回收；PID 被复用、锁损坏或恢复锁残留时会失败关闭，需确认无进程再按部署文档处理。任何其他工具也不得同时改视频目录或 SQLite。

## 持久化和恢复

`SQLITE_DIR/videos.sqlite` 存 ID、原名、类型、大小、创建时间和状态；`MEDIA_DIR/staging/UUID.part` 保存上传中数据，`MEDIA_DIR/files/UUID.ext` 保存原件。先插入 uploading 记录、独占创建临时文件、流式写入、文件 fsync，再用同盘独占硬链接发布（已存在则失败，不覆盖），移除临时名，Linux 上 fsync 目录，最后 SQLite FULL 同步提交 ready 状态。公开端只读 ready 记录。

这不是跨数据库/文件系统的单一事务。崩溃窗口通过恢复处理：启动删除 uploading 记录对应的自有临时/最终文件及符合 UUID 格式的 staging 残留；保留未知文件，不扫描或删除其他文件。ready 文件缺失、类型异常或大小不符会拒绝启动，避免悄悄丢数据，需从一致备份恢复。硬链接要求 staging/files 同一文件系统且支持 link；不允许拆成两个挂载点。断电持久性仍依赖操作系统、磁盘和文件系统正确执行 fsync。

## 配置

|变量|默认/要求|
|---|---|
|LISTEN_MODE|默认 `loopback` 固定绑定 `127.0.0.1`；仅审核过的容器使用 `container`，固定绑定容器内 `0.0.0.0`；不支持任意 HOST 地址|
|PORT|3000|
|SQLITE_DIR / MEDIA_DIR|必须是不同的绝对路径，VPS 分别为 `/var/lib/video-up/sqlite` 和 `/var/lib/video-up/media`；旧 `DATA_DIR` 自动映射至这两个子目录|
|PUBLIC_ORIGIN|必须提供，如 `https://videos.example.com`；无尾部 `/`，必须与浏览器 Origin 一致|
|凭据|不使用环境变量；停止服务后由附接 TTY 执行 `npm run credentials -- initialize DATA_DIR`，丢失密码使用 `reset DATA_DIR`；命令读取 `SQLITE_DIR`/`MEDIA_DIR` 并与服务定位同一数据库|
|健康检查|`/healthz` 仅表示 Node 进程存活；`/readyz` 额外执行 SQLite 最小只读查询，存储不可用时返回 503|
|MAX_UPLOAD_BYTES|2147483648；可缩小，不可增大|
|UPLOAD_TIMEOUT_MS|3600000；100–86400000 毫秒；改变后同步评估反代及前端 1 小时超时|
|MIN_FREE_BYTES|268435456；非负整数|

部署、HTTPS、启停、升级、回滚和备份步骤见 [docs/VPS.md](docs/VPS.md)。开发测试使用临时目录、合成容器头和故障注入，不能替代真实编码浏览器测试或 Linux 反代部署验证；当前证据见 [docs/VALIDATION.md](docs/VALIDATION.md)。
