# 青屿 · Qingyu

青屿是 [Monitor](https://github.com/monitor-probe/monitor) 公开状态页的翡翠绿主题。首页用点状世界地图展示节点分布，搭配可点击的总览卡片与节点卡片／列表；点开节点即可查看资源趋势、线路延迟与流量配额。支持浅色、深色和移动端，不依赖 WebGL 地球或在线地图资源。

[下载最新版 v0.2.51](https://github.com/allen0039/monitor-theme-Qingyu/releases/latest) · [更新日志](CHANGELOG.md) · [问题反馈](https://github.com/allen0039/monitor-theme-Qingyu/issues)

![青屿首页：点状世界地图、地区在线状态、四张总览卡与节点延迟读数](preview.webp)

*截图使用 Monitor 官方模拟节点。流量、费用和延迟均为演示数据，拍摄时关闭了访客定位，未接入真实主控。*

## 安装

在已启用公开页的 Monitor 主控中，打开后台「主题」：

- **从 GitHub 安装**：粘贴 `https://github.com/allen0039/monitor-theme-Qingyu`（Monitor hub 1.3.2 起支持此入口）。
- **上传安装包**：从 [Release](https://github.com/allen0039/monitor-theme-Qingyu/releases/latest) 下载 `theme.tar.gz` 后上传。不要上传 GitHub 自动生成的 **Source code** 压缩包。

安装后选择「青屿 · Qingyu」，刷新公开首页。主题通过 Monitor 的同源接口读取数据，无需额外 API Key；后台仍使用 `/admin`。

若下载了 `theme.tar.gz.sha256`，可在两个文件所在目录运行 `sha256sum -c theme.tar.gz.sha256`（Linux）或 `shasum -a 256 -c theme.tar.gz.sha256`（macOS）。手动解压时，将 `theme.json` 和 `dist/` 直接放在主控主题目录下的 `qingyu/` 中。

### 从旧版升级

从 v0.2.16 起安装标识为 `qingyu`。已使用该标识的版本可直接覆盖升级。更早版本会与新主题并存，切换到「青屿 · Qingyu」后需重新填写后台主题设置。同一站点、同一浏览器中的配色、总览、汇率、访客缓存和延迟平滑偏好会自动迁移。

## 主要功能

| 区域 | 可以查看或调整 |
| --- | --- |
| 点状世界地图 | 地区节点数、在线状态、实时上下行和延迟采样覆盖。地区列表支持滚轮、触摸和键盘滚动，地图保留全部地区标记。 |
| 首页总览 | 默认显示服务器状态、实时吞吐、剩余价值、本月流量；点卡片查看异常节点、排行、30 天待续费或流量明细。支持更换指标、排序和切换统计范围。 |
| 节点卡片／列表 | 支持分组、搜索、排序、离线后置和四种卡片尺寸。显示资源占用、速率、流量、到期提醒与公开备注。WebSocket 断开后回退到 HTTP 轮询。 |
| 节点详情 | 从首页进入 `#/node/节点ID`，查看 CPU、内存、硬盘、网络速率趋势，以及多线路延迟、窗口丢包率和流量配额。返回首页时恢复筛选、视图和滚动位置。 |
| 费用与流量 | 查看公开费用汇总和个人计算器，支持币种转换和按节点筛选；今日流量只在统计范围内数据完整时显示。费用为剩余价值估算，不代表退款余额。 |

v0.2.51 让地图的平均延迟在全部可采节点采集完成后才显示，采集期间提示进度，不再用部分读数给出半截均值。地图会低优先预取屏幕外的地区节点，主控限流时自动暂停延迟请求。v0.2.50 起，首页、地图和详情中的 **0–90 ms** 低延迟统一为随浅色／深色主题变化的翡翠绿，与 **91–180 ms** 浅绿档区分。详情可选平滑延迟曲线，只影响绘制，不改变原始读数或丢包率；长时间缺测和明确超时仍会断开。

## 设置与隐私

- **站点默认值**在 Monitor 后台「主题」中配置；**个人偏好**在首页右上角「显示设置」中调整，保存在当前浏览器，可随时恢复站点默认。
- 个人设置不能重新开启站点已关闭的费用、个人计算器或延迟功能。节点权限、私有字段和接口访问由 Monitor 主控决定。
- 启用访客气泡时，浏览器向 ip.sb 查询网络出口，失败时回退到 ipwho.is。关掉「显示底部访客气泡」后不发起定位请求。
- 费用功能需要时向 Frankfurter 或 open.er-api 获取汇率，并优先使用缓存。国旗、地图和图标随主题打包，页面使用系统字体。

## 开发与发布

使用符合 [`package.json`](package.json) 要求的 Node.js，推荐 Node.js 24。

```bash
npm ci
npm run dev:demo
```

`dev:demo` 注入 Monitor 官方模拟节点；模拟脚本不会进入正式包。制作公开预览时，请使用此模式，不要连接真实主控，并关闭访客气泡、拦截外部请求。开发时如需连接自己的主控，运行 `MONITOR_HUB=https://monitor.example.com npm run dev`，将示例地址替换成自己的主控地址。

```bash
npm test
npm run package
```

`npm run package` 执行类型检查、生产构建、打包和校验，输出 `theme.tar.gz` 与 `theme.tar.gz.sha256`。安装包使用 `preview.png`，README 只加载 `preview.webp`；可用 `npm run verify:package` 单独校验已有安装包。

发布前同步 `theme.json`、`package.json` 和 `package-lock.json` 中的版本，在 `.github/release-notes/` 添加对应说明。推送匹配的 `v*` 标签后，[发布工作流](.github/workflows/release.yml) 会测试、构建并发布安装包和校验文件。

## 来源与许可

青屿基于 [Komari Emerald Globe Pro](https://github.com/allen0039/komari-theme-emerald-globe-pro) 的视觉设计适配到 Monitor，保留 Tokinx / Davies_Allen 的 MIT 署名。安装格式参考 [Monitor 默认主题](https://github.com/monitor-probe/monitor-theme-default)，演示脚本来自 [Monitor 官方主题站](https://github.com/monitor-probe/themes)。

项目采用 [MIT 许可证](LICENSE)；地图、图标、国旗及其他依赖的声明见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。
