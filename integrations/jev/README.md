# Jev 公共接入

这是独立于资讯系统的 TypeSafe Jev 客户端，只依赖 Python 3 标准库。在本机为当前用户安装后，Python、Node、其他语言的项目都能调用同一条命令，不依赖本仓库、PostgreSQL 或后台服务。

```bash
python3 integrations/jev/install.py
~/.local/bin/jev register aihot --minute 3 --hour 30 --day 100
~/.local/bin/jev configure
~/.local/bin/jev status
```

`configure` 必须在本机交互终端运行，隐藏输入官方 API key，存到 `~/.config/jev/credentials.json`，并开启公共调用开关。不要将密钥放在聊天、命令参数、项目配置、Git 或示例请求中。代码安装在 `~/.local/share/jev`，卸载或移动资讯项目不影响它。以后重新执行安装只更新代码和本文档，不覆盖已有密钥、限额和调用记录。

也支持由已授权的 HTTPS 页面完成首次配置：`jev setup-open --origin https://news.example.com --minutes 30` 生成短时单次链接，`jev setup-status` 查看安全状态，`jev setup-close` 撤销链接。命令本身不启动 Web 服务，需应用端显式开放对应页面；个人热点的接入见项目源码中的 `docs/jev.md`。链接凭证仅存在于 fragment，服务端只存哈希；`setup-save` 是供后台使用的 stdin 协议，不接受命令行密钥。并发、过期、成功和中断均禁止重复保存，已有凭据不能通过页面覆盖。

配置文件为 `~/.config/jev/config.json`。默认固定 `jev-1.14.0`，使用官方 `https://api.typesafe.ai/v1/systemone`；不跟随 latest/preview 别名，不接受自定义转发地址，不自动重试，也不跟随 HTTP 跳转。全局初始调用上限为滚动每分钟 6、每小时 100、每天 500，各项目另有限额，任一层用尽即停止。限额按发送尝试次数计，失败也计数，**不是金额上限**。限额为 0 或缺失也停止。管理员可编辑配置后用 `jev status` 检查；不需要重启服务。

另一个项目只需注册一次，然后通过 stdin/stdout JSON 调用；无需复制密钥。

```bash
~/.local/bin/jev register another_project --minute 2 --hour 20 --day 50
cat request.json | ~/.local/bin/jev request --project another_project --id stable-business-id-v1
```

`request.json` 是原生 TypeSafe 请求：

```json
{
  "model": "jev-1.14.0",
  "state": {"text": "The product is available through the public API today."},
  "questions": {
    "available": {"type": "noul", "instructions": "Is the product available now?"},
    "stage": {
      "type": "choice", "instructions": "What is the release stage?",
      "criteria": {"available": "Available now", "planned": "Future plan only"}
    },
    "evidence": {
      "type": "score", "instructions": "How concrete is the availability evidence?",
      "criteria": ["No evidence", "Indirect evidence", "Explicit availability statement"]
    }
  }
}
```

成功输出 `{ "ok": true, "response": {"model":...,"answers":...,"usage":...}, "reused": false }`，重用成功记录时 `reused=true`。失败也输出 JSON，`ok=false`，进程退出码为 1；错误包含稳定 `code`、安全 `message` 及可选 HTTP `status`。Score 保持原生 0 到级数减 1 的连续值；Choice/Score confidence 和 Noul 概率不可视为已经验证的正确率。

全局 SQLite 账本位于 `~/.local/state/jev/receipts.sqlite3`，各项目共用事务预算，按 `project + --id` 保证幂等。相同 ID 换输入会拒绝，跨项目的 ID 分开计。请求前落下 pending，响应先持久化再校验。成功重试直接读账本；明确 HTTP 拒绝可由调用者稍后重试；超时、断网、进程中断、服务端错误、无效响应均阻止自动重复付费，需人工检查。不要通过换 ID 绕过未知结果。账本只存请求哈希、响应、尝试时间和安全错误码，不保存请求原文。

可随时 `jev disable` 停止新调用，或 `jev enable` 恢复。目录权限为 700，凭据和账本为 600。这是同一操作系统用户的共享配置，不是不同 Unix 用户之间的权限隔离。`JEV_CONFIG_DIR`、`JEV_STATE_DIR` 可用于隔离测试环境；其他项目正常使用默认目录。不要清理账本来“修复”超时，否则会丢失幂等和预算证据。

本地安全边界：仅文本/JSON 的 Choice、Score、Noul；每次 1–64 个问题，总请求不超过 48000 UTF-8 字节，每个问题连同 state 不超过 24000 字节。这些是客户端保守限制，不是官方最大能力。请求超时 30 秒，响应最大 1 MiB。涉及未公开资料的项目应先核实该项目的数据发送授权。

离线测试：`python3 -m unittest discover -s integrations/jev -p 'test_*.py'`。测试使用临时目录和本地桩，不读取真实凭据，不访问外部服务。

接口依据：[官方 API](https://docs.typesafe.ai/api)、[模型列表](https://docs.typesafe.ai/models)、[置信度](https://docs.typesafe.ai/confidence)。
