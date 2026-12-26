import { describe, expect, it } from "vite-plus/test";
import { withAgentDeviceEnvironment, withThreadStateDirectory } from "./mcpSession.ts";

describe("device CLI environment", () => {
  it("preserves provider credentials and commands while routing devices to the owned daemon", () => {
    const environment = withAgentDeviceEnvironment(
      { PATH: "/provider/bin:/usr/bin", PROVIDER_KEY: "fixture" },
      {
        agentDeviceEnvironment: {
          PATH: "/t3/device/bin",
          PATH_SEPARATOR: ":",
          AGENT_DEVICE_DAEMON_BASE_URL: "http://127.0.0.1:9000",
          AGENT_DEVICE_DAEMON_AUTH_TOKEN: "fixture-device",
        },
      },
    );
    expect(environment).toEqual({
      PATH: "/t3/device/bin:/provider/bin:/usr/bin",
      PROVIDER_KEY: "fixture",
      AGENT_DEVICE_DAEMON_BASE_URL: "http://127.0.0.1:9000",
      AGENT_DEVICE_DAEMON_AUTH_TOKEN: "fixture-device",
    });
  });
});

describe("thread state folder", () => {
  it("fills in the folder, and drops variables naming it when the thread has none", () => {
    const environment = {
      KEY: "fixture",
      TOOL_PROFILE: "${T3CODE_THREAD_STATE_DIR}/browser",
    };
    expect(withThreadStateDirectory(environment, "/state/$&")).toEqual({
      KEY: "fixture",
      T3CODE_THREAD_STATE_DIR: "/state/$&",
      TOOL_PROFILE: "/state/$&/browser",
    });
    // An inherited folder belongs to the thread that started this server.
    expect(
      withThreadStateDirectory({ ...environment, T3CODE_THREAD_STATE_DIR: "/other" }, undefined),
    ).toEqual({ KEY: "fixture" });
  });
});
