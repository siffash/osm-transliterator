import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  downloadWheel,
  GRID_ENTRY,
  GRID_WHEEL_URL,
  parseCountryGrid,
  readCountryGrid,
  readZipEntry,
  sha256,
} from "./country-grid-file";
import { gridSql, makeZip, POINT_HEX } from "../../test/country-grid";

describe("readZipEntry", () => {
  it("reads a deflated and a stored entry by name", () => {
    const zip = makeZip([
      { name: "a.txt", data: Buffer.from("first") },
      { name: "b/c.txt", data: Buffer.from("second"), method: 0 },
    ]);
    expect(readZipEntry(zip, "a.txt").toString()).toBe("first");
    expect(readZipEntry(zip, "b/c.txt").toString()).toBe("second");
  });

  it("says which entry is missing", () => {
    const zip = makeZip([{ name: "a.txt", data: Buffer.from("x") }]);
    expect(() => readZipEntry(zip, "nope.txt")).toThrow("The zip file has no nope.txt");
  });

  it("refuses a file that is not a zip", () => {
    expect(() => readZipEntry(Buffer.alloc(100), "a.txt")).toThrow(/Not a zip file/);
  });
});

describe("parseCountryGrid", () => {
  it("reads the data date and the COPY rows", () => {
    const grid = parseCountryGrid(
      gridSql([`ca\t9.5e12\t${POINT_HEX}`, `fr\t5.5e11\t${POINT_HEX}`, "\\N\t\\N\t\\N"]),
    );
    expect(grid).toEqual({
      dataDate: "2024-06-10",
      rows: [
        { countryCode: "ca", area: 9.5e12, geometry: POINT_HEX },
        { countryCode: "fr", area: 5.5e11, geometry: POINT_HEX },
        { countryCode: null, area: null, geometry: null },
      ],
    });
  });

  it("refuses a file without the header, the COPY or its end", () => {
    expect(() => parseCountryGrid(gridSql([]).replace("data as of", "from"))).toThrow(
      /no data date/,
    );
    expect(() => parseCountryGrid(gridSql([]).replace("COPY", "-- COPY"))).toThrow(/no COPY/);
    expect(() => parseCountryGrid(gridSql([`ca\t1\t${POINT_HEX}`]).split("\n\\.")[0])).toThrow(
      /ends inside its COPY/,
    );
  });

  it("refuses a malformed row, naming its line", () => {
    expect(() => parseCountryGrid(gridSql(["ca\t1"]))).toThrow(
      "Line 12 of the country grid file has 2 fields, not 3",
    );
    expect(() => parseCountryGrid(gridSql([`ca\tbig\t${POINT_HEX}`]))).toThrow(/bad area: big/);
    expect(() => parseCountryGrid(gridSql(["ca\t1\tPOINT(1 2)"]))).toThrow(/bad geometry/);
  });
});

describe("readCountryGrid", () => {
  const wheel = makeZip([
    { name: "nominatim_db/__init__.py", data: Buffer.from("") },
    { name: GRID_ENTRY, data: gzipSync(gridSql([`ca\t1\t${POINT_HEX}`])) },
  ]);

  it("reads the grid out of a wheel with the expected SHA-256", () => {
    expect(readCountryGrid(wheel, sha256(wheel))).toEqual({
      dataDate: "2024-06-10",
      rows: [{ countryCode: "ca", area: 1, geometry: POINT_HEX }],
    });
  });

  it("refuses any other file, before reading it", () => {
    expect(() => readCountryGrid(wheel)).toThrow(
      /^The file is not the nominatim-db 5\.3\.3 wheel: its SHA-256 is [0-9a-f]{64}, expected 6ecfeaf9/,
    );
  });
});

describe("downloadWheel", () => {
  it("fetches the pinned URL", async () => {
    const urls: string[] = [];
    const body = await downloadWheel(async url => {
      urls.push(url);
      return new Response("bytes");
    });
    expect(urls).toEqual([GRID_WHEEL_URL]);
    expect(body.toString()).toBe("bytes");
  });

  it("names the URL and the HTTP status on a failed response", async () => {
    const failure = downloadWheel(async () => new Response("", { status: 503 }));
    await expect(failure).rejects.toThrow(`Downloading ${GRID_WHEEL_URL} failed: HTTP 503`);
    await expect(failure).rejects.toHaveProperty("cause.status", 503);
  });

  it("names the network error and keeps it as the cause", async () => {
    const network = Object.assign(new Error("getaddrinfo ENOTFOUND files.pythonhosted.org"), {
      code: "ENOTFOUND",
    });
    const failure = downloadWheel(async () => {
      throw new TypeError("fetch failed", { cause: network });
    });
    await expect(failure).rejects.toThrow(
      `Downloading ${GRID_WHEEL_URL} failed: getaddrinfo ENOTFOUND files.pythonhosted.org`,
    );
    await expect(failure).rejects.toHaveProperty("cause.cause", network);
  });

  it("passes an abort through unchanged", async () => {
    const controller = new AbortController();
    const reason = new Error("Stopped by SIGINT");
    controller.abort(reason);
    await expect(
      downloadWheel(async (_url, { signal }) => {
        signal?.throwIfAborted();
        return new Response("");
      }, controller.signal),
    ).rejects.toBe(reason);
  });
});
