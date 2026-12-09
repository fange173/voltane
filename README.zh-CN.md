# 油电簿 Voltane

[English](README.md) | [中文](README.zh-CN.md)

> 一车两能，一本算清。自托管的油电混动用车账本：记录加油、充电和用车花费，算准混动车的油耗和电耗。

## 功能

- **混动能耗算得准**：把油箱和电池当作「库存」，同一段里程同时给出 L/100km 和 kWh/100km、每公里成本、等效油耗、电能占比。满到满、SOC 读数、油表读数统一计算。
- **自动校准电量**：根据充电记录学习「每 1% 电量对应多少度电」，不需要知道电池实际容量和充电损耗。
- **哨兵 / 静置耗电单独统计**：「状态快照」记录停车前后的电量，行驶能耗和含静置的综合能耗分开显示；异常段自动提示，可打标签或排除。
- **中途接入、记录不全也能用**：新车向导支持「已经开了一段时间」；历史汇总按合计补录；漏记自动识别、一键补录；结果按 A 精确 / B 估算 / C 粗略 / D 不足 分级回退，从不报错。
- **多人共享一辆车**：车主 / 共同记录 / 只看三种角色，邀请码或邀请链接加入，记录署名、动态、并发修改冲突提示、重复记录提醒。
- **记得快**：三填二自动算、加满自动算油量、峰谷电价自动算电费、常用地点、同上次、两步记充电、草稿恢复、离线保存联网同步。
- **统计**：能耗趋势、花费构成与月度走势、油价电价走势、里程、用车日历与月报、年度报告。
- **提醒**：保险、年检、保养、轮胎等，按日期和 / 或里程，哪个先到算哪个；完成后按实际日期和里程顺延。
- **数据**：CSV / JSON 导出、JSON 导入（可整批撤销）、回收站、每日自动备份、后台备份与恢复。
- **PWA**：可添加到主屏幕，长按图标直接记加油 / 充电。

## 技术栈

| 层 | 选型 |
|---|---|
| 后端 | Python 3.11 · FastAPI · SQLAlchemy 2 · SQLite（WAL） |
| 前端 | 原生 ES Module，零构建；自绘 SVG 图表；PWA |
| 部署 | Docker（amd64 / arm64）· docker compose |
| CI | GitHub Actions → Docker Hub `fange173/voltane` |

## 快速开始

```bash
git clone https://github.com/fange173/voltane.git && cd voltane
# 首次安装创建私有密钥；升级时沿用原有强密钥，不覆盖已有 .env。
test -e .env || (umask 077; set -C; printf 'SECRET_KEY=%s\n' "$(openssl rand -hex 32)" > .env)
docker compose up -d
```

浏览器打开 `http://<NAS-IP>:8086`，默认账号 `admin / admin123`，登录后请在「我的」里修改密码。

在外面加油、充电时需要能访问到 NAS：建议配合 Tailscale / ZeroTier，或 HTTPS 反向代理（反代后把 `COOKIE_SECURE`、`TRUST_PROXY_HEADERS` 设为 `true`）。PWA 和定位只在 HTTPS 下可用；连不上时记录会先存在手机上，联网后自动同步。

## 本地开发

```bash
python3.11 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
DATABASE_URL=sqlite:///./data/dev.db .venv/bin/python scripts/seed_demo.py   # 可选：生成演示数据
DATABASE_URL=sqlite:///./data/dev.db .venv/bin/uvicorn app.main:app --env-file .env --reload --reload-dir app \
  --reload-include '*.js' --reload-include '*.css' --reload-include '*.html' --port 8136
.venv/bin/pytest -q && node scripts/smoke-modules.mjs && node --test scripts/test-*.mjs
```

静态资源的内容指纹在进程启动时生成；不使用自动重载时，修改资源后需重启服务。可在浏览器 Performance 的 User Timing 中查看 `voltane:home-cached-visible`（有授权缓存时）、`voltane:home-current-visible`、`voltane:add-to-form-interactive` 和 `voltane:records-interactive`，分别衡量账本可见、数据更新、记账可输入和列表可操作；这些计时不会上传。

## 备份

- 每天凌晨 3 点后自动备份到 `data/backups/`，保留 `BACKUP_KEEP` 份。
- 管理后台可以下载当前备份、从备份恢复（恢复前会自动再备份一次）。

## 许可

MIT

## 迁移与离线记录

单车JSON v2可迁移记录、费用、历史汇总、提醒以及两端记录均在文件内的区间标记。区间会映射到新记录ID；如果目标记录或车辆参数改变了区间是否生效，整批拒绝，不会悄悄改变统计。记录人按目标车辆成员的用户名匹配，找不到时只保留历史署名，不新增账号或权限。仍支持v1；老文件没有的署名、标记无法补回。单车导入不替换车辆参数、成员、常用地点和整库审计，请用SQLite备份做整库恢复。

首次在线登录并加载车辆后，HTTPS（或localhost）下的PWA会缓存应用外壳和本机填表所需的最少信息；Service Worker 不缓存 API 响应或令牌。在线概览会在本机保留最近摘要（含最近条目），仅在服务端确认账号和车辆权限后复用；退出登录或确认撤权会清理对应摘要。断网冷启动不展示历史账本，可为上次账号记草稿、查看待同步记录；退出登录会移除离线入口。重新联网后按当前账号与车辆权限提交，无法提交的记录保留在本机。在「记录」或「我的 → 本机待同步记录」可编辑重试、移除或导出副本。导出的本机队列不是单车迁移文件。共享设备请及时退出；清除网站数据会清除本机草稿与队列。
