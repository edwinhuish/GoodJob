# GoodJob CRM 3.6.1 安装与更新说明

## 真实物流查询

发货管理中的「真实查询」会由 backend 调用 17TRACK API，返回承运商实际提供的最新扫描位置和轨迹。物流服务通常不会返回收货人的精确门牌地址，界面中的「收货地址」仍来自 CRM 发货单或关联单据，不能把两者混为一谈。

申请 Token 后，登录 CRM，在「系统设置 → 物流查询」选择「17TRACK 真实轨迹」并填写 Token，
点击保存即可生效，无需重启服务。未填写 Token 时应用仍可正常运行，点击真实查询会提示未配置。

不要把 Token 写入 `.env`、前端代码、Compose 文件、公开仓库或聊天记录。

这是 GoodJob CRM 的最小 Docker 部署包。安装包只包含部署脚本和 Compose 配置，服务器会从 GHCR 仓库拉取三个镜像，不包含源码、数据库备份或业务数据。

## 1. 固定信息

```text
版本：3.6.1
前端域名：https://crm.nanmianyun.com
宿主机内部入口：http://127.0.0.1:4188
项目名：goodjobcrm
数据目录：/opt/goodjobcrm/shared
```

公开镜像（由 GitHub Release workflow 推送，版本号与 git tag 一致）：

```text
ghcr.io/edwinhuish/goodjob-backend:3.6.1
ghcr.io/edwinhuish/goodjob-communication:3.6.1
ghcr.io/edwinhuish/goodjob-gateway:3.6.1
```

这三个包首次创建时是私有的。把 GitHub Packages 中的包访问权限改为 Public 后，服务器端**不需要执行 `docker login`**；若保持私有，需要先在服务器上 `docker login ghcr.io`。

首次全新安装会创建 1 个超级管理员和 50 个团队管理员：

```text
超级管理员：`.env` 中的 `INITIAL_ADMIN_EMAIL` / `INITIAL_ADMIN_NAME`，初始密码见
/opt/goodjobcrm/shared/secrets/initial_admin_password
50 个团队管理员凭据：/opt/goodjobcrm/shared/secrets/admin_credentials.tsv
```

50 个团队管理员账号为 `beta-admin-01@goodjob-crm.com` 到 `beta-admin-50@goodjob-crm.com`，分别对应 `beta-001` 到 `beta-050` 团队。密码由服务器首次配置时随机生成，不写入镜像、SVN 或部署包。首次登录后立即修改密码；已有数据库更新时，脚本只会补齐缺失账号，不会覆盖已有密码。

## 2. 安装前检查

服务器建议准备：

- Linux x86_64；
- Docker Engine 和 Docker Compose v2；
- 至少 10 GiB 可用磁盘；
- 至少 2 GiB 可用内存，低内存测试环境必须使用下方的低内存开关；
- 域名 `crm.nanmianyun.com` 的 DNS A 记录指向服务器公网 IP；
- 宝塔中已创建 `crm.nanmianyun.com` 网站，并已准备该域名证书；
- 防火墙允许 80/tcp、443/tcp。不要对公网开放 3306、3100、4188。

尚未安装 Docker 的 Ubuntu 服务器，可在解压后的部署包目录执行：

```bash
sudo ./install-docker-ubuntu.sh
```

该脚本安装 Docker Engine、Compose v2 与 Subversion。镜像由 CI 构建并推送到 GHCR，
服务器只负责拉取，不需要在服务器上编译源码。

查看已有资源：

```bash
docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Ports}}\t{{.Status}}'
docker network ls
docker volume ls
ss -lntp
free -h
df -h
```

## 3. 上传安装包

本机执行上传（在存放安装包的目录下执行），不能在服务器终端执行本机路径：

```bash
scp \
  "dist-packages/GoodJob-CRM-Registry-3.6.1.tar.gz" \
  "dist-packages/GoodJob-CRM-Registry-3.6.1.tar.gz.sha256" \
  root@服务器公网IP:/root/
```

服务器上校验并解压：

```bash
cd /root
sha256sum -c GoodJob-CRM-Registry-3.6.1.tar.gz.sha256
tar -xzf GoodJob-CRM-Registry-3.6.1.tar.gz
cd GoodJob-CRM-Registry-3.6.1
chmod +x *.sh
```

校验必须显示：

```text
GoodJob-CRM-Registry-3.6.1.tar.gz: OK
```

## 4. 首次配置

部署只有一份 `.env`。首次执行 `./install.sh` 时会以仓库根的 `.env.example` 为模板，
自动生成 `/opt/goodjobcrm/shared/.env`；需要调整时直接编辑这个文件，填入以下几项：

```text
DOMAIN=crm.nanmianyun.com
PUBLIC_SCHEME=https
PUBLIC_ORIGIN=https://crm.nanmianyun.com
SESSION_COOKIE_SECURE=true
INITIAL_ADMIN_EMAIL=admin@goodjob.com
INITIAL_ADMIN_NAME=GoodJob Admin
```

数据库密码、JWT 密钥等运行密钥由 `generate-secrets.sh` 自动生成并写入 `.env` 与
`/opt/goodjobcrm/shared/secrets`，不要复制、上传或公开这个目录。MySQL 内存上限等容器调优
在 `deploy/docker/docker-compose.yml` 中修改，不写进 `.env`。

物流查询（17TRACK Token）等业务配置登录 CRM 后在「系统设置」里修改，保存即生效，无需重启。

## 5. 预检与首次启动

先执行预检：

```bash
./preflight.sh
```

如果只提示可用内存低于 2 GiB，但确认服务器允许继续，必须在同一个终端会话执行：

```bash
export GOODJOB_ALLOW_LOW_MEMORY=true
./preflight.sh
```

预检通过后启动：

```bash
./install.sh
```

安装脚本会拉取三个 `3.6.1` 镜像、创建 GoodJob 专属网络和数据卷、启动 MySQL 8.4、执行幂等迁移、创建首次超级管理员和 50 个团队管理员、启动三个应用容器并检查健康状态。

查看状态：

```bash
./manage.sh status
docker ps --filter name=goodjobcrm \
  --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}'
```

内部健康检查：

```bash
curl -fsS http://127.0.0.1:4188/api/health
```

正常结果包含：

```json
{ "ok": true, "store": "mysql" }
```

## 6. 宝塔 Nginx 反向代理

只修改 `crm.nanmianyun.com` 这个 GoodJob 专属网站，不要修改其他网站、全局 Nginx 配置或其他项目的 server 块。

先找到实际配置文件：

```bash
grep -RnlE '^[[:space:]]*server_name[[:space:]]+crm\.nanmianyun\.com([[:space:]]|;)' \
  /www/server/panel/vhost/nginx 2>/dev/null
```

确认文件内容中的 `server_name` 是：

```nginx
server_name crm.nanmianyun.com;
```

编辑该网站的 HTTPS `server { ... }` 配置，在其中加入下面两个 location。`^~ /assets/` 必须保留，用于绕过宝塔旧的 JS/CSS 正则规则：

```nginx
location ^~ /assets/ {
    proxy_pass http://127.0.0.1:4188;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 300s;
}

location / {
    proxy_pass http://127.0.0.1:4188;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 300s;
}
```

如果配置中已经存在 `location /`，不要增加第二个同名块，应将原 `location /` 内容替换为上面的版本。原网站的 SSL、证书、日志、`.well-known` 和其他域名配置不要改动。

修改前备份，检查通过后再重载：

```bash
cp -a /www/server/panel/vhost/nginx/实际配置文件 \
  /root/crm.nanmianyun.com.conf.bak.$(date +%Y%m%d%H%M%S)

nginx -t && systemctl reload nginx
```

若服务器的 Nginx 命令不在 PATH，使用：

```bash
/www/server/nginx/sbin/nginx -t && systemctl reload nginx
```

`nginx -t` 失败时不要 reload，先恢复刚才的站点配置备份。

## 7. 上线验收

先绕过公网 DNS 检查 Nginx 的域名匹配：

```bash
curl -I http://127.0.0.1 -H 'Host: crm.nanmianyun.com'
curl -kI https://127.0.0.1 -H 'Host: crm.nanmianyun.com'
```

检查 API 反代：

```bash
curl -kfsS https://127.0.0.1/api/health \
  -H 'Host: crm.nanmianyun.com'
```

检查前端 JS 资源，必须返回 `200`：

```bash
curl -kI https://127.0.0.1/assets/index-CA-XoN24.js \
  -H 'Host: crm.nanmianyun.com'
```

最后打开：

```text
https://crm.nanmianyun.com
```

超级管理员登录：

````text
使用 `.env` 中 `INITIAL_ADMIN_EMAIL` 对应的邮箱和初始密码（见
`/opt/goodjobcrm/shared/secrets/initial_admin_password`）

50 个团队管理员的账号密码：

```bash
column -t -s $'\t' /opt/goodjobcrm/shared/secrets/admin_credentials.tsv
````

````

如果浏览器仍显示旧页面，Mac 使用 `Command + Shift + R`，Windows 使用 `Ctrl + F5`。

### MySQL binlog 必须关闭

本项目要求 MySQL 关闭 binlog。MySQL 8.0 起 binlog 默认开启，所以 `docker-compose.yml` 给 mysql
加了 `--disable-log-bin`，安装/升级脚本在迁移后会验收 `@@log_bin`，后端和迁移程序启动时也会检查，
生产环境发现开启会拒绝启动。手动确认：

```bash
cd /opt/goodjobcrm/current/deploy
docker compose --project-name goodjobcrm --env-file /opt/goodjobcrm/shared/.env -f docker/docker-compose.yml \
  exec -T mysql sh -c 'MYSQL_PWD="$(cat /run/secrets/mysql_root_password)" mysql -uroot -e "SELECT @@log_bin"'
````

返回 `0` 表示已关闭。旧版本部署过的服务器，升级后数据卷里还会留下以前的 `binlog.0000xx` 文件，
它们不再被使用，确认 `@@log_bin` 为 0 后可以删除以释放磁盘：

```bash
docker compose --project-name goodjobcrm --env-file /opt/goodjobcrm/shared/.env -f docker/docker-compose.yml \
  exec -T mysql sh -c 'ls -lh /var/lib/mysql/binlog.* 2>/dev/null; rm -f /var/lib/mysql/binlog.[0-9]* /var/lib/mysql/binlog.index'
```

## 8. 日常管理

```bash
cd /root/GoodJob-CRM-Registry-3.6.1
./manage.sh status
./manage.sh logs 200
./manage.sh restart
./manage.sh stop
./manage.sh start
```

`stop` 只停止 GoodJob 容器，不会停止其他项目。不要执行：

```bash
docker compose down -v
```

`-v` 会删除 GoodJob 数据卷。

## 9. 备份与更新

手动备份：

```bash
./backup.sh
```

备份目录：

```text
/opt/goodjobcrm/shared/backups
```

以后发布新业务版本时，可以直接通过宝塔计划任务更新，不必再次上传最小部署包。

首次安装成功后，`install.sh` 会自动创建：

```text
/opt/goodjobcrm/ops/runtime/
```

`runtime/` 内是本版本 `deploy/` 的完整副本，包根目录下的 `manage.sh`、`backup.sh`、
`install.sh` 等入口脚本都会转发到其中的对应脚本执行。

如果当前服务器是在加入此入口前安装的旧版本，先在当前部署包目录执行一次：

```bash
install -d -m 0700 /opt/goodjobcrm/ops /opt/goodjobcrm/ops/runtime/deploy
cp -a ./deploy/. /opt/goodjobcrm/ops/runtime/deploy/
```

在宝塔“计划任务”中添加 Shell 脚本任务，任务类型选择“Shell 脚本”，脚本内容填写：

```bash
/opt/goodjobcrm/ops/runtime/deploy/update-from-svn.sh >> /opt/goodjobcrm/shared/baota-update.log 2>&1
```

执行用户选择 `root`，周期选择“手动执行”或按你的发布节奏设置；结果在计划任务日志或
`/opt/goodjobcrm/shared/baota-update.log` 查看。

入口 `update-from-svn.sh` 会 `svn update` 拉取源码与部署配置，按
`packages/frontend/package.json` 的版本号从 GHCR 拉取对应镜像，然后备份 MySQL、上传文件和 Communication 媒体，执行迁移、
健康检查和应用回退；不会在服务器上编译，也不会执行 `docker compose down -v` 或删除 GoodJob 数据卷。
服务器需能访问 GHCR；若镜像仓库为私有，请先执行 `docker login ghcr.io`。

也可以不使用 SVN，直接下载新版本的部署包，解压后在包目录执行更新（见下节）。

```bash
export GOODJOB_ALLOW_LOW_MEMORY=true
./install.sh
```

例如更新到 `3.6.2`：

```bash
cd /root/GoodJob-CRM-Registry-3.6.2
./install.sh
```

更新脚本会拉取三个新镜像、先备份 MySQL、执行数据库迁移并启动新容器。数据保存在 MySQL Docker 卷和 `/opt/goodjobcrm/shared`，正常更新不会删除业务数据。

如果之前手动调整过 MySQL 内存，更新前确认 `deploy/docker/docker-compose.yml` 中 MySQL 服务的
内存上限（`deploy.resources.limits.memory`）仍符合预期，例如 `768m`。容器调优不写在 `.env` 中。

应用镜像回滚：

```bash
./rollback.sh
```

数据库恢复属于破坏性操作，只能在确认备份和恢复点后执行：

```bash
./restore.sh /opt/goodjobcrm/shared/backups/具体时间戳
```

## 10. 常见问题

### 预检提示内存不足

确认 MySQL 当前限制：

```bash
docker stats --no-stream goodjobcrm-mysql-1
```

测试环境继续安装：

```bash
export GOODJOB_ALLOW_LOW_MEMORY=true
./install.sh
```

如果 MySQL unhealthy，先检查：

```bash
docker inspect goodjobcrm-mysql-1 \
  --format 'status={{.State.Status}} health={{.State.Health.Status}} oom={{.State.OOMKilled}}'
docker logs --tail 100 goodjobcrm-mysql-1
```

### 前端 JS 返回 404

直连 Gateway：

```bash
curl -I http://127.0.0.1:4188/assets/index-CA-XoN24.js
```

如果直连是 `200`、域名访问是 `404`，说明宝塔旧的 JS/CSS location 抢先匹配，检查第 6 节的 `location ^~ /assets/`。

### 登录提示账号或密码错误

`INITIAL_ADMIN_EMAIL` 和初始密码只对空数据库首次初始化生效，50 个团队管理员凭据只在服务器首次配置时生成并保存。更新镜像不会覆盖已有用户或密码。不要删除数据卷；先检查 `/opt/goodjobcrm/shared/secrets/admin_credentials.tsv`，再使用已知管理员修改密码。

### 4188 无法从公网访问

这是设计行为。4188 只监听 `127.0.0.1`，公网访问必须经过宝塔 Nginx 的 80/443 反向代理。

### 安装包需要登录 GHCR 吗

包设为 Public 时不需要，直接执行 `./install.sh` 或更新脚本即可拉取。包为私有时需先登录：

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u <GitHub 用户名> --password-stdin
```
