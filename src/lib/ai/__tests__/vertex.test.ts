import { describe, expect, it } from "vitest";
import { inferPlatform } from "../platforms";
import { parseVertexAddress, VERTEX_GLOBAL_HOST, vertexAddress } from "../vertex";

describe("vertexAddress / parseVertexAddress", () => {
  it("uses the global host and default route when both fields are empty", () => {
    expect(vertexAddress("", "")).toEqual({ host: VERTEX_GLOBAL_HOST, path: undefined });
  });

  it("builds a project-scoped global path when only project is provided", () => {
    expect(vertexAddress("my-proj", "")).toEqual({
      host: VERTEX_GLOBAL_HOST,
      path: "/v1/projects/my-proj/locations/global/publishers/google",
    });
  });

  it("switches to the regional host and builds the project/region path when both are provided", () => {
    expect(vertexAddress("my-proj", "us-central1")).toEqual({
      host: "https://us-central1-aiplatform.googleapis.com",
      path: "/v1/projects/my-proj/locations/us-central1/publishers/google",
    });
  });

  it("switches to the regional host with default path when only region is provided", () => {
    expect(vertexAddress("", "us-central1")).toEqual({
      host: "https://us-central1-aiplatform.googleapis.com",
      path: undefined,
    });
  });

  it("normalizes whitespace, casing, and explicit global", () => {
    expect(vertexAddress(" My-Proj ", " GLOBAL ")).toEqual({
      host: VERTEX_GLOBAL_HOST,
      path: "/v1/projects/my-proj/locations/global/publishers/google",
    });
  });

  it("round-trips back through parseVertexAddress and infers platform as vertex", () => {
    const cases: Array<[string, string, { project: string; region: string }]> = [
      ["", "", { project: "", region: "" }],
      ["my-proj", "", { project: "my-proj", region: "" }],
      ["my-proj", "us-central1", { project: "my-proj", region: "us-central1" }],
      ["", "us-central1", { project: "", region: "us-central1" }],
      [" My-Proj ", " GLOBAL ", { project: "my-proj", region: "" }],
    ];
    for (const [project, region, expected] of cases) {
      const { host, path } = vertexAddress(project, region);
      expect(parseVertexAddress(host, path)).toEqual(expected);
      expect(inferPlatform(`${host}${path ?? "/v1/publishers/google"}`, "gemini_compat")).toBe("vertex");
    }
  });

  it("extracts project and region when path is an absolute regional URL", () => {
    expect(parseVertexAddress(
      VERTEX_GLOBAL_HOST,
      "https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1/publishers/google",
    )).toEqual({ project: "my-proj", region: "us-central1" });
    expect(parseVertexAddress(
      VERTEX_GLOBAL_HOST,
      "https://europe-west4-aiplatform.googleapis.com/v1/publishers/google",
    )).toEqual({ project: "", region: "europe-west4" });
  });
});
