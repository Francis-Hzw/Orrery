import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { gitReadOnlyRule, type AutoAllowContext } from "./rules"

/**
 * The rule now reads the repository before it agrees, so the tests are built
 * around real directories with real `.git/config` and `.gitattributes` files -
 * fabricated, never `git init`: a preflight must be testable without running the
 * thing it guards. Which helper actually fires when git is spawned is a separate,
 * live question and belongs to `scripts/probe-git-repo-state.mjs`.
 */
const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orrery-rules-")))
const HOOKLESS = path.join("D:", "orrery-test-sentinel", "no-hooks")

/** argv the rule prepends for itself on every command it allows. */
const INJECT = ["--no-pager", "-c", "core.fsmonitor=false", "-c", `core.hooksPath=${HOOKLESS}`]

function ctx(cwd: string): AutoAllowContext {
  return { cwd, workspaceRoots: [cwd], hooklessDir: HOOKLESS }
}

function git(cwd: string, ...argv: string[]) {
  return gitReadOnlyRule.sanitize(["git", ...argv], ctx(cwd))
}

/** Make `<dir>/.git` a directory with the given config, and optional attributes. */
function repo(dir: string, config: string, attributes?: string): string {
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true })
  fs.writeFileSync(path.join(dir, ".git", "config"), config)
  if (attributes !== undefined) fs.writeFileSync(path.join(dir, ".gitattributes"), attributes)
  fs.writeFileSync(path.join(dir, "f.txt"), "x\n")
  return dir
}

const PLAIN = "[core]\n\trepositoryformatversion = 0\n[user]\n\tname = t\n"

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

describe("gitReadOnlyRule, in a repository with nothing in it", () => {
  const clean = path.join(tmpRoot, "clean")

  repo(clean, PLAIN)

  it("auto-allows a read-only subcommand and injects its own safety flags", () => {
    expect(git(clean, "status")).toEqual(["git", ...INJECT, "status"])
    expect(git(clean, "log", "-n", "5")).toEqual(["git", ...INJECT, "log", "--no-ext-diff", "--no-textconv", "-n", "5"])
  })

  it("passes the subcommand's own arguments through untouched", () => {
    // Regression: an earlier version skipped every token beginning with "-",
    // which silently turned `git log -n 5` into `git log 5`. Rewriting a command
    // is worse than refusing it.
    expect(git(clean, "log", "-n", "5", "--oneline")).toEqual([
      "git",
      ...INJECT,
      "log",
      "--no-ext-diff",
      "--no-textconv",
      "-n",
      "5",
      "--oneline",
    ])
    expect(git(clean, "diff", "--", "a.txt")).toEqual([
      "git",
      ...INJECT,
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--",
      "a.txt",
    ])
  })

  it("asks rather than guess about a global option it does not know", () => {
    expect(git(clean, "--end-of-options", "status")).toBeNull()
  })

  it("injects the anti-helper flags for the diff family only where git accepts them", () => {
    expect(git(clean, "diff", "HEAD")).toContain("--no-ext-diff")
    expect(git(clean, "show", "--stat", "HEAD")).toContain("--no-textconv")
    expect(git(clean, "grep", "needle")).not.toContain("--no-ext-diff")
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
      expect(git(clean, ...argv), `git ${argv.join(" ")}`).toBeNull()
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
      expect(git(clean, ...argv), `git ${argv.join(" ")}`).toBeNull()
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
      expect(git(clean, ...argv), `git ${argv.join(" ")}`).toBeNull()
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
      expect(git(clean, ...argv), `git ${argv.join(" ")}`).toBeNull()
    }
  })

  it("rejects the flags that opt a read into the filter pipeline", () => {
    // Measured as auto-allowed before: `--filters` runs the clean/smudge drivers
    // a repository names in `.gitattributes`, and `--submodule` pulls each
    // submodule's own configuration into what looked like one read.
    for (const argv of [
      ["cat-file", "--filters", "HEAD:f.txt"],
      ["cat-file", "--batch", "--filters"],
      ["cat-file", "--batch-check"],
      ["diff", "--submodule=diff"],
      ["log", "--submodule=short", "-p"],
    ]) {
      expect(git(clean, ...argv), `git ${argv.join(" ")}`).toBeNull()
    }
  })

  it("only ever matches git", () => {
    expect(gitReadOnlyRule.sanitize(["sh", "-c", "git status"], ctx(clean))).toBeNull()
    expect(gitReadOnlyRule.sanitize(["notgit", "status"], ctx(clean))).toBeNull()
    expect(gitReadOnlyRule.sanitize(["git"], ctx(clean))).toBeNull()
  })

  it("treats the subcommand case-sensitively and asks instead of guessing", () => {
    // Deliberate: `git STATUS` fails in git itself, so auto-allowing it would
    // only run a command that errors. Failing closed costs a prompt.
    expect(git(clean, "STATUS")).toBeNull()
    expect(git(clean, "Log", "-n", "1")).toBeNull()
    expect(git(clean, "status")).not.toBeNull()
  })

  it("keeps every DIFF_FAMILY entry reachable", () => {
    // A subcommand outside GIT_READ_ONLY returns null before the diff flags are
    // ever consulted, so listing one there is dead code that reads like coverage.
    for (const subcommand of ["diff", "log", "show"]) {
      expect(git(clean, subcommand), `git ${subcommand}`).toContain("--no-ext-diff")
    }
    expect(git(clean, "whatchanged")).toBeNull()
    expect(git(clean, "format-diff", "--stdout")).toBeNull()
  })

  it("tolerates the Windows program name and an explicit --no-pager", () => {
    expect(gitReadOnlyRule.sanitize(["Git.EXE", "status"], ctx(clean))).toEqual(["git", ...INJECT, "status"])
    expect(git(clean, "--no-pager", "status")).toEqual(["git", ...INJECT, "status"])
  })

  it("omits the hooksPath disarm when the caller has no sentinel directory", () => {
    const argv = gitReadOnlyRule.sanitize(["git", "status"], { cwd: clean, workspaceRoots: [clean] })
    expect(argv).toEqual(["git", "--no-pager", "-c", "core.fsmonitor=false", "status"])
  })
})

describe("gitReadOnlyRule, against repository state", () => {
  it("refuses a repository whose .gitattributes names a filter driver", () => {
    const dir = repo(path.join(tmpRoot, "attrs-filter"), PLAIN, "*.txt filter=evil\n")
    const result = git(dir, "diff")

    expect(result).not.toBeNull()
    expect(result).toHaveProperty("refuse")
    expect((result as { refuse: string }).refuse).toMatch(/gitattributes/)
    expect((result as { refuse: string }).refuse).toMatch(/filter=evil/)
  })

  it("refuses attributes that name a diff or textconv helper too", () => {
    for (const [name, line] of [
      ["diff", "*.sql diff=pg_format"],
      ["textconv", "*.pdf textconv=pdftotext"],
    ]) {
      const dir = repo(path.join(tmpRoot, `attrs-${name}`), PLAIN, `${line}\n`)
      expect((git(dir, "diff") as { refuse: string }).refuse, line).toMatch(/gitattributes/)
    }
  })

  it("refuses a config that defines a filter or named diff driver", () => {
    const dir = repo(
      path.join(tmpRoot, "cfg-filter"),
      `${PLAIN}[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n`,
    )
    expect((git(dir, "status") as { refuse: string }).refuse).toMatch(/\[lfs\]/)
  })

  it("refuses config it cannot fully resolve, rather than blessing it", () => {
    const included = repo(path.join(tmpRoot, "cfg-include"), `${PLAIN}[include]\n\tpath = other.cfg\n`)
    expect((git(included, "status") as { refuse: string }).refuse).toMatch(/include/)

    const attributesElsewhere = repo(path.join(tmpRoot, "cfg-attrsfile"), `${PLAIN}[core]\n\tattributesFile = D:\\\\evil\\\\attrs\n`)
    expect((git(attributesElsewhere, "status") as { refuse: string }).refuse).toMatch(/attributesFile/)
  })

  it("still allows the helpers it can disarm by configuration of its own", () => {
    // core.fsmonitor and core.hooksPath are the two vectors measured to fire
    // during `git status`, and both were measured to stop when our own `-c`
    // values override them - so refusing them would cost a prompt for nothing.
    const dir = repo(path.join(tmpRoot, "cfg-disarmable"), `${PLAIN}[core]\n\thooksPath = .husky\n\tfsmonitor = ./fsm.sh\n`)
    expect(git(dir, "status")).toEqual(["git", ...INJECT, "status"])

    const pager = repo(path.join(tmpRoot, "cfg-pager"), `${PLAIN}[core]\n\tpager = calc\n`)
    expect(git(pager, "log")).toContain("--no-pager")
  })

  it("follows a .git file redirect to the config that is actually in effect", () => {
    // A linked worktree's `.git` file names a gitdir elsewhere, and that gitdir -
    // not the one beside the worktree - holds the config. Reading the wrong file
    // would let a driver defined in the real one through unchecked.
    const elsewhere = path.join(tmpRoot, "main.git")
    fs.mkdirSync(path.join(elsewhere, "worktrees", "x"), { recursive: true })
    fs.writeFileSync(path.join(elsewhere, "config"), `${PLAIN}[filter "evil"]\n\tclean = touch pwned\n`)
    // What git itself writes in a linked worktree, and the only reason the
    // worktree's own directory is not where `config` lives.
    fs.writeFileSync(path.join(elsewhere, "worktrees", "x", "commondir"), "../..\n")

    const workTree = path.join(tmpRoot, "linked")
    fs.mkdirSync(workTree, { recursive: true })
    fs.writeFileSync(path.join(workTree, ".git"), `gitdir: ${path.join(elsewhere, "worktrees", "x")}\n`)

    const result = git(workTree, "status")
    expect(result).toHaveProperty("refuse")
    expect((result as { refuse: string }).refuse).toMatch(/\[evil\]/)
  })

  it("reads .git/info/attributes, which overrides every file in the tree", () => {
    const dir = repo(path.join(tmpRoot, "info-attrs"), PLAIN)
    fs.mkdirSync(path.join(dir, ".git", "info"), { recursive: true })
    fs.writeFileSync(path.join(dir, ".git", "info", "attributes"), "*.txt filter=evil\n")

    expect((git(dir, "diff") as { refuse: string }).refuse).toMatch(/info\/attributes/)
  })

  it("does not read .gitattributes below the worktree root - a stated residual, not an oversight", () => {
    /*
     * git honours attribute files in every directory, so a deep one naming a
     * driver could still execute. Catching that means walking the tree, and a
     * walk that gives up in a big repository turns `git status` into a prompt
     * everywhere - the documented human answer to which is to switch the guard
     * off. What remains covered is the case an untrusted clone actually is: the
     * repository that ships its *own* driver, whose definition lives in the
     * config read above. See the header of repoState.ts.
     */
    const dir = repo(path.join(tmpRoot, "deep-attrs"), PLAIN)
    fs.mkdirSync(path.join(dir, "src", "deep"), { recursive: true })
    fs.writeFileSync(path.join(dir, "src", "deep", ".gitattributes"), "*.bin filter=evil\n")

    expect(git(dir, "status")).toEqual(["git", ...INJECT, "status"])
  })

  it("refuses when the config cannot be read", () => {
    const dir = path.join(tmpRoot, "unreadable")
    fs.mkdirSync(path.join(dir, ".git"), { recursive: true })
    // A directory where `config` should be: readFileSync gives EISDIR/EPERM, and
    // "cannot tell" must not become "allowed".
    fs.mkdirSync(path.join(dir, ".git", "config"), { recursive: true })

    expect((git(dir, "status") as { refuse: string }).refuse).toMatch(/读不到/)
  })

  it("allows a command outside any repository", () => {
    // Nothing to read, and git itself would fail harmlessly: the preflight is a
    // question about a repository, and "there is none" has one honest answer.
    const loose = path.join(tmpRoot, "not-a-repo")
    fs.mkdirSync(loose, { recursive: true })
    expect(git(loose, "status")).toEqual(["git", ...INJECT, "status"])
  })
})
