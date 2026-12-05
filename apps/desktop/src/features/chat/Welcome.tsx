import { t, useLocale } from "../../lib/i18n"
import { ArrowUpRight, Bug, Code2, FolderSearch } from "lucide-react"
import { useWorkspaceCommands } from "../shell/commands"
import { useComposerDraft } from "./ComposerDraft"

const starters = [
  { title: "认识项目", detail: "梳理结构，找到关键入口", icon: FolderSearch, prompt: "请先了解当前工作区的项目结构、主要模块与运行方式，整理关键入口和可以改进的地方。" },
  { title: "实现功能", detail: "从需求到可验证的改动", icon: Code2, prompt: "我想为当前项目实现一个功能。请先了解现有实现，再与我确认需求和验收标准。" },
  { title: "排查问题", detail: "定位原因，给出修复方案", icon: Bug, prompt: "请帮我排查当前项目中的问题。先查看相关代码和已有测试，再定位原因并验证修复。" },
]

export function OrreryWelcome() {
  useLocale()
  const { choose } = useComposerDraft()
  const commands = useWorkspaceCommands()
  return (
    <div className="welcome">
      <h1 className="welcome-title">{t("开始一项任务")}</h1>
      <div className="task-starters" aria-label={t("任务起点")}>
        {starters.map(({ title, detail, icon: Icon, prompt }) => <button key={title} type="button" className="task-starter" onClick={() => choose(t(prompt))}>
          <Icon size={18} strokeWidth={1.5} aria-hidden="true" /><strong>{t(title)}</strong><span>{t(detail)}</span><ArrowUpRight size={14} className="starter-arrow" aria-hidden="true" />
        </button>)}
      </div>
      <div className="welcome-reference"><h2>{t("常用操作")}</h2><button type="button" onClick={() => commands?.execute("search")}><span>{t("查找历史会话")}</span><kbd>Ctrl+Shift+F</kbd></button><button type="button" onClick={() => commands?.execute("commands")}><span>{t("浏览全部命令")}</span><kbd>Ctrl+Shift+P</kbd></button><button type="button" onClick={() => commands?.execute("settings")}><span>{t("模型与工作台设置")}</span><kbd>Ctrl+,</kbd></button></div>
    </div>
  )
}
