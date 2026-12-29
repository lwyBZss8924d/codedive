import { expect, test } from "bun:test";
import { checkBlob, inspect } from "./public";

const bytes = (text: string) => new TextEncoder().encode(text);

test("reject machine-specific paths even inside quoted values", () => {
  for (const root of ["home", "Users"]) {
    const absolute = ["", root, "fixture", "private", "file"].join("/");
    expect(checkBlob("fixture", bytes(JSON.stringify({ value: absolute })))).toBe("machine-local path");
  }
  const win = ["C:", "Users", "fixture", "file"].join("\\");
  expect(checkBlob("fixture", bytes(win))).toBe("machine-local path");
});

test("flag private file types and key headers without leaking the input", () => {
  expect(checkBlob("nested/fixture.pem", bytes(""))).toBe("private file name");
  expect(checkBlob("nested/.env.local", bytes(""))).toBe("private file name");
  const header = ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ");
  expect(checkBlob("ordinary.txt", bytes(header))).toBe("private key header");
});

test("portable examples remain usable", () => {
  expect(checkBlob("README.md", bytes("cd $HOME/example && pwd"))).toBeUndefined();
  expect(checkBlob("README.md", bytes("https://example.org/home/read/me"))).toBeUndefined();
});

test("reject tracked runtime paths independently of harmless contents", () => {
  for (const parts of [
    [".teamloom", "sessions", "fixture.jsonl"],
    [".codex-test", "state", "fixture.json"],
    [".agents", "specs", "recall", "private", "fixture.txt"],
    ["nested", ".teamloom", "workspace", "fixture.txt"],
  ]) {
    expect(checkBlob(parts.join("/"), bytes("ordinary"))).toBe("machine-local path");
  }
  expect(checkBlob("docs/teamloom/notes.md", bytes("ordinary"))).toBeUndefined();
});

test("never inspect an implicit branch head or a mismatched revision", () => {
  expect(() => inspect("HEAD")).toThrow(/full commit/);
  expect(() => inspect("0".repeat(40))).toThrow(/differs/);
});
