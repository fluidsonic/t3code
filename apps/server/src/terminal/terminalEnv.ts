import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";

// The tmux/screen/Zellij keys name the multiplexer pane that launched the server,
// so inheriting them points multiplexer-aware tools at that unrelated pane.
const TERMINAL_ENV_BLOCKLIST = new Set([
  "PORT",
  "ELECTRON_RENDERER_PORT",
  "ELECTRON_RUN_AS_NODE",
  "TMUX",
  "TMUX_PANE",
  "STY",
  "WINDOW",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "ZELLIJ_PANE_ID",
]);

function shouldExcludeTerminalEnvKey(key: string): boolean {
  const normalizedKey = key.toUpperCase();
  if (normalizedKey.startsWith("T3CODE_")) {
    return true;
  }
  if (normalizedKey.startsWith("VITE_")) {
    return true;
  }
  return TERMINAL_ENV_BLOCKLIST.has(normalizedKey);
}

// `npx t3` exports the launching Node's own prefix as npm_config_prefix. In a terminal it makes nvm
// refuse to switch, or sends global installs to that Node. Any other prefix is the user's choice.
function launcherNpmPrefix(
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform === "win32") return undefined;
  const execPath = baseEnv.npm_node_execpath;
  if (!execPath) return undefined;
  // Homebrew's Node runs from <prefix>/Cellar/<formula>/<version>/bin/node.
  return execPath.replace(/(?:\/Cellar\/[^/]+\/[^/]+)?\/bin\/node$/u, "");
}

/** The server's environment without the keys that belong to the server process itself. */
export function withoutServerEnvKeys(
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const npmPrefix = launcherNpmPrefix(baseEnv, platform);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (shouldExcludeTerminalEnvKey(key)) continue;
    if (key === "npm_config_prefix" && value === npmPrefix) continue;
    env[key] = value;
  }
  return env;
}

/** The environment a command the user runs inherits, as the integrated terminal gets it. */
export function inheritedShellEnv(
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  return stripAppImageRuntimeEnv(withoutServerEnvKeys(baseEnv, platform));
}
