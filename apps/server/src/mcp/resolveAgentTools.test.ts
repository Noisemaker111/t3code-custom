import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  childOmittedMcpServers,
  listAgentTools,
  resolveAgentTools,
} from "./resolveAgentTools.ts";

const projectId = ProjectId.make("project-a");
const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");

const skill = (name: string, enabled = true) => ({ name, path: `/skills/${name}`, enabled });
const provider = (
  instanceId: ProviderInstanceId,
  skills: ReturnType<typeof skill>[],
): ServerProvider => ({ instanceId, skills }) as unknown as ServerProvider;

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    github: {
      enabled: false,
      transport: { type: "http", url: "https://api.example.com/mcp", headers: [] },
    },
    docs: {
      enabled: true,
      transport: { type: "stdio", command: "node", args: ["docs.mjs"], env: [] },
    },
  },
  disabledSkills: ["grill-me"],
  projectSettingsOverrides: {
    [projectId]: {
      mcpServers: {
        tracker: {
          enabled: true,
          transport: { type: "stdio", command: "tracker-mcp", args: [], env: [] },
        },
      },
    },
  },
} satisfies ServerSettings;

describe("listAgentTools", () => {
  it("shows the thread's switches next to what settings give", () => {
    const overrides = { mcpServers: { github: true, docs: false }, skills: { "grill-me": true } };
    const listed = listAgentTools({
      settings,
      projectId,
      overrides,
      providers: [
        provider(claude, [skill("grill-me"), skill("Review"), skill("off-in-provider", false)]),
        provider(codex, [skill("review")]),
      ],
    });

    expect(listed.mcpServers).toEqual([
      {
        name: "docs",
        summary: "node docs.mjs",
        definedBy: "settings",
        settingsEnabled: true,
        enabled: false,
      },
      {
        name: "github",
        summary: "https://api.example.com/mcp",
        definedBy: "settings",
        settingsEnabled: false,
        enabled: true,
      },
      {
        name: "tracker",
        summary: "tracker-mcp",
        definedBy: "project",
        settingsEnabled: true,
        enabled: true,
      },
    ]);
    // Skills are one row per name across providers; one a provider turned off is not offered.
    expect(listed.skills).toEqual([
      { name: "grill-me", providers: [claude], settingsEnabled: false, enabled: true },
      { name: "Review", providers: [claude, codex], settingsEnabled: true, enabled: true },
    ]);
    // Sessions get the same answer the list shows.
    expect(
      resolveAgentTools(settings, projectId, overrides).servers.map((server) => server.name),
    ).toEqual(["github", "tracker"]);
  });
});

const childTrimSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    canvas: {
      enabled: true,
      transport: { type: "stdio", command: "canvas-mcp", args: [], env: [] },
    },
    "thread-control": {
      enabled: true,
      transport: { type: "http", url: "https://tc.example.com/mcp", headers: [] },
    },
    browse: {
      enabled: true,
      transport: { type: "stdio", command: "browse-mcp", args: [], env: [] },
    },
    windows: {
      enabled: true,
      transport: { type: "stdio", command: "windows-mcp", args: [], env: [] },
    },
    "t3-code": {
      enabled: true,
      transport: { type: "http", url: "https://t3.example.com/mcp", headers: [] },
    },
  },
} satisfies ServerSettings;

describe("child MCP trim", () => {
  it("defaults to canvas and thread-control, honors the off switch and the override list", () => {
    expect([...childOmittedMcpServers({})].toSorted()).toEqual(["canvas", "thread-control"]);
    expect([...childOmittedMcpServers({ T3_CHILD_MCP_TRIM_OFF: "1" })]).toEqual([]);
    expect([...childOmittedMcpServers({ T3_CHILD_OMITTED_MCP_SERVERS: "docs, tracker" })]).toEqual(
      ["docs", "tracker"],
    );
    expect([...childOmittedMcpServers({ T3_CHILD_OMITTED_MCP_SERVERS: "" })]).toEqual([]);
    expect([...childOmittedMcpServers({ T3_CHILD_OMITTED_MCP_SERVERS: "canvas, canvas" })]).toEqual(
      ["canvas"],
    );
  });

  it("main threads keep every server; delegated children lose canvas and thread-control", () => {
    const savedOff = process.env.T3_CHILD_MCP_TRIM_OFF;
    const savedList = process.env.T3_CHILD_OMITTED_MCP_SERVERS;
    delete process.env.T3_CHILD_MCP_TRIM_OFF;
    delete process.env.T3_CHILD_OMITTED_MCP_SERVERS;
    try {
      const main = resolveAgentTools(childTrimSettings, null);
      expect(main.servers.map((server) => server.name)).toEqual([
        "browse",
        "canvas",
        "t3-code",
        "thread-control",
        "windows",
      ]);
      expect(main.disabledAgentMcpServers).toBeUndefined();

      const child = resolveAgentTools(childTrimSettings, null, undefined, { subagent: true });
      expect(child.servers.map((server) => server.name)).toEqual(["browse", "t3-code", "windows"]);
      // The agent's own copies are switched off too where the provider honors it.
      expect(child.disabledAgentMcpServers).toEqual(["canvas", "thread-control"]);
      expect(child.fingerprint).not.toEqual(main.fingerprint);
    } finally {
      if (savedOff === undefined) delete process.env.T3_CHILD_MCP_TRIM_OFF;
      else process.env.T3_CHILD_MCP_TRIM_OFF = savedOff;
      if (savedList === undefined) delete process.env.T3_CHILD_OMITTED_MCP_SERVERS;
      else process.env.T3_CHILD_OMITTED_MCP_SERVERS = savedList;
    }
  });

  it("T3_CHILD_MCP_TRIM_OFF=1 keeps every server on children", () => {
    vi.stubEnv("T3_CHILD_MCP_TRIM_OFF", "1");
    try {
      const child = resolveAgentTools(childTrimSettings, null, undefined, { subagent: true });
      expect(child.servers.map((server) => server.name)).toEqual([
        "browse",
        "canvas",
        "t3-code",
        "thread-control",
        "windows",
      ]);
      expect(child.disabledAgentMcpServers).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("resolveAgentTools", () => {
  it("turns off only the agents' own servers, never one T3 gives them", () => {
    const off = { ...settings, disabledAgentMcpServers: ["figma", "docs", "tracker", "figma"] };
    const tools = resolveAgentTools(off, projectId);
    expect(tools.disabledAgentMcpServers).toEqual(["figma"]);
    expect(tools.servers.map((server) => server.name)).toEqual(["docs", "tracker"]);
    // The notice and every project agree: a name T3 defines in a project is never "turned off".
    expect(resolveAgentTools(off, null).disabledAgentMcpServers).toEqual(["figma"]);
    expect(["figma", "docs", "tracker"].filter((name) => isAgentMcpServerOff(off, name))).toEqual([
      "figma",
    ]);
  });
});
