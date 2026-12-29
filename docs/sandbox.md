# The sandbox, secrets and proof of work

The sandbox confines the commands that agents run, and the project's own setup and check commands. It is off by default and set per project, by the owner only, in **Edit project → Build and sandbox**. [`../SECURITY.md`](../SECURITY.md) lists what it protects and what it does not, and [`contract.md`](contract.md) is the precise description. [`platforms.md`](platforms.md) says where it has been tried.

## What the sandbox does

- An optional sandbox gives build and revise agents a shell that writes only in the worktree and `/tmp`, hides the rest of your home folder, and reaches only the hosts you allow.
- With the sandbox on, the project's setup and check commands run in it too, with the same limits and no secrets, in every build, repair round, revision, merge and adopt. Each check result says whether it ran in the sandbox or on the host. If the sandbox cannot start, the job fails; it never falls back to the host.
- Sandboxed commands get an empty scratch folder under `/tmp` as their `HOME`, made for each job, shared by its commands and removed when it ends; git reads no global config. Nothing from your home folder is copied there.

## Toolchains under your home folder: folders the sandbox may read

For a toolchain installed under your home folder (Flutter, Rust, Go and the like), the owner can list its folder under "Extra folders the sandbox may read" in Edit project. Those folders are read-only, but everything in them becomes readable to the commands; the home folder itself and the usual places of credentials are refused (see [SECURITY.md](../SECURITY.md)). A command that fails with "command not found" or a permission error under the home folder says so.

## Toolchains that write in their own folder: folders the sandbox may write

For a toolchain that writes inside its own folder, the owner can list that folder under "Extra folders the sandbox may write" (`sandbox.writePaths`) in Edit project. Those folders are also readable. The risk: the commands of any job of the project can change them, the changes stay, and other programs on the machine see them; a toolchain changed in the sandbox may later run outside it. List the narrowest folder that works. System folders, the yard, the checkouts, the shipyard's own folder, its Node installation and missing folders are refused (see [SECURITY.md](../SECURITY.md)). A command refused a write outside the worktree, `/tmp` and the scratch home says so.

<a id="flutter-sdk-folder"></a>
### Flutter

Flutter, for example: the `flutter` command writes its lock, stamps and engine files under `<sdk>/bin/cache` on every run, so `flutter pub get` fails in the sandbox with `Operation not permitted` on `bin/cache/engine.stamp.tmp…`. Listing `<sdk>/bin/cache` alone is not enough, because `flutter pub get` also writes `packages/flutter_tools/.dart_tool/package_config.json` in the SDK: list the SDK folder itself (for example `/opt/homebrew/Caskroom/flutter/3.32.4/flutter`). The trade-off: the commands of any job of the project, and so an agent, can then change the SDK. If the SDK is under your home folder, listing it as writable is enough, as writable folders are also readable. Add the "Flutter and Dart" host set (`pub.dev`, `storage.googleapis.com`) to the project's hosts so packages can be fetched. On macOS those hosts alone are not enough: see the next point.

<a id="macos-certificate-service"></a>
## macOS: the certificate service

On macOS, tools written in Dart or Go (Flutter, `dart pub`, `gh`, `terraform`…) check TLS certificates by asking a system service the sandbox blocks, so they fail with a TLS or certificate error (`Got TLS error trying to find package … at https://pub.dev`) even on allowed hosts. The owner can turn on "Allow the macOS certificate service" (`sandbox.macosCertificateService`) in Edit project. The trade-off: commands can then talk to one more system service, which is a possible way for data to leave the sandbox, so turn it on only when a check fails with a TLS error on a host you already allowed. It has no effect on Linux. A failed setup or check command on macOS whose output shows a TLS or certificate error names the setting.

<a id="local-ports"></a>
## macOS: local ports

On macOS, test runners and dev servers that listen on a local port (`flutter test`, browser tests, a local web server) fail in the sandbox with errors like `Failed to create server socket` or `bind: Operation not permitted`. The owner can turn on "Allow local ports" (`sandbox.localPorts`) in Edit project. It is about network ports, not the Unix sockets "Let commands create local sockets" covers. What it does: on macOS, commands may listen on any local port and connect to `localhost` on any port; on Windows, connect to loopback ports; on Linux nothing, as the sandbox there has its own loopback that always works. The trade-off: commands can then talk directly to any service listening on the machine (a local database, another dev server), past the allowed hosts, so turn it on only when a check fails for this reason. A failed setup or check command on macOS whose output shows a refused local bind names the setting, and then leaves out the folder hints.

## Worked example: a Flutter project on macOS

With the sandbox on, one Flutter project needed exactly these settings, all in Edit project → "Build and sandbox":

1. Allowed hosts: the "Flutter and Dart" preset (`pub.dev`, `storage.googleapis.com`).
2. Extra folders the sandbox may write: the Flutter SDK folder itself, as `flutter pub get` writes both in `bin/cache` and `packages/flutter_tools/.dart_tool/package_config.json` ([errors](#flutter-sdk-folder)).
3. "Allow the macOS certificate service" on ([errors](#macos-certificate-service)).
4. "Allow local ports" on ([errors](#local-ports)).

<a id="macos-chrome"></a>
## Known limit: no Chrome in the macOS sandbox

On macOS, Chrome or Chromium cannot start inside the sandbox with the current sandbox library. This covers browser tests, `flutter test --platform chrome` and screenshots. The symptoms: Chrome reports `Failed to create socket directory` and `Failed to create a ProcessSingleton for your profile directory`, and Flutter then waits until the check's 600 s limit instead of stopping; past that error, Chrome dies with `FATAL:base/mac/mac_util.mm:379] Check failed: . : Operation not permitted (1)`. For Chrome started alone in the sandbox, the last refusals in the macOS sandbox log before it died are `deny(1) sysctl-read hw.product` and `deny(1) sysctl-read kern.hv_vmm_present`, most likely the cause: the library allows a fixed list of `sysctl` names, these two are not on it, and it has no option to add names. No project setting fixes it. What an owner can do today:

- turn the project's sandbox off to run browser checks, or
- leave the browser checks to CI on GitHub (the shipyard waits for CI before an automatic merge) and keep only the non-browser checks in the sandboxed project.

## Secrets

Project secrets are given only to those sandboxed commands, and are hidden in logs and in text sent to GitHub.

## Proof of work

The build agent takes screenshots of the running application. They are shown with the change in the web app and posted in a comment on the pull request. The agent starts the browser in its sandboxed shell, and is asked for screenshots only when the sandbox is on, so on macOS it cannot take them: see the [known limit](#macos-chrome).
