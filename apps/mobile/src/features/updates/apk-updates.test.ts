import { describe, expect, it, vi } from "vite-plus/test";

import { newerApkRelease } from "./apk-updates";

vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));
vi.mock("expo-constants", () => ({ default: {} }));
vi.mock("expo-file-system", () => ({}));
vi.mock("expo-file-system/legacy", () => ({}));
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));

const apk = {
  name: "T3-Code-Marc-0.1.14-marc.202611300137.apk",
  browser_download_url: "https://example.com/app.apk",
};
const zip = { name: "T3-Code-Marc-0.1.14-marc.202611300137-arm64.zip", browser_download_url: "z" };

describe("newerApkRelease", () => {
  it("offers the latest release's APK when another version is installed", () => {
    expect(
      newerApkRelease({ tag_name: "v0.1.14-marc.202611300137", assets: [zip, apk] }, "0.1.13"),
    ).toEqual({ version: "0.1.14-marc.202611300137", apkUrl: "https://example.com/app.apk" });
  });

  it("offers nothing when the latest release is installed or has no APK", () => {
    const latest = { tag_name: "v0.1.14-marc.202611300137", assets: [zip, apk] };
    expect(newerApkRelease(latest, "0.1.14-marc.202611300137")).toBeNull();
    expect(newerApkRelease({ ...latest, assets: [zip] }, "0.1.13")).toBeNull();
    expect(newerApkRelease({ message: "Not Found" }, "0.1.13")).toBeNull();
  });
});
