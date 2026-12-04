# 调度研究与复现

## 研究问题

在两个周期性恢复、可独立约束执行的资源窗口中，观测时效和安全阶段的成本估计能否改善单位期限内的验收产出？同时考查硬中断、检查次数、恢复等待和已验证进度损失。候选策略用历史同成本档的经验分位数修正先验，结合过去的背景消耗估计下一安全阶段是否可完成。可观测量包括各窗口剩余比例、重置时间和测量时间。单位有效工作的真实订阅消耗现阶段缺少直接观测。

## 复现

```sh
node --test research/scheduling/*.test.mjs
node research/scheduling/evaluate.mjs pilot /path/to/pilot-output
node research/scheduling/evaluate.mjs evaluation /path/to/evaluation-output
node research/scheduling/sensitivity.mjs evaluation /path/to/sensitivity-output
python3 research/scheduling/figures.py /path/to/evaluation-output /path/to/figures
python3 research/scheduling/sensitivityFigure.py /path/to/sensitivity-output/summary.json /path/to/sensitivity-figure
```

仿真在同一世界内逐个运行预先声明的策略。每个世界包含任务图、任务成本、窗口容量、外部用量和故障。虚拟时间与 5 小时或 7 天的订阅窗口无换算关系。重演时核对 `manifest.json` 的配置和源文件摘要、`worlds.jsonl` 的输入、`runs.jsonl` 的逐次结果，以及 `summary.json` 的配对差值与区间。探索性故障同样保留。正式验证应在公开预登记后使用独立任务和轨迹。

## 接入本地采集

```sh
quota-awareness research start --source live --commit "$(git rev-parse HEAD)"
quota-awareness research stop
quota-awareness research export > /path/to/local-evidence.jsonl
```

设置 `--state-dir` 时，采集命令与被测插件须使用同一状态目录。来源取值为 `live`、`replay`、`simulation`、`fixture`、`user-authorized`，由执行者在可复核的试验方案中指定。一次只允许一个采集运行。导出的首类记录带运行 ID、来源、代码提交、平台、Node 版本和时间。事件记录带来源、运行 ID、时间和版本。读数耗时属于调用路径的墙钟记录。并发合并的等待时间不能累加为后端耗时，失败的记录也可因本地写入争用而缺失。

`node research/live-compat/monitoringPilot.mjs` 使用隔离状态目录采集一次真实账户的监管读取、可用时的立即复查以及关闭监管后的判断。该先导只读用量，无模型回合。立即复查用于测量缓存路径，常规监管仍遵守 `recheckAt`。

## 可核对的相关工作

| 工作 | 方法与评价 | 与本项目的关系 |
| --- | --- | --- |
| Kwa 等，2025，NeurIPS，*Measuring AI Ability to Complete Long Software Tasks* | 用专家完成时间对任务难度标尺建模，按可独立验收的任务结果拟合 50% 时间跨度。 | 适合基准难度标定。持续窗口内的产出、暂停和恢复需另行定位。 [论文](https://arxiv.org/abs/2503.14499) |
| Jimenez 等，2024，ICLR，*SWE-bench* | 从真实 GitHub 问题和修复提交建立多文件软件工程任务，以实际测试评价补丁。 | 可作为扩充基准的候选，采用前须核对任务许可与泄漏风险。 [论文](https://arxiv.org/abs/2310.06770) |
| Chen、Zaharia、Zou，2023，*FrugalGPT* | 使用提示适配、近似与模型级联，比较问答准确度和 API 成本。 | 支持把质量与资源开销共同作为指标。API 费用与订阅周期资源的驱动机制不同。 [预印本](https://arxiv.org/abs/2305.05176) |
| Ghodsi 等，2011，NSDI，*Dominant Resource Fairness* | 在多资源共享分配中比较主导资源份额的公平性质。 | 独立约束可以启发多任务资源排序。周期恢复、不可观测背景使用和任务恢复风险另需建模。 [论文](https://www.usenix.org/conference/nsdi11/dominant-resource-fairness-fair-allocation-multiple-resource-types) |
| Elnozahy 等，2002，ACM Computing Surveys，*A Survey of Rollback-Recovery Protocols in Message-Passing Systems* | 综述检查点、日志与一致恢复，分析对外输出提交的条件。 | 提醒区分文件引用、会话状态和外部动作效果。工作流实验须逐层观察。 [作者存档](https://www.cs.rice.edu/~dbj/pubs/csur-rollback.pdf) |
