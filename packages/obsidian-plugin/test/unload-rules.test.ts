import { describe, expect, it } from "vitest";
import { isFolderUnloaded, isUnloadedBy, parseUnloadRules, setFolderUnloaded } from "../src/unload";

const unloaded = (lines: string[], path: string) => isUnloadedBy(parseUnloadRules(lines), path);

describe("unload rules (gitignore-style folders)", () => {
  it("a folder line unloads everything inside it, at any depth — and nothing outside", () => {
    const r = ["health/diary"];
    expect(unloaded(r, "health/diary/2026/01/a.md")).toBe(true);
    expect(unloaded(r, "health/diary.md")).toBe(false); // a file of the same name is not inside it
    expect(unloaded(r, "health/diary-old/a.md")).toBe(false); // prefix of a name ≠ inside the folder
    expect(unloaded(r, "health/events/a.md")).toBe(false);
  });

  it("is anchored at the vault root (unlike an unanchored gitignore pattern)", () => {
    expect(unloaded(["attachments"], "notes/attachments/a.png")).toBe(false);
    expect(unloaded(["attachments"], "attachments/a.png")).toBe(true);
  });

  it("tolerates leading/trailing slashes, comments and blank lines; drops a root rule", () => {
    const r = ["# phone", "", "/wiki/", "./archive", "/", "!"];
    expect(parseUnloadRules(r).map((x) => x.folder)).toEqual(["wiki", "archive"]);
    expect(unloaded(r, "wiki/a.md")).toBe(true);
    expect(unloaded(r, "archive/a.md")).toBe(true);
    expect(unloaded(r, "a.md")).toBe(false);
  });

  it("a ! exception re-includes a subfolder of an unloaded parent (git can't; we can)", () => {
    const r = ["wiki", "!wiki/питание"];
    expect(unloaded(r, "wiki/дом/a.md")).toBe(true);
    expect(unloaded(r, "wiki/питание/Мои продукты.md")).toBe(false);
    expect(unloaded(r, "wiki/питание/sub/x.md")).toBe(false);
  });

  it("last matching rule wins", () => {
    expect(unloaded(["!wiki/питание", "wiki"], "wiki/питание/a.md")).toBe(true);
    expect(unloaded(["wiki", "!wiki/питание", "wiki/питание/old"], "wiki/питание/old/a.md")).toBe(true);
    expect(unloaded(["wiki", "!wiki/питание", "wiki/питание/old"], "wiki/питание/a.md")).toBe(false);
  });

  it("matches by node identity: case-insensitive and NFC", () => {
    expect(unloaded(["Archive"], "archive/a.md")).toBe(true);
    expect(unloaded(["архив"], "Архив/a.md")).toBe(true);
    // "й" decomposed (NFD) vs composed
    expect(unloaded(["мой".normalize("NFD")], "мой/a.md".normalize("NFC"))).toBe(true);
  });

  it("supports * (one segment) and ** (any number of segments)", () => {
    expect(unloaded(["diary/*/attachments"], "diary/2024/attachments/a.png")).toBe(true);
    expect(unloaded(["diary/*/attachments"], "diary/2024/x/attachments/a.png")).toBe(false);
    expect(unloaded(["diary/**/attachments"], "diary/2024/x/attachments/a.png")).toBe(true);
    expect(unloaded(["diary/**/attachments"], "diary/attachments/a.png")).toBe(true);
    expect(unloaded(["**/_files"], "wiki/x/_files/a.png")).toBe(true);
    expect(unloaded(["diary/20*"], "diary/2024/a.md")).toBe(true);
    expect(unloaded(["diary/20*"], "diary/19/a.md")).toBe(false);
  });

  it("isFolderUnloaded reports a folder's own state", () => {
    const r = parseUnloadRules(["wiki", "!wiki/питание"]);
    expect(isFolderUnloaded(r, "wiki")).toBe(true);
    expect(isFolderUnloaded(r, "wiki/питание")).toBe(false);
    expect(isFolderUnloaded(r, "notes")).toBe(false);
  });
});

describe("setFolderUnloaded (folder menu Unload / Load)", () => {
  it("unload appends a rule; unloading again is a no-op", () => {
    expect(setFolderUnloaded([], "wiki", true)).toEqual(["wiki"]);
    expect(setFolderUnloaded(["wiki"], "wiki/", true)).toEqual(["wiki"]);
  });

  it("load removes the folder's own rule rather than stacking an exception", () => {
    expect(setFolderUnloaded(["wiki", "archive"], "wiki", false)).toEqual(["archive"]);
  });

  it("load of a subfolder inside an unloaded parent appends a ! exception", () => {
    expect(setFolderUnloaded(["wiki"], "wiki/питание", false)).toEqual(["wiki", "!wiki/питание"]);
  });

  it("acting on a folder sets its whole subtree: rules inside it are dropped", () => {
    expect(setFolderUnloaded(["wiki", "!wiki/питание", "wiki/питание/old"], "wiki", false)).toEqual([]);
    expect(setFolderUnloaded(["!x", "wiki/a", "wiki/b"], "wiki", true)).toEqual(["!x", "wiki"]);
  });

  it("re-unloading an excepted subfolder removes the exception instead of adding a rule", () => {
    expect(setFolderUnloaded(["wiki", "!wiki/питание"], "wiki/питание", true)).toEqual(["wiki"]);
  });

  it("leaves comments and wildcard rules alone", () => {
    expect(setFolderUnloaded(["# mine", "**/_files"], "wiki", true)).toEqual(["# mine", "**/_files", "wiki"]);
  });
});
