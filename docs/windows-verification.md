# Windows release verification

On 2026-12-09, the [actual v1.5.0 package passed all 12 check groups on both runners](https://github.com/jayson-sheyue/fuci/actions/runs/48256513442). Both reported `win32/x64`, Electron 44.7.0 and SQLite 3.53.4. Spelling suggestions took 8–38 ms in that run; this is a hosted-runner observation, not a latency guarantee for every PC.

The [Verify Windows release workflow](https://github.com/jayson-sheyue/fuci/actions/workflows/verify-windows-release.yml) runs automatically after each Release is **published**, including pre-releases published from drafts. It downloads that release's `fuci-<version>-win-x64.zip` and runs the packaged `Fuci.exe` on Windows Server 2022 and Windows Server 2025. It does not rebuild or replace the release asset.

Release selection and identity checks are dynamic:

- A publish event selects its exact release ID and tag, regardless of which version is currently “latest”. There is no fallback to an older package when the Windows asset is missing.
- The downloaded ZIP must match the GitHub asset's SHA-256. Both the source `package.json` at the tag and the package's own version must match the tag version.
- Lightweight and annotated tags resolve to their actual commit; the package's `revision.json` must match it. A moving branch name in `target_commitish` is not used as the source identity.
- The database digest and entry count must match both the bundled manifest and the manifest committed at that release tag. Dictionary updates do not require changing a hardcoded count in the verifier.

Publish from a source commit that includes this workflow. Upload the complete Windows ZIP before publishing the Release; a missing or incomplete upload fails the check clearly. These are post-publication checks: a failing run does not unpublish or rewrite the Release.

The executable is extracted into a path containing spaces and Chinese characters, launched from a different working directory, and given a fresh synthetic profile. A temporary Windows Firewall rule blocks its outbound network access. No real API key or user account is used. Loopback debugging drives the actual packaged renderer, preload and IPC; temporary main-process instrumentation counts and rejects cloud requests, then stalls one request to check the production deadline.

Checks cover:

- The Electron runtime's own `node:sqlite` reads the full manifest entry count (770,611 in v1.5.0), passes `quick_check`, and leaves the database hash unchanged.
- `bank`, `utility`, `run`, `light`, `set`, and `charge` return offline definitions. Definition groups survive, and the expanded meanings render.
- Alternating `Chile/chile`, `US/us`, `May/may`, and `Turkey/turkey` keeps their meanings distinct.
- Eleven misspellings, including `deciphor`, `akknowleage`, and `utilty`, suggest the expected words. Typing and clicking a suggestion make no cloud request, even with a synthetic API configuration.
- Known words are not incorrectly flagged. Suggestions render in Chinese, English and Japanese.
- A rejected cloud request and the real 12-second deadline preserve the offline card. A new typo supersedes a pending lookup.
- Restarting the executable retains synthetic preferences and working suggestions.

Reports, screenshots and failure logs are retained as workflow artifacts for 14 days, labeled with the selected tag and runner. The run summary records the tag, source commit, installer hash and result.

Use **Run workflow** in GitHub Actions to recheck any published version: enter its tag in `release_tag`, or leave it blank to select the latest published stable release. Changes to the verifier also check the latest published stable release automatically.

```sh
gh workflow run verify-windows-release.yml --ref main -f release_tag=v1.5.0
```

If a future publishing workflow creates a Release using its own `GITHUB_TOKEN`, GitHub suppresses the resulting `release` workflow event. That publishing workflow must call this reusable workflow after publishing, using the exact tag (or explicitly dispatch it). No new personal access token is needed:

```yaml
jobs:
  # publish must upload all assets and publish the Release first.
  verify-windows:
    needs: publish
    uses: ./.github/workflows/verify-windows-release.yml
    with:
      release_tag: ${{ needs.publish.outputs.release_tag }}
    permissions:
      contents: read
```

The current manual/CLI publishing flow triggers `release: published` directly. Official references: [release events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#release), [workflow token trigger rules](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow), [asset digests](https://docs.github.com/en/rest/releases/assets#get-a-release-asset).

To run the executable verifier directly on a Windows machine with Node 24 or newer (example for v1.5.0):

```powershell
node scripts/verify-desktop-package.cjs "C:\浮词 离线验证\Fuci-win32-x64" 1.5.0 0ef9f43d92cba9cd1438cda8e7e692ecdd6f8946 verification-output
```

The standalone command rejects/stalls lookup requests inside the test process; the workflow additionally applies the firewall rule. It neither reads nor copies an existing user profile. macOS bundles are accepted for checking the harness, but their reports explicitly identify macOS and are not Windows evidence.

These hosted Windows Server checks exercise a real Windows executable. They do not replace a Windows 10/11 end-user check of SmartScreen, display scaling, audio devices, accessibility, or system-wide shortcuts.
