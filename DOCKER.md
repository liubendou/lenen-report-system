# Docker 镜像部署说明

应用无 npm 运行时依赖（纯 Node 内置模块），构建镜像仅需将源码打包进 Node 基础镜像。

## 前提
- 服务器已安装 Docker（含 Docker Compose）
- 本目录完整拷贝到服务器（含 `Dockerfile`、`docker-compose.yml`、`package.json`、`lib/`、`public/`、`deploy/`、`server.js`、`backup.js`）
- 宿主机 `./data` 目录需允许容器内 `node` 用户（UID `1000`）读写：`mkdir -p data && chown 1000:1000 data`

## 方式一：docker compose（推荐）
```bash
cd lenen-report-system
mkdir -p data && chown 1000:1000 data
docker compose up -d --build
docker compose logs -f
```
浏览器在内网访问 `http://<内网IP>:8800`，初始账号 `admin / change-me-on-first-login`，首登强制改密。

## 方式二：纯 docker 命令
```bash
docker build -t lenen-checkin:2.0.0 .
docker run -d --name lenen --restart unless-stopped \
  -p 127.0.0.1:8800:8800 \
  -v "$PWD/data:/app/data" \
  lenen-checkin:2.0.0
```
> **安全提醒**：系统包含学生身份证号与证件照等敏感个人信息，**请勿将 8800 端口直接暴露到公网**。推荐仅在内网或 VPN 中使用；若确需远程访问，请绑定 `127.0.0.1:8800`，前置 **HTTPS 反向代理（如 Nginx/Caddy）+ 访问白名单/VPN**，并在容器环境变量中开启 `LENEN_HTTPS=1` 与 `LENEN_TRUST_PROXY=1`。

## 数据与运维
- **数据目录**：全部数据（SQLite 库、照片、错误日志、自动备份）都在 `/app/data`（对应宿主机 `./data`）
- **手动备份**：`docker exec lenen node backup.js`（写入 `data/backups/`，上海时区命名，保留最近 30 份）
- **重置校长密码**：`docker exec -e LENEN_ADMIN_PW='你的新强密码' lenen node deploy/reset-admin.js`
- **健康检查**：`curl -s http://127.0.0.1:8800/api/health`（会同时探测 SQLite 连通性）
- **常用命令**：
  ```bash
  docker compose ps
  docker compose restart
  docker compose down   # 仅删容器，./data 保留
  ```

## 无法访问的排查顺序
1. 检查容器状态与健康检查：`docker compose ps`
2. 检查本机监听：`curl -s http://127.0.0.1:8800/api/health`
3. 检查宿主机 `data/` 权限是否为 UID 1000 可写：`docker compose logs --tail=50`
4. 检查内网防火墙或 VPN/反向代理转发规则是否放行到本机 8800 端口
