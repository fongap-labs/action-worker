<!--
fongap-labs 仓库 README 模板
替换 {{...}}，删除不需要的章节与注释。版本、命令以仓库配置为准；
链接使用相对路径；架构细节留在 docs/，不复制凭据配置。
徽标配色与样式以 action-worker/governance/readme-badges 为唯一真源；{{CI语义色}} 必须是按真实状态选取的
367A48（成功）/ B84242（失败）/ 8C682B（等待、运行中）/ 64748B（未知、未运行）之一，优先直接粘贴中央生成器输出。
-->

<div align="center">

# {{项目名称}}

{{一句话定位：为谁解决什么问题}}

<!-- README badges: generated centrally at fongap-labs/action-worker/governance/readme-badges. Do not edit colors locally. -->
[![CI](https://img.shields.io/github/actions/workflow/status/fongap-labs/{{仓库名}}/{{主工作流}}?style=flat-square&labelColor=19283E&label=CI&color={{CI语义色}})](https://github.com/fongap-labs/{{仓库名}}/actions/workflows/{{主工作流}}) [![License](https://img.shields.io/badge/License-{{许可证}}-376D9C?style=flat-square&labelColor=19283E)](LICENSE)

[快速开始](#快速开始) · [系统架构](#系统架构) · [文档导航](#文档导航) · [安全策略](SECURITY.md)

</div>

## 项目定位

{{项目边界：负责什么、不负责什么；与其他仓库的权威关系。}}

| 职责 | 原则 |
|---|---|
| {{职责}} | {{原则或边界}} |

## 系统架构

<!-- 保留一张高层示意图，标明输入、核心模块与信任边界。 -->

```mermaid
flowchart LR
    Input["输入 / 调用方"] --> Core["核心模块"]
    Core --> Output["输出 / 下游"]
```

详细说明见[系统架构文档](docs/ARCHITECTURE.md)。

## 快速开始

### 开始使用

1. {{最小可验证步骤}}
2. {{最小可验证步骤}}

### 本地开发

```sh
{{安装命令}}
{{验证命令}}
```

更多说明见[贡献指南](CONTRIBUTING.md)与[开发指南](docs/DEVELOPMENT_GUIDE.md)。

## 目录结构

| 路径 | 用途 |
|---|---|
| `{{路径}}` | {{职责}} |

## 文档导航

| 分类 | 入口 |
|---|---|
| 规则与治理 | [{{文档}}]({{路径}}) |
| 接入与运维 | [{{文档}}]({{路径}}) |
| 架构与开发 | [{{文档}}]({{路径}}) |
| 协作与变更 | [{{文档}}]({{路径}}) |

完整列表见[文档索引](docs/README.md)。

## 贡献与安全

- {{PR、验证与变更记录要求，链接 CONTRIBUTING.md}}
- 安全问题勿公开披露，使用[私密安全报告](SECURITY.md)；许可证为 [{{许可证}}](LICENSE)。
