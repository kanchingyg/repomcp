import { describe, expect, it } from "vitest";
import { slimAnnotations } from "../src/bridge.js";
import { refineTools } from "../src/surface/essence.js";

describe("tools/list slimming", () => {
  it("drops annotation values the spec already implies", () => {
    expect(slimAnnotations({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true })).toEqual({ readOnlyHint: true });
    expect(slimAnnotations({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true })).toBeUndefined();
    expect(slimAnnotations({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false })).toEqual({ destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });
  it("collapses optional nullable params and drops filler positional descriptions", () => {
    const { tools } = refineTools([
      {
        name: "t",
        description: "Do t",
        inputSchema: {
          type: "object",
          properties: { round: { anyOf: [{ type: "string" }, { type: "null" }] }, must: { anyOf: [{ type: "string" }, { type: "null" }] }, dir: { type: "string", description: "Positional: dir" } },
          required: ["must"],
        },
      },
    ]);
    const p = tools[0].inputSchema.properties!;
    expect(p.round).toEqual({ type: "string" });
    expect(p.must.anyOf).toHaveLength(2);
    expect(p.dir).toEqual({ type: "string" });
  });
});
