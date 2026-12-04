# 模型任务对照：Pi 原生 `edit` 与 pi-charset

[English](./MODEL-EVAL.md) | 简体中文

---

## 一、问题与设计

[编辑计划书](./EDITING-PLAN.md)第 11.2 节把引擎计时与模型辅助任务的效果分开，并要求证据说明严格精确编辑不会比宿主原生工具消耗更多模型轮次。本对照在同一 Pi 宿主、模型、提示词和工具下运行同一份语料，唯一变量是是否加载 pi-charset 扩展。

| 要素 | 取值 |
| --- | --- |
| 宿主 | Pi `1.8.0`（`--mode json --print`），工具白名单 `read,edit,grep,find`；无 bash、无 `write`、无 MCP、无 skills、无上下文文件 |
| 模型 | 智谱 `glm-5.3-flash`，思考等级 `low`（补充：`medium`；`glm-5.4`） |
| 对照臂 | `baseline`：不加载扩展。`charset`：`-e src/index.ts`，代码为 `81b4ebd`，零配置（无 `.pi-charset.json`） |
| 语料 | `github.com/Semi77/2026TI_gimbal`，提交 `b163916`——全国大学生电子设计竞赛云台（双轴 F32C 无刷电机、编码器、PID、ADC），中文注释，Windows 上 Keil/CCS 工程。同一棵树天然混有 25 个 GBK 文件、35 个 UTF-8 文件和 1 个混合受损字节的文件，全部 CRLF。来源与编码普查见 `test/eval/corpus.json`，语料不再分发。 |
| 变体 | `natural`（克隆时的原始字节）、`utf8`（所有 GBK 文件转为 UTF-8）、`gbk`（所有 UTF-8 文件转为 GBK）。受损文件在三个变体中均原样保留。 |
| 任务 | 20 个单文件编辑，期望字节确定：常量、宏、强制转换、运算符、实参、中文注释（GBK）、跨三处重命名、同一文本出现两次、依赖相邻行消歧、中文目录路径以及受损文件。参考答案由字节级拼接生成，未触及区域在构造上就是原始字节。冻结于 `test/eval/tasks.json`。 |
| 重复 | 每个任务在每个对照臂、每个变体下运行 3 次：6 × 20 × 3 = 360 次。每次运行把语料复制到新目录并启动新会话。 |
| 结果 | `PASS`（字节等于参考）、`MOJIBAKE_*`（出现原文件没有的 U+FFFD 或 `EF BF BD`；`*_ACHIEVED` 表示请求的文本已存在）、`TIMEOUT`（300 秒）、`UNCHANGED`、`DRIFT`、`DIVERGED`。`intact` 表示非目标字节保持不变。其他 `.c`/`.h` 文件的任何变化记为连带修改。 |

提示词给出文件名、用中文说明改动，要求先 `read` 再 `edit`，不做其他修改。Token 数为 provider 报告的逐条 assistant 消息用量之和：`input`、`cacheRead`、`output`、`reasoning`、`total`。

## 二、结果

每个对照臂 60 次运行（`test/eval/results/<variant>-<tool>.jsonl`）：

| 变体 / 对照臂 | PASS | Intact | 花码 | 超时 | 回合 | 编辑报错 | input | cacheRead | out | reasoning | total | 耗时 p50 | 耗时均值 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| natural / baseline | 30 | 33 | 24 | 6 | 4.20 | 36 | 6,517 | 16,808 | 3,400 | 3,167 | 26,726 | 4.6 s | 42.8 s |
| natural / charset | **60** | **60** | 0 | 0 | 3.10 | 3 | 3,282 | 2,747 | 241 | 153 | **6,271** | 4.5 s | **4.7 s** |
| utf8 / baseline | 57 | 57 | 3 | 0 | 3.07 | 2 | 1,873 | 4,226 | 242 | 153 | 6,341 | 4.2 s | 4.7 s |
| utf8 / charset | **60** | **60** | 0 | 0 | 3.05 | 1 | 2,126 | 3,834 | 256 | 161 | 6,217 | 4.5 s | 4.8 s |
| gbk / baseline | 0 | 5 | 54 | 6 | 3.88 | 16 | 4,590 | 12,115 | 2,962 | 2,765 | 19,668 | 4.6 s | 38.0 s |
| gbk / charset | **60** | **60** | 0 | 0 | 3.07 | 3 | 1,761 | 4,205 | 239 | 156 | **6,206** | 4.6 s | **4.8 s** |

全部 360 次运行中，原生臂 180 次通过 87 次，静默破坏 81 个文件；pi-charset 180/180 通过，无破坏、无超时、无连带修改。原生臂在 `utf8` 变体的 3 次花码都是那个受损文件。

**原生臂在哪里失败。** 对 GBK 文件的每一次编辑都是错的：纯 ASCII 改动（T01、T03、T05、T07、T08）以正常代价完成，但文件里所有中文注释都被替换成 U+FFFD，而模型报告成功。必须打出中文的改动（T02、T04、T06、T09）无法与模型看到的内容匹配：它反复重读、重试、推理，每次运行消耗 4.7 万到 16.4 万 token，最终要么破坏文件，要么达到 300 秒上限。reasoning 平均为 3,167 对 153——模型面对花码多想了二十倍。

**两臂持平之处。** 在两臂都能通过的 UTF-8 文件上，pi-charset 并不更贵：natural 变体每次运行 6,413 对 6,609 token（−3.0%），`utf8` 变体 6,274 对 6,515（−3.7%），回合数相同（3.2 对 3.2，3.1 对 3.1）。因此测得的节省全部来自非 UTF-8 文件上避免的返工。

**诊断信息。** pi-charset 的 7 次编辑报错全部来自同一文本出现两次的任务（T16）：`[NOT_FOUND; not_applied] Could not exactly locate edits[0] … Actual source lines …`。模型在下一次调用补全 `oldText`，每次都通过。原生臂在同一任务集上产生了 54 次编辑报错。

**受损文件（T10）。** `new/SYSTEM/usart/usart.c` 主体是 UTF-8，但每个 `。` 都被截成 `E3 80 3F`，中间还夹着 4 行 GBK。只有 GBK 能字节级往返这些字节，所以分类器报告 `cjk:GBK`，模型看到的 UTF-8 部分是花码。ASCII 编辑仍然逐字节写回（每个变体 3/3 PASS），原生臂则将其破坏（9/9）。pi-charset 在这里保证的是字节保留，不是正确的显示；此类文件上的中文文本编辑不会匹配，本轮未测试。

## 三、解读与边界

- 零配置 pi-charset 在此语料上严格更优：字节正确率 100% 对 48%，总 token 少 65%（natural 语料上少 77%），总耗时为六分之一（natural 语料上为九分之一），且在 UTF-8 文件上没有可测的开销。
- 原生臂在 GBK 文件上的"成功"才是危险的情形：工具和模型都报告完成，文件却失去了注释。
- 一个竞赛工程、一个模型家族、一个思考等级、中文提示词、单文件确定性编辑、三次重复。多文件重构、编译或测试验证、其他模型以及配置了 `.pi-charset.json` 的部署都在本轮之外。Token 数为 provider 报告值；未折算费用。
- 超时计为失败；它们是模型在 300 秒时仍在工作，不是工具崩溃。

## 四、复现

脚本位于 `test/eval/`，语料和生成文件保存在 `%TEMP%\charset-eval`（可用 `EVAL_WORK` 覆盖）。需要全局安装的 Pi 及已配置的 provider；`EVAL_MODEL`、`EVAL_THINKING`、`EVAL_TIMEOUT_MS` 可覆盖默认值。

```powershell
$work = Join-Path $env:TEMP 'charset-eval'
New-Item -ItemType Directory -Force -Path "$work/cand" | Out-Null
git clone https://github.com/Semi77/2026TI_gimbal.git "$work/cand/Semi77_2026TI_gimbal"
git -C "$work/cand/Semi77_2026TI_gimbal" checkout b163916211596d0185bfd7147ed2b39e57b37454
node test/eval/build-tasks.cjs      # 校验唯一性并写出 tasks.json
node test/eval/build-variants.cjs   # natural / utf8 / gbk 及各变体任务文件
foreach ($v in 'natural','utf8','gbk') { foreach ($t in 'baseline','charset') {
    node test/eval/run.cjs $v $t --reps 3 --workers 4
} }
node test/eval/report.cjs "$work/results"
```

360 次主实验的原始记录提交于 `test/eval/results/`。每行保存一次运行的结果、哈希、工具调用次数、编辑报错摘录、逐消息用量之和与耗时。
