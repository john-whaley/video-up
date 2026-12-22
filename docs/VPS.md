# Linux VPS 运维示例

这些是待人工执行的示例，本轮未对 VPS、域名或生产服务做任何修改。适用 Debian/Ubuntu + systemd、本地 ext4 等支持硬链接/fsync 的持久磁盘、单实例。先准备域名 A/AAAA 指向 VPS（没有可用 IPv6 就不要保留错误 AAAA），开放 80/443，不公开 3000。Node 24 使用官方受支持修复版本，核对官方校验值；本文不通过远程 shell 安装脚本安装 Node。确认 `node --version` 为 v24.x 且 `command -v node` 与 service 的 `/usr/bin/node` 相符，否则修改 ExecStart。

## 初次安装（仅在最终部署批准后）

```sh
sudo apt update
sudo apt install nginx certbot ca-certificates
# 无对应 better-sqlite3 预编译包时才需要：
# sudo apt install build-essential python3
sudo useradd --system --home /var/lib/video-up --shell /usr/sbin/nologin video-up
sudo install -d -o video-up -g video-up -m 700 /var/lib/video-up
sudo install -d -m 755 /opt/video-up/releases
```

将**已审阅的本地版本**源文件及 package-lock.json 放入 `/opt/video-up/releases/版本号`，不包含 .env、data、node_modules 或测试视频；不假设本地未发布版本已存在远端。以普通部署账号在该版本目录执行 `npm ci --omit=dev`、`npm test`，不要运行 Windows 安装好的原生模块。源代码和 node_modules 由部署账号/管理员持有，运行用户只读。建立 `/opt/video-up/current` 符号链接指向版本目录。

```sh
sudo install -m 600 /dev/null /etc/video-up.env
sudoedit /etc/video-up.env
```

环境文件只填入 `.env.example` 的非秘密变量：PORT=3000、SQLITE_DIR=/var/lib/video-up/sqlite、MEDIA_DIR=/var/lib/video-up/media、PUBLIC_ORIGIN=https://实际域名。原生/systemd 固定 `LISTEN_MODE=loopback` 并只绑定 `127.0.0.1`：单元调用独立 `server-native.js`，它在读取 `/etc/video-up.env` 后强制覆盖 `LISTEN_MODE`，故环境文件中的 `LISTEN_MODE=container` 或 HOST 无法覆盖。不要在环境文件、argv、日志、Web 根目录、Git 或交付包中放管理员凭据；服务停止且尚未公网开放时，以 video-up 运行账户附接 TTY 执行 `npm run credentials -- initialize /var/lib/video-up`。丢失密码时先停止服务、审计没有其他 writer/instance.lock，再用同一受控 TTY 执行 `npm run credentials -- reset /var/lib/video-up`。凭据工具使用环境中的 SQLITE_DIR/MEDIA_DIR；DATA_DIR 是服务锁和旧布局迁移根目录，未设置新变量时才映射为 sqlite/media 子目录。EnvironmentFile 仅使用 systemd 支持的 `KEY=value` 语法，含特殊字符时正确引用，勿使用 shell 表达式。

```sh
sudo cp deploy/video-up.service /etc/systemd/system/video-up.service
sudo systemctl daemon-reload
sudo systemctl enable --now video-up
sudo systemctl status video-up
curl --fail http://127.0.0.1:3000/readyz
```

服务写 `/var/lib/video-up` 下的 SQLITE_DIR、MEDIA_DIR 及锁，`UMask=0077`，不以 root 运行。DATA_DIR 及默认 sqlite/media 子目录会收紧为 0700；显式配置的 SQLITE_DIR/MEDIA_DIR 父目录由运维方管理，程序保留其权限，media 下 files/staging 子目录收紧为 0700，SQLite 主文件收紧为 0600。若更改这些路径，需同步修改 service 的 ReadWritePaths 和属主。磁盘不足或原生模块加载失败时查看 `journalctl -u video-up`，程序不记录 Cookie、认证头或原文件上传内容。

不要把应用 3000 端口发布到公网：Nginx 应连接 `127.0.0.1:3000` 并独占公网 80/443 TLS/HSTS 入口。容器模式只为容器网络反代所需；`docker run -p 3000:3000` 或改写 Compose ports/LISTEN_MODE 可绕过此契约，必须禁止。部署验收检查 `ss -ltnp | grep :3000`、`docker port <container>`（如使用 Docker）和 `nginx -T`，确认 3000 只绑定 loopback，Nginx 配置仍代理 loopback。

## Nginx 和 HTTPS

先将 `deploy/nginx-http.conf` 的域名全部替换，再安装为 `/etc/nginx/sites-available/video-up` 并启用该站点；不要覆盖本机其他站点。若域名已被其他站点使用，先人工核对冲突。该 bootstrap 只允许 ACME，其余返回 404，避免登录凭据在 HTTP 上传输。

```sh
sudo install -d -m 755 /var/www/letsencrypt
sudo ln -s /etc/nginx/sites-available/video-up /etc/nginx/sites-enabled/video-up
sudo nginx -t
sudo systemctl reload nginx
sudo certbot certonly --webroot -w /var/www/letsencrypt -d videos.example.com
```

取得证书后，把站点内容换成修改过实际域名的 `deploy/nginx.conf`，核对证书路径、`nginx -t` 成功后 reload。配置用 HTTP 308 跳转到 HTTPS、TLS 1.2/1.3，关闭上传和响应缓冲，保留 Range/If-Range/Origin/Authorization 到应用；不使用 proxy_cache，不配置数据目录 alias。Nginx 默认 access log 不含 Authorization；不要添加它。请求大小上限 2147549184 字节，若缩小应用上限也可缩小反代上限（仍保留 65536 表单预算）。

```sh
sudo nginx -t
sudo systemctl reload nginx
sudo certbot renew --dry-run
```

确认发行版启用了 certbot.timer，并配置续期成功后 reload Nginx 的 deploy hook，例如 `/etc/letsencrypt/renewal-hooks/deploy/reload-nginx`（root 所有、可执行，内容为 `#!/bin/sh` 换行 `systemctl reload nginx`）。检查 `systemctl list-timers` 和 HTTPS 证书到期时间，不能仅凭首次签发成功就认为续期有效。

公网验证列表、未授权上传的 401、HTTPS 管理页、上传进度、公开播放拖动与原件下载。用已上传的测试 ID 验证：

```sh
curl -I https://videos.example.com/media/实际ID
curl -i -H 'Range: bytes=0-15' https://videos.example.com/media/实际ID
curl -i -H 'Range: bytes=999999999999-' https://videos.example.com/media/实际ID
```

分别预期 200、206 + Content-Range、416 + `Content-Range: bytes */大小`。测试编码用已知 H.264/AAC MP4 在目标浏览器验证拖动；不要误把合成测试头文件当成可播放视频。真实素材上传需要用户明确许可。

## 启停、升级、回滚

```sh
sudo systemctl stop video-up
sudo systemctl start video-up
sudo systemctl restart video-up
sudo systemctl status video-up
sudo journalctl -u video-up -n 100 --no-pager
```

升级前审阅变更/数据格式兼容性，先停止上传并 `systemctl stop video-up`，完成下面的一致备份。在新 release 目录 `npm ci --omit=dev`、`npm test`，保留旧 release；更新 current 指向新版本后 start，验证 readyz、列表、Range、一次授权上传/下载。失败就 stop、恢复旧 current；若涉及不兼容数据库迁移，必须同时恢复升级前数据备份，不能只回滚程序。首版创建 schema，无自动破坏性迁移。不要把包管理升级、系统升级和程序升级混成一次无法定位的操作。

## 备份与恢复

不在线直接复制一个 SQLite 主文件。单管理员的简单可靠流程：停止服务，确认已停止，然后一起备份 DATA_DIR（含锁）及 SQLITE_DIR/MEDIA_DIR（含 videos.sqlite 及可能存在的 -wal/-shm、files/staging）和对应源代码版本；数据库仅含密码哈希，密码本身从不进入环境文件或备份。备份放在其他磁盘/主机并限制权限。

```sh
sudo systemctl stop video-up
sudo systemctl is-active video-up   # 预期 inactive，退出码非 0 正常
sudo install -d -m 700 /srv/video-up-backups
sudo tar -C /var/lib -czf /srv/video-up-backups/video-up-YYYYMMDD-HHMM.tgz video-up
sudo chmod 600 /srv/video-up-backups/video-up-YYYYMMDD-HHMM.tgz
sudo systemctl start video-up
```

示例时间戳必须换成唯一值，不能覆盖以前备份。定期做恢复演练：在服务停止状态把当前数据目录移至明确的保留位置，在新的空目录恢复 tar，设置 owner=video-up 和私有权限，确认没有其他进程使用数据目录后移除备份中可能存在的 `instance.lock` 和空 `lock-recovery` 目录，再启动相同版本，核对列表、文件数、大小和抽样下载内容。不要把备份解压到运行中的 DATA_DIR，也不要在未经核实的路径执行递归删除。

正常崩溃会自动回收死 PID 锁并清理 uploading 残留。如果 PID 被复用、锁文件损坏、锁恢复时再次崩溃留下 lock-recovery，程序会拒绝启动。先 stop 服务并用进程列表确认没有任何 video-up Node 进程，核对 DATA_DIR 的绝对路径后，仅移除该目录的 instance.lock 和空 lock-recovery；不要删除 SQLite 或 files。ready 文件丢失/大小不符必须调查并恢复备份，不能随手删除元数据绕过检查。

## 尚需目标环境验证

本机为 Windows，未安装可用 Linux WSL、Nginx 或 FFmpeg。本轮不修改 VPS，因此 native 模块在目标架构安装、systemd 限制、Nginx 配置语法/缓冲行为、Certbot 签发续期、Linux fsync 和实际浏览器编码播放均需独立验证。磁盘不足目前使用明确错误注入验证，不等于真实满盘/断电演练。
