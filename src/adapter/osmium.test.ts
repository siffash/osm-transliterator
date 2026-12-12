import { describe, expect, it } from "vitest";
import { parseFileInfo } from "./osmium";

describe("parseFileInfo", () => {
  it("reads the history flag, the first box and the string options", () => {
    const json = JSON.stringify({
      file: { name: "quebec-latest.osm.pbf", format: "PBF" },
      header: {
        boxes: [
          [-79.840396, 44.958969, -57.089082, 62.626196],
          [0, 0, 1, 1],
        ],
        with_history: false,
        option: {
          generator: "osmium/1.16.0",
          osmosis_replication_timestamp: "2026-12-04T21:21:30Z",
          sorting: "Type_then_ID",
        },
      },
    });
    expect(parseFileInfo(json)).toEqual({
      format: "PBF",
      withHistory: false,
      box: [-79.840396, 44.958969, -57.089082, 62.626196],
      options: {
        generator: "osmium/1.16.0",
        osmosis_replication_timestamp: "2026-12-04T21:21:30Z",
        sorting: "Type_then_ID",
      },
    });
  });

  it("leaves the box out when there is none or it is malformed", () => {
    expect(parseFileInfo(JSON.stringify({ header: { boxes: [], option: {} } }))).toEqual({
      withHistory: false,
      options: {},
    });
    expect(parseFileInfo(JSON.stringify({ header: { boxes: [[0, 1, "x", 3]] } })).box).toBe(
      undefined,
    );
    expect(parseFileInfo(JSON.stringify({}))).toEqual({ withHistory: false, options: {} });
  });

  it("reads a history file as one", () => {
    expect(parseFileInfo(JSON.stringify({ header: { with_history: true } })).withHistory).toBe(
      true,
    );
  });
});
