import { requireNativeModule } from "expo";
import Constants from "expo-constants";
import { File, Paths } from "expo-file-system";
import { getContentUriAsync } from "expo-file-system/legacy";
import { Platform } from "react-native";

export interface ApkRelease {
  readonly version: string;
  readonly apkUrl: string;
}

/** The GitHub repository whose latest release carries this build's successors, on Android builds made for it. */
export function apkUpdateRepository(): string | null {
  if (Platform.OS !== "android") return null;
  const repository: unknown = Constants.expoConfig?.extra?.apkUpdateRepository;
  return typeof repository === "string" && repository ? repository : null;
}

/** The latest release's APK when it isn't the installed version; releases are tagged `v<version>`. */
export function newerApkRelease(release: unknown, installedVersion: string): ApkRelease | null {
  if (typeof release !== "object" || release === null) return null;
  const { tag_name: tag, assets } = release as { tag_name?: unknown; assets?: unknown };
  if (typeof tag !== "string" || !Array.isArray(assets)) return null;
  const version = tag.replace(/^v/, "");
  const apk = assets.find(
    (asset): asset is { browser_download_url: string } =>
      typeof asset?.name === "string" &&
      asset.name.endsWith(".apk") &&
      typeof asset.browser_download_url === "string",
  );
  return apk && version !== installedVersion ? { version, apkUrl: apk.browser_download_url } : null;
}

export async function checkApkRelease(repository: string): Promise<ApkRelease | null> {
  const response = await fetch(`https://api.github.com/repos/${repository}/releases/latest`, {
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status}.`);
  return newerApkRelease(await response.json(), Constants.expoConfig?.version ?? "");
}

/** Downloads the APK into the cache and hands it to the system installer. */
export async function installApkRelease(
  release: ApkRelease,
  onProgress: (fraction: number) => void,
): Promise<void> {
  for (const entry of Paths.cache.list()) {
    if (entry instanceof File && entry.name.endsWith(".apk")) entry.delete();
  }
  const file = await File.downloadFileAsync(
    release.apkUrl,
    new File(Paths.cache, `update-${release.version}.apk`),
    {
      idempotent: true,
      onProgress: ({ bytesWritten, totalBytes }) => {
        if (totalBytes > 0) onProgress(bytesWritten / totalBytes);
      },
    },
  );
  requireNativeModule<{ install(contentUri: string): void }>("T3ApkInstaller").install(
    await getContentUriAsync(file.uri),
  );
}
