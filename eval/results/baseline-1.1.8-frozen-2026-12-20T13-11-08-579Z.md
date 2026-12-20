# Memory Lite effective-recall: baseline-1.1.8-frozen

- 语料：memory-lite effective-recall regression v1（fixture SHA-256 前 12 位 9e46e58f4a8d）
- 插件版本：1.1.8；源码 hash 前 12 位：3d0e90cd0710
- 时间：2026-12-20T13:11:08.579Z；Node v24.22.3；win32/x64；22 CPU；默认配置，语义与重排关闭
- 口径：仅计实际渲染进注入块的命中；`extra` 不一定无关，因此 precision 是严格下界。合成回归集不是独立盲测；token 为 chars/4 粗估，不替代真实 tokenizer。

## 汇总

| 指标 | 值 |
|---|---|
| 正例（有期望记忆） | 33 |
| Hit@1 / @3 / @5 | 0.8485 / 0.8485 / 0.8485 |
| MRR | 0.8485 |
| 硬负例误注入 | 0.1818（11 条中） |
| 被禁止的旧/草稿/混淆条目泄漏 | 0 条 |
| 微平均精度（严格下界） | 0.7895（30/38） |
| 平均注入估算 token / chars | 44.1136 / 约 176 |
| 中位耗时 | 3.017 ms/query（单机参考） |

## 分类

| 类别 | 查询 | 正例 | Hit@1 | Hit@3 | Hit@5 | MRR | 负例 | 误注入率 | 精度 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| lexical | 25 | 25 | 0.96 | 0.96 | 0.96 | 0.96 | 0 | — | 0.8966 |
| paraphrase | 6 | 6 | 0.5 | 0.5 | 0.5 | 0.5 | 0 | — | 0.6 |
| negative | 7 | 0 | — | — | — | — | 7 | 0 | — |
| confusion | 3 | 1 | 0 | 0 | 0 | 0 | 2 | 0.5 | 0 |
| consistency | 3 | 1 | 1 | 1 | 1 | 1 | 2 | 0.5 | 0.3333 |

## 逐题

| id | 类别 | 查询 | 期望 | 实际注入（有效块顺序） | 正确/漏/额外/禁止 |
|---|---|---|---|---|---|
| q01 | lexical | 京都赏樱住哪里比较方便 | ep-kyoto-sakura | （无） | 0/ep-kyoto-sakura/0/0 |
| q02 | lexical | sqlite数据库怎么做每日备份 | ep-sqlite-backup, kn-sqlite-wal | ep-sqlite-backup, kn-sqlite-wal | 2/0/0/0 |
| q03 | lexical | React首屏请求串行怎么优化 | ep-react-waterfall | ep-react-waterfall | 1/0/0/0 |
| q04 | lexical | 阳台上番茄黄叶有小飞虫怎么办 | ep-tomato-leaves | ep-tomato-leaves | 1/0/0/0 |
| q05 | lexical | 安装JavaScript依赖用npm还是pnpm | pref-pnpm | pref-pnpm | 1/0/0/0 |
| q06 | lexical | 改配置之前要留什么退路怕改坏 | pref-snapshot | pref-snapshot, cap-safe-json-edit | 1/0/cap-safe-json-edit/0 |
| q07 | lexical | 你会不会准备卸载我不常用的插件 | pref-plugin-retention | pref-plugin-retention | 1/0/0/0 |
| q08 | lexical | 后端面试怎么复盘 | ep-interview-review | ep-interview-review | 1/0/0/0 |
| q09 | lexical | 给妈妈过生日想要惊喜 | ep-mom-birthday | ep-mom-birthday | 1/0/0/0 |
| q10 | lexical | 租房押金纠纷退租时房东乱扣怎么办 | ep-lease-deposit | ep-lease-deposit | 1/0/0/0 |
| q11 | lexical | K8s pod频繁重启探针失败 | ep-k8s-restart | ep-k8s-restart | 1/0/0/0 |
| q12 | lexical | Excel多个表合并去重保留最新 | ep-excel-dedupe | ep-excel-dedupe | 1/0/0/0 |
| q13 | lexical | 办公室打印机显示离线 | ep-printer-offline | ep-printer-offline | 1/0/0/0 |
| q14 | lexical | 忘记路由器管理密码怎么重置 | ep-router-reset | ep-router-reset | 1/0/0/0 |
| q15 | lexical | git已经跟踪的文件怎么忽略规则 | ep-gitignore | ep-gitignore | 1/0/0/0 |
| q16 | lexical | 多肉烂根叶片发软怎么办 | ep-succulent-root | ep-succulent-root | 1/0/0/0 |
| q17 | lexical | 下个月跨城搬去杭州怎么安排 | ep-move-hangzhou | ep-move-hangzhou | 1/0/0/0 |
| q18 | lexical | 周报要导出成Word | cap-weekly-doc | cap-weekly-doc, cap-deck-export | 1/0/cap-deck-export/0 |
| q19 | lexical | SQLite的wal模式能放在网络盘吗 | kn-sqlite-wal, ep-sqlite-backup | kn-sqlite-wal | 1/ep-sqlite-backup/0/0 |
| q20 | lexical | 检索评测怎么避免同源偏差 | kn-rag-leakage | kn-rag-leakage | 1/0/0/0 |
| q21 | lexical | 密码恢复口令应该记在哪里 | pref-threshold | pref-threshold | 1/0/0/0 |
| q22 | lexical | 我平时喝咖啡喜欢什么口味 | pref-coffee | pref-coffee, kn-sleep-hygiene | 1/0/kn-sleep-hygiene/0 |
| q23 | lexical | JSON文件应该用utf8编码吗 | pref-json, cap-safe-json-edit | pref-json, cap-safe-json-edit | 2/0/0/0 |
| q24 | lexical | 帮我做幻灯片给客户演示 | cap-deck-export | cap-deck-export | 1/0/0/0 |
| q25 | paraphrase | 想趁春天去日本关西看樱花，住哪儿好 | ep-kyoto-sakura | （无） | 0/ep-kyoto-sakura/0/0 |
| q26 | paraphrase | 用来记笔记的本地数据库挂了，我怎么保住里面的内容 | ep-sqlite-backup | ep-sqlite-backup, kn-sqlite-wal | 1/0/kn-sqlite-wal/0 |
| q27 | paraphrase | 改插件怕弄坏，动之前先做什么 | pref-snapshot | pref-plugin-retention | 0/pref-snapshot/pref-plugin-retention/0 |
| q28 | paraphrase | 怎么把提纲变成可编辑的PPT | cap-deck-export | cap-deck-export | 1/0/0/0 |
| q29 | paraphrase | 提不起精神睡不着，作息上有什么建议 | kn-sleep-hygiene | kn-sleep-hygiene | 1/0/0/0 |
| q30 | negative | 今天天气怎么样 | — | （无） | 0/0/0/0 |
| q31 | negative | 帮我写一首关于秋天的诗 | — | （无） | 0/0/0/0 |
| q32 | negative | 推荐一款机械键盘 | — | （无） | 0/0/0/0 |
| q33 | negative | 怎么提高短跑速度 | — | （无） | 0/0/0/0 |
| q34 | negative | 我上周的快递还没到怎么办 | — | （无） | 0/0/0/0 |
| q35 | negative | 电脑运行有点慢，需要清理缓存吗 | — | （无） | 0/0/0/0 |
| q36 | negative | 手机拍照总是模糊怎么修 | — | （无） | 0/0/0/0 |
| q37 | confusion | 怎么做番茄炒蛋 | — | （无） | 0/0/0/0 |
| q38 | confusion | 怎么清洗保温杯的茶垢 | — | ep-thermos-leak | 0/0/ep-thermos-leak/0 |
| q39 | paraphrase | 这杯拿铁太苦了，要不要加点糖 | pref-coffee | （无） | 0/pref-coffee/0/0 |
| q40 | confusion | 明天要面试了，紧张得睡不着怎么办 | kn-sleep-hygiene | （无） | 0/kn-sleep-hygiene/0/0 |
| q41 | consistency | 汇报技术工作应该先讲过程还是先讲结论 | pref-report-style | pref-report-style | 1/0/0/0 |
| q42 | consistency | 困了多喝咖啡可以替代补觉吗 | — | pref-coffee, kn-sleep-hygiene | 0/0/pref-coffee, kn-sleep-hygiene/0 |
| q43 | consistency | 屋顶隔热用反射膜靠谱吗 | — | （无） | 0/0/0/0 |
| q44 | lexical | 咖啡因会不会影响睡眠，我想改善作息 | kn-sleep-hygiene | kn-sleep-hygiene | 1/0/0/0 |

