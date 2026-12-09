import { describe, expect, it, vi } from "vitest";
import type { MainIo } from "./cli-common";

vi.mock("./adapter/installed-packages", () => ({
  readInstalledPackages: () => {
    throw new Error("No package.json found for file:///nowhere/cli.mjs");
  },
}));

const { main } = await import("./main");

describe("--version when the installed packages cannot be read", () => {
  it("prints the error on stderr, without the usage hint, and exits 1", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const codes: number[] = [];
    const io: MainIo = {
      stdout: text => out.push(text),
      stderr: text => err.push(text),
      setExitCode: code => codes.push(code),
    };
    await main(["--version"], io);
    expect(out).toEqual([]);
    expect(err.join("")).toBe("Error: No package.json found for file:///nowhere/cli.mjs\n");
    expect(codes).toEqual([1]);
  });
});
