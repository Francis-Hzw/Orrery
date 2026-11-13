import { describe, expect, it } from "vitest"
import { gitReadOnlyRule } from "./rules"

const git = (...argv: string[]) => gitReadOnlyRule.sanitize(["git", ...argv])

describe("gitReadOnlyRule", () => {
  it("auto-allows a read-only subcommand and injects --no-pager", () => {
    expect(git("status")).toEqual(["git", "--no-pager", "status"])
    expect(git("log", "-n", "5")).toEqual([
      "git",
      "--no-pager",
      "log",
      "--no-ext-diff",
      "--no-textconv",
      "-n",
      "5",
    ])
  })

  it("passes the subcommand's own arguments through untouched", () => {
    // Regression: an earlier version skipped every token beginning with "-",
    // which silently turned `git log -n 5` into `git log 5`. Rewriting a command
    // is worse than refusing it.
    expect(git("log", "-n", "5", "--oneline")).toEqual([
      "git",
      "--no-pager",
      "log",
      "--no-ext-diff",
      "--no-textconv",
      "-n",
      "5",
      "--oneline",
    ])
    expect(git("diff", "--", "a.txt")).toEqual([
      "git",
      "--no-pager",
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--",
      "a.txt",
    ])
  })

  it("asks rather than guess about a global option it does not know", () => {
    expect(git("--end-of-options", "status")).toBeNull()
  })

  it("injects the anti-helper flags for the diff family", () => {
    expect(git("diff", "HEAD")).toEqual([
      "git",
      "--no-pager",
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "HEAD",
    ])
    expect(git("show", "--stat", "HEAD")).toEqual([
      "git",
      "--no-pager",
      "show",
      "--no-ext-diff",
      "--no-textconv",
      "--stat",
      "HEAD",
    ])
  })

  it("does not inject diff-only flags where git would reject them", () => {
    expect(git("grep", "needle")).toEqual(["git", "--no-pager", "grep", "needle"])
  })

  it("keeps asking for subcommands that destroy work", () => {
    for (const argv of [
      ["push", "origin", "main"],
      ["reset", "--hard"],
      ["clean", "-fdx"],
      ["checkout", "."],
      ["restore", "."],
      ["switch", "-c", "x"],
      ["commit", "-m", "x"],
      ["merge", "other"],
      ["rebase", "main"],
      ["stash"],
      ["filter-branch"],
      ["worktree", "add", "D:\\somewhere"],
    ]) {
      expect(git(...argv), `git ${argv.join(" ")}`).toBeNull()
    }
  })

  it("keeps asking for subcommands that leave the machine or write config", () => {
    for (const argv of [
      ["ls-remote", "https://github.com/x/y"],
      ["fetch", "origin"],
      ["pull"],
      ["clone", "https://github.com/x/y"],
      ["config", "user.name", "x"],
      ["send-email", "patch.mbox"],
      ["submodule", "update", "--init"],
    ]) {
      expect(git(...argv), `git ${argv.join(" ")}`).toBeNull()
    }
  })

  it("rejects global options that move the operation or inject config", () => {
    for (const argv of [
      ["-C", "D:\\other", "status"],
      ["--git-dir", "D:\\other\\.git", "status"],
      ["--work-tree=D:\\other", "status"],
      ["-c", "core.pager=calc", "log"],
      ["--config-env", "core.pager=EVIL", "log"],
      ["--exec-path", "D:\\other", "status"],
      ["--namespace", "x", "status"],
      ["--paginate", "log"],
      ["-P", "log"],
    ]) {
      expect(git(...argv), `git ${argv.join(" ")}`).toBeNull()
    }
  })

  it("rejects flags that write files, run helpers, or run commands", () => {
    for (const argv of [
      ["log", "--output=pwn.txt"],
      ["log", "--output-pipeline=calc"],
      ["diff", "--ext-diff"],
      ["diff", "--textconv"],
      ["status", "--recurse-submodules"],
      ["grep", "--open-files-in-pager=calc"],
      ["rebase", "--exec", "calc"],
    ]) {
      expect(git(...argv), `git ${argv.join(" ")}`).toBeNull()
    }
  })

  it("only ever matches git", () => {
    expect(gitReadOnlyRule.sanitize(["sh", "-c", "git status"])).toBeNull()
    expect(gitReadOnlyRule.sanitize(["notgit", "status"])).toBeNull()
    expect(gitReadOnlyRule.sanitize(["git"])).toBeNull()
  })

  it("treats the subcommand case-sensitively and asks instead of guessing", () => {
    // Deliberate: `git STATUS` fails in git itself, so auto-allowing it would
    // only run a command that errors. Failing closed costs a prompt.
    expect(git("STATUS")).toBeNull()
    expect(git("Log", "-n", "1")).toBeNull()
    expect(git("status")).not.toBeNull()
  })

  it("keeps every DIFF_FAMILY entry reachable", () => {
    // A subcommand outside GIT_READ_ONLY returns null before the diff flags are
    // ever consulted, so listing one there is dead code that reads like coverage.
    for (const subcommand of ["diff", "log", "show"]) {
      expect(git(subcommand), `git ${subcommand}`).toContain("--no-ext-diff")
    }
    expect(git("whatchanged")).toBeNull()
    expect(git("format-diff", "--stdout")).toBeNull()
  })

  it("tolerates the Windows program name", () => {
    expect(gitReadOnlyRule.sanitize(["Git.EXE", "status"])).toEqual(["git", "--no-pager", "status"])
  })

  it("accepts an explicit --no-pager the model already passed", () => {
    expect(git("--no-pager", "status")).toEqual(["git", "--no-pager", "status"])
  })
})
