import { describe, expect, it } from "vitest"
import { unifiedDiff } from "./diff"

const lines = (count: number, prefix: string): string =>
  Array.from({ length: count }, (_, index) => `${prefix}${index}`).join("\n")

describe("unifiedDiff", () => {
  it("says so when nothing changed", () => {
    expect(unifiedDiff("a\nb\n", "a\nb\n")).toBe("(no change)")
  })

  it("shows the change with the lines around it, and not the rest of the file", () => {
    const before = ["one", "two", "three", "four", "five", "six", "seven", "eight"].join("\n")
    const after = before.replace("five", "CHANGED")

    const diff = unifiedDiff(before, after)

    expect(diff).toContain("@@ 第 5 行起：-1 +1 @@")
    expect(diff).toContain("-five")
    expect(diff).toContain("+CHANGED")
    // Three lines of context either side, and nothing beyond them: a preview
    // that pastes the whole file is a second file to read, not an answer.
    expect(diff).toContain(" two")
    expect(diff).toContain(" six")
    expect(diff).not.toContain("one")
    expect(diff.split("\n").filter((line) => line.startsWith(" "))).toHaveLength(6)
  })

  it("counts a pure addition as no removal", () => {
    const diff = unifiedDiff("a\nb", "a\nnew\nb")

    expect(diff).toContain("-0 +1")
    expect(diff).toContain("+new")
  })

  it("pairs the unchanged lines rather than deleting and re-adding everything", () => {
    // A naive prefix/suffix compare would report the whole file as changed here,
    // which is the difference between a reviewable diff and a wall of noise.
    const diff = unifiedDiff("a\nb\nc\nd", "a\nc\nd")

    expect(diff.split("\n").filter((line) => line.startsWith("-"))).toEqual(["-b"])
    expect(diff.split("\n").filter((line) => line.startsWith("+"))).toEqual([])
  })

  it("caps the output and says what it left out", () => {
    const diff = unifiedDiff(lines(50, "old"), lines(50, "new"), { maxLines: 10 })

    expect(diff).toContain("差异过长，只显示前 10 行")
    expect(diff.split("\n").length).toBeLessThanOrEqual(12)
  })

  it("gives up on a middle too large to align, rather than spending the memory", () => {
    const diff = unifiedDiff(lines(2100, "x"), lines(2100, "y"))

    expect(diff).toContain("差异过大无法逐行比对")
    expect(diff).toContain("2100 行 → 2100 行")
  })

  it("does align a middle that is large but affordable", () => {
    const diff = unifiedDiff(lines(600, "x"), lines(600, "y"), { maxLines: 4 })

    expect(diff).not.toContain("差异过大")
    expect(diff).toContain("@@ 第 1 行起：-600 +600 @@")
  })

  it("clips a single line that is longer than the card can hold", () => {
    const diff = unifiedDiff("x".repeat(400), "y".repeat(400))

    const changed = diff.split("\n").find((line) => line.startsWith("-")) ?? ""
    expect(changed.length).toBeLessThan(170)
    expect(changed.endsWith("…")).toBe(true)
  })
})
