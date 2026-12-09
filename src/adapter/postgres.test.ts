import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectionConfig, NO_PASSWORD_MESSAGE, NUL_IN_CONNECTION_MESSAGE } from "./postgres";

const directories: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const passwordFile = (lines: string[]): string => {
  const directory = mkdtempSync(join(tmpdir(), "osmt-pgpass-"));
  directories.push(directory);
  const file = join(directory, "pgpass");
  writeFileSync(file, `${lines.join("\n")}\n`);
  chmodSync(file, 0o600);
  return file;
};

const URL_WITHOUT_PASSWORD = "postgresql://mapper@db.example.org:5433/osm";

const PG_CONNECTION = { host: "db.example.org", port: 5433, database: "osm", user: "mapper" };

const askPassword = async (env: Record<string, string> = {}): Promise<unknown> => {
  const { password } = connectionConfig(URL_WITHOUT_PASSWORD, env);
  if (typeof password !== "function") throw new Error("expected a password lookup");
  return (password as (connection: typeof PG_CONNECTION) => Promise<string>)(PG_CONNECTION);
};

describe("connectionConfig", () => {
  it("reads the connection string as pg does, without keeping it as a string", () => {
    const config = connectionConfig(
      "postgresql://mapper:s%40cret@db.example.org:5433/osm?application_name=mine",
      {},
    );
    expect(config).toMatchObject({
      host: "db.example.org",
      port: 5433,
      database: "osm",
      user: "mapper",
      password: "s@cret",
      application_name: "mine",
    });
    expect(config.connectionString).toBeUndefined();
  });

  it.each([
    "postgresql://mapper@db.example.org/osm%00?search_path=evil",
    "postgresql://map%00per@db.example.org/osm",
    "postgresql://mapper:se%00cret@db.example.org/osm",
    "postgresql://mapper@db.example.org/osm?application_name=a%00search_path%00evil",
    "postgresql://mapper@db.example.org/osm?options=-c%20a%00b",
  ])("refuses a NUL character anywhere in the connection string: %s", url => {
    expect(() => connectionConfig(url, {})).toThrow(NUL_IN_CONNECTION_MESSAGE);
  });

  it("leaves the password to PGPASSWORD when the connection string has none", () => {
    const config = connectionConfig("postgresql://mapper@db.example.org/osm", {
      PGPASSWORD: "secret",
    });
    expect(config.password).toBeFalsy();
  });

  it("otherwise reads the password from the password file, as psql does", async () => {
    vi.stubEnv(
      "PGPASSFILE",
      passwordFile(["other.example.org:*:*:*:wrong", "db.example.org:5433:osm:mapper:secret"]),
    );
    await expect(askPassword()).resolves.toBe("secret");
  });

  it("stops with a message naming both ways when the password file has no line for the connection", async () => {
    vi.stubEnv("PGPASSFILE", passwordFile(["other.example.org:*:*:*:wrong"]));
    await expect(askPassword()).rejects.toThrow(NO_PASSWORD_MESSAGE);
    vi.stubEnv("PGPASSFILE", join(tmpdir(), "osmt-no-such-pgpass"));
    await expect(askPassword()).rejects.toThrow(NO_PASSWORD_MESSAGE);
    expect(NO_PASSWORD_MESSAGE).toContain("PGPASSWORD");
    expect(NO_PASSWORD_MESSAGE).toContain("~/.pgpass");
  });

  it("does not read the password file while PGPASSWORD is set, even to nothing", async () => {
    vi.stubEnv("PGPASSFILE", passwordFile(["db.example.org:5433:osm:mapper:secret"]));
    vi.stubEnv("PGPASSWORD", "");
    await expect(askPassword({ PGPASSWORD: "" })).rejects.toThrow(NO_PASSWORD_MESSAGE);
  });
});
