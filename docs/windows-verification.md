# Windows release verification

On 2026-12-09, the [actual v1.5.0 package passed all 12 check groups on both runners](https://github.com/jayson-sheyue/fuci/actions/runs/48256513442). Both reported `win32/x64`, Electron 44.7.0 and SQLite 3.53.4. Spelling suggestions took 8–38 ms in that run; this is a hosted-runner observation, not a latency guarantee for every PC.

The [Verify Windows release workflow](https://github.com/jayson-sheyue/fuci/actions/workflows/verify-windows-release.yml) downloads the existing **v1.5.0** Windows x64 portable ZIP. It checks its pinned SHA-256 and runs the packaged `Fuci.exe` on Windows Server 2022 and Windows Server 2025 runners. It does not rebuild or replace the release asset.

The executable is extracted into a path containing spaces and Chinese characters, launched from a different working directory, and given a fresh synthetic profile. A temporary Windows Firewall rule blocks its outbound network access. No real API key or user account is used. Loopback debugging drives the actual packaged renderer, preload and IPC; temporary main-process instrumentation counts and rejects cloud requests, then stalls one request to check the production deadline.

Checks cover:

- The Electron runtime's own `node:sqlite` reads all 770,611 entries, passes `quick_check`, and leaves the database hash unchanged.
- `bank`, `utility`, `run`, `light`, `set`, and `charge` return offline definitions. Definition groups survive, and the expanded meanings render.
- Alternating `Chile/chile`, `US/us`, `May/may`, and `Turkey/turkey` keeps their meanings distinct.
- Eleven misspellings, including `deciphor`, `akknowleage`, and `utilty`, suggest the expected words. Typing and clicking a suggestion make no cloud request, even with a synthetic API configuration.
- Known words are not incorrectly flagged. Suggestions render in Chinese, English and Japanese.
- A rejected cloud request and the real 12-second deadline preserve the offline card. A new typo supersedes a pending lookup.
- Restarting the executable retains synthetic preferences and working suggestions.

Reports, screenshots and failure logs are retained as workflow artifacts for 14 days. Re-run the workflow with **Run workflow** in GitHub Actions.

To run the same verifier on a Windows machine with Node 24 or newer:

```powershell
node scripts/verify-desktop-package.cjs "C:\浮词 离线验证\Fuci-win32-x64" 1.5.0 0ef9f43d92cba9cd1438cda8e7e692ecdd6f8946 verification-output
```

The standalone command rejects/stalls lookup requests inside the test process; the workflow additionally applies the firewall rule. It neither reads nor copies an existing user profile. macOS bundles are accepted for checking the harness, but their reports explicitly identify macOS and are not Windows evidence.

These hosted Windows Server checks exercise a real Windows executable. They do not replace a Windows 10/11 end-user check of SmartScreen, display scaling, audio devices, accessibility, or system-wide shortcuts.
