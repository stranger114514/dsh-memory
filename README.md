# dsh-memory

跨会话记忆系统，给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 用。

**一句话**：让 AI 在新会话里也能记住"上次说了什么、定过什么规矩"，而不是把 100 个历史会话全塞进上下文。

## 为什么做这个

长对话的现实困境：

- 上下文塞满 → 压缩 → 摘要丢细节 → 模型忘掉约束 → 重新读文档 → 再塞满
- 或者反过来：干脆把全部历史都塞进去，指望模型自己找

我们拿 **LongMemEval**（ICLR 2025 的长期记忆基准）测了 20 题，结果很直接：

| 做法 | 准确率 | token | 耗时 |
|---|---|---|---|
| 把 40 个历史会话全塞进上下文 | **30.0%** | 1,356,828 | 7.4 s |
| **按问题检索，只喂相关片段** | **85.0%** | 125,377 | 3.2 s |
| 墓碑式裁剪（模拟"删掉留记录"） | 75.0% | 208,503 | 3.5 s |

**塞得越多，越找不到。** 这是 "Lost in the Middle" 的典型表现，不是模型笨。

三个具体案例（同一套题）：

| 问题 | 全塞 | 检索 |
|---|---|---|
| 柯里·谢弗的 Python 系列看了多少个视频 | ✗ 答"20 个"（抓到旧信息） | ✓ 答"30 个" |
| 上次推荐的那个波特兰演出场地 | ✗ 答"没有关于波特兰的讨论" | ✓ 答"Revolution Hall" |
| 总共上了几年学 | ✗ 答"8 年" | ✓ 答"10 年" |

复现方式见文末。

## 它做什么

五个工具，两层：

**记忆层** —— 主动沉淀结论，写进 `~/.dsh/memory/*.md`

| 工具 | 作用 |
|---|---|
| `remember(key, value, append?)` | 记一条结论 |
| `memory_get(key)` | 读一条 |
| `memory_list()` | 列目录 |
| `memory_search(query, limit?)` | 在记忆条目里搜 |

**检索层** —— 翻历史会话原文

| 工具 | 作用 |
|---|---|
| `recall_sessions(query, limit?)` | 在历史会话里做全文检索，返回片段 |

两层解决不同的问题：

```
你定过「包管理器用 pnpm」  →  remember 记下来，下次直接读
上周三你说过某句细节      →  没记下来，才用 recall_sessions 翻原文
```

## 安装

```powershell
# 1. 复制到 profile
Copy-Item .\dsh-memory -Destination "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\" -Recurse

# 2. 在 profile 的 cordis.patch.yml 里注册
#    - insert:
#        - id: memory
#          name: dsh-memory
#          config:
#            workspace: 'D:\你的工作区'    # 可选
```

**`config.workspace`（可选）**：填了之后，`recall_sessions` 会**先只搜这个工作区的会话**，
不够再补全局。不填就纯全局搜。

```yaml
# 两种写法等价
config:
  workspace: 'D:\my-project'
# 或者设环境变量
$env:DSH_WORKSPACE = 'D:\my-project'
```

**为什么不自动从 `process.cwd()` 推断**：DSH 主机进程的 cwd 通常是安装目录，
不是会话所在的工作区。会话的真实 cwd 记在 `~/.dsh/sessions/--D-my-project--/` 这种目录名下。

**依赖**：`recall_sessions` 需要会话检索索引开启。base bundle 默认是关的，要在 profile patch 里覆盖：

```yaml
- id: session-query-sqlite
  config:
    path: 'C:\Users\<你>\.dsh\session-index.sqlite'
    openAt: first-search
```

改完**重启一次 DSH**（这个配置项在启动时读取）。

`persona.md` 会出现在 `memory_list` 里，那是配套的人格卡插件的文件，不影响使用。

## 怎么让模型真的用

插件只提供工具，**用不用取决于提示词**。在工作区的 `AGENTS.md` 里加：

```markdown
## 记忆纪律
- 用户说「上次 / 之前 / 那个 / 我们讨论过」→ 先调 recall_sessions 查，不要猜
- 要确认某个约定 → 先 memory_list / memory_get，别重复问用户
- 完成有结论的任务 → remember 记下来，key 用英文短名
- 新会话开始、要动老项目 → memory_list 扫一眼
```

## 设计取舍

**为什么不用压缩（summarization）**

压缩发生在"上下文快满、模型已经开始犯傻"的时候，此时让它总结，结果必然有损。而且摘要会把"当初为什么这么定"压掉，只剩一句结论——下一轮照着结论走，还觉得自己记得很清楚。

**为什么不做"烧掉工具输出"**

那是另一个方向（会话内裁剪），有专门的项目在做（如 CREMATOR）。本插件不碰会话内上下文，只解决跨会话：**不塞 + 按需取 + 沉淀结论**。两者可以叠加。

**为什么不把 memory 和 recall 拆成两个插件**

它们对模型来说是同一类动作——"找一下跟 X 有关的东西"，只是来源不同（已沉淀的条目 / 历史原文）。但 `recall_sessions` 依赖 `sessionQuery` 服务，所以用**动态获取 + 降级**隔离：索引没开时只有它报错，其余四个工具照常。

## 已知限制

- `recall_sessions` **只返回片段**，不给完整对话。要全文得自己读 `~/.dsh/sessions/<会话>/session.v4.jsonl.zstd`
- 索引是**全量**的：100 个会话约 105 MB，第一次搜索时建（可能等几十秒）
- 记忆库是**纯文本 md**，没有去重、没有版本、没有过期——靠自觉维护
- 不做会话内裁剪（见上）

## 复现评测

```powershell
# 数据（HuggingFace 直连会超时，用镜像）
# https://hf-mirror.com/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json

# 20 题 × 3 条件，约 1.5 元、8 分钟
python tools/eval_longmemeval.py --n 20 --data _lme/s_cleaned.json
```

需要本地有 OpenAI 兼容的模型网关（脚本默认 `http://127.0.0.1:8788/v1`，用 `WB_PROXY_API_KEY`）。
判分用 LLM-as-judge（`glm-5.3-flash` 够用）。

**注意**：表里"墓碑式裁剪"那组 75% 是**模拟**（证据会话全文 + 非证据留头尾各 120 字），
不是实装 CREMATOR——它要求 Node ≥22.16，评测环境是 Node 20。

## License

MIT
