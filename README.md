# 象棋公开采集缓存

GitHub Actions 在每小时第 7、37 分钟（UTC 与中国时区的分钟一致）尝试抓取公开的象棋对局和象棋赛事。GitHub 的定时任务可能排队或延迟，不保证实时；来源不可用时保留最近有效缓存并报告失败。

- 最新大师对局：扫描公开目录最新两页，最多 40 局，校验来源编号、日期、完整棋步和走棋轮次。
- 象棋赛事：仅扫描象棋筛选目录最近 90 天，每轮轮换补充最多 12 条详情。
- `docs/status.json`：最近采集状态。
- `docs/master/00.json` 至 `59.json`：按分钟分散的小份大师棋谱缓存。
- `docs/event/00.json` 至 `59.json`：按分钟分散的赛事缓存，每份最多 2 个赛事。
- `docs/state.json`：下次抓取使用的公开缓存状态。

仓库仅保存公开来源的缓存与采集、推送脚本。微信 AppSecret、云密钥、小程序源码和用户数据均不写入仓库。Pages 读取和可选的微信官方接口推送都由现有云函数逐条校验后合并。

运行：Node.js 22，`npm ci --ignore-scripts`，`npm test`，`npm run collect`。Actions 页面可手动运行 `Collect public chess updates`。缓存最多接受 3 天内验证过的数据，过期后停止导入并保留小程序已有数据。

公开来源：广象网的最新对局目录，以及象棋赛事公开目录。此仓库仅用于学习型棋谱工具的同步缓存，资源权利归原权利人所有。

## 微信主动推送（默认关闭，尚未完成云端验证）

`push.cjs` 使用微信官方 `stable_token` 和 `tcb/invokecloudfunction` 接口，将有效缓存逐条交给 `masterSync`、`eventSync`。云函数重新校验来源内容，保留已隐藏的记录、收藏和访问量。脚本不会删除数据；仅对临时网络故障有限重试。30 分钟的采集不等于实时更新，来源或微信接口失败会在 Actions 中显示。

启用顺序：

1. 在仓库 Settings → Secrets and variables → Actions → Secrets 添加 `WX_APP_ID` 和 `WX_APP_SECRET`。Secret 从微信公众平台“开发管理 → 开发设置”查看，仅在 GitHub 的 Secret 输入框粘贴，不要写进代码、Issue 或聊天。
2. 在 Variables 添加 `WX_CLOUD_ENV`，值为已有云环境 ID；先保持 `WX_PUSH_ENABLED=false`。现有云函数必须已部署外部导入接口。
3. 确认微信服务端调用的 IP 白名单要求。`40164` 表示当前出口 IP 未获允许。GitHub 托管节点出口会变化，配置一次 IP 并不能保证之后可用；本仓库没有放宽白名单，也不宣称免费托管节点已解决此问题。
4. 满足凭证与网络条件后，将 `WX_PUSH_ENABLED` 改成 `true`，在 Actions 手动运行一次。查看 `push-wechat` 的真实成功计数，并核验小程序云端记录后，才能确认该方案生效。未配置好时维持 `false`，采集和 Pages 不受影响。

推送会跳过 3 天前的缓存，过期赛事详情仅推送新近核验的目录。检查点只保存内容摘要与确认时间，放在 Actions 缓存中，24 小时后重新核验写入；丢失检查点仅造成幂等重放。报告不包含请求 URL、令牌、原始来源 HTML 或微信原始错误消息。所有代码在没有凭证的情况下均可运行 `npm test`；`npm run push` 默认不发起请求。

官方接口文档：[触发云函数](https://developers.weixin.qq.com/miniprogram/dev/wxcloudservice/wxcloud/reference-http-api/functions/invokeCloudFunction.html)、[获取稳定调用凭证](https://developers.weixin.qq.com/miniprogram/dev/server/API/mp-access-token/api_getstableaccesstoken.html)。
