import { useGT } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { type ApkRelease, checkApkRelease, installApkRelease } from "./apk-updates";

/** Checks the fork's GitHub releases for a newer APK and hands it to the system installer. */
export function ApkUpdateRow({ repository }: { readonly repository: string }) {
  const gt = useGT();
  const [release, setRelease] = useState<ApkRelease | null | undefined>(undefined);
  const [checking, setChecking] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);

  async function check() {
    setChecking(true);
    try {
      setRelease(await checkApkRelease(repository));
    } catch (cause) {
      Dialog.alert(gt("Could not check for updates."), errorText(cause));
    }
    setChecking(false);
  }

  async function install(target: ApkRelease) {
    setProgress(0);
    try {
      await installApkRelease(target, setProgress);
    } catch (cause) {
      Dialog.alert(gt("Update failed"), errorText(cause));
    }
    setProgress(null);
  }

  if (release) {
    return (
      <ListActionRow
        icon="arrow.up.circle"
        label={gt("Update to {version}", { version: release.version })}
        description={
          progress === null ? undefined : `${gt("Downloading…")} ${Math.round(progress * 100)}%`
        }
        loading={progress !== null}
        onPress={() => void install(release)}
      />
    );
  }
  return (
    <ListActionRow
      icon="arrow.clockwise"
      label={gt("Check for updates")}
      description={release === null ? gt("Up to date") : undefined}
      loading={checking}
      onPress={() => void check()}
    />
  );
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
