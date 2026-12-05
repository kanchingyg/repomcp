import type { RepomcpTool } from "../types.js";

export type ToolHandler = (
  args: Record<string, unknown>,
) => Promise<unknown> | unknown;

export type AdapterDiscovery = {
  tools: RepomcpTool[];
  handlers: Record<string, ToolHandler>;
};
