# Kiro Usage Dashboard

## 状态：暂停

usage-dashboard 是一个独立运行的本地分析工具，不嵌入 Kiro UI。它读取本机 ~/.kiro 中的会话和日志数据，用于分析模型速度、credits 消耗和使用效率。

该包不属于当前“内嵌 Kiro 功能”主线；保留源码供后续重新评估，不在当前迭代中扩展功能。

## 当前已有能力

- 命令行报告和 JSON 导出；
- 以模型、思考等级和模型 × 思考等级聚合数据；
- credits、每轮/每分钟消耗、输出速度、TTFT、推理占比等指标；
- 一个只监听 127.0.0.1 的本地 HTTP 仪表盘；
- 用独立扫描校验 credits 汇总的一致性。

## 临时运行方式

在本包目录中：

~~~powershell
node cli.mjs report
node cli.mjs collect --json
node cli.mjs verify
node server.mjs
~~~

默认服务地址为 http://127.0.0.1:7391。该工具设计为只读；不要把本地服务暴露到外部网络。

## 已知缺口

- 缺少正式安装器和发布流程；
- package.json 声明的测试入口 test/run-tests.mjs 当前不存在，因此该包会使仓库级 npm test 失败；
- 缺少测试夹具、数据脱敏规范和面向使用者的完整文档；
- 采集依赖 Kiro 本地文件格式，升级 Kiro 后需要重新验证。

如果重新启动该方向，请先按 [路线图](../../docs/roadmap.md) 中的暂停项要求补齐产品范围、测试和发布边界。
