# Desktop (fork)

## Testing (replaces the Electron startup smoke paragraph)

The desktop tests include an Electron startup smoke that runs the real app
with `BB_DESKTOP_HEADLESS=1` set by the test itself, so every window stays
hidden. On Linux it runs
only when `DISPLAY` is set; on a headless host, wrap the test command in
`xvfb-run -a`, as CI does.

## Before the "About panel" section

## Local build

Local builds set `BB_DESKTOP_LOCAL_BUILD=1` at build time. They install and run
alongside a stable `vbb` because they keep a distinct on-disk identity:

- product name / bundle folder: `vbb Local.app`
- bundle identifier: `dev.vbb.desktop.local`
- runtime app ID: `dev.vbb.desktop.local` (`localDesktopReleaseInfo()` in
  `scripts/desktop-local-build.fork.mjs`), used by `app.setAppUserModelId` so
  it matches the packaged app ID
- Linux binary name: `vbb-local`, so it never shadows stable `vbb` on PATH
- no update feed (`publish` is empty; auto-update and version checks are off)

The local build keeps the `vbb Local` name in the packaged app and at runtime.
Its Electron user data is separate from the stable app; the embedded vbb runtime
uses the vbb default ports 38986 (server) and 38987 (host daemon), the normal
`~/.bb` data (or `BB_DATA_DIR`), and getbb.app services. Official bb and bb Local
keep 38886 and 38887. On the shared `~/.bb`, run one product at a time: vbb and
bb Local both hold the admin socket, so the second refuses to start, and a vbb
daemon beside official bb's daemon shares one host identity and replaces its
sessions. Two live servers on one database are not a supported upstream setup,
and vbb's migrations move the shared database ahead of bb and bb Local. A separate
`BB_DATA_DIR` is the way to run them together.

## Auto-update needs a signed build

Auto-update is on only for builds that baked `BB_DESKTOP_SIGNED=1`.
`scripts/build.mjs` bakes it when the build runs in signing `environment` mode
(macOS: `CSC_LINK`, `CSC_KEY_PASSWORD` and the three `APPLE_*` values; Windows:
`WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD`). Keychain mode, Linux and local
builds never bake it. After electron-builder finishes,
`scripts/run-electron-builder.mjs` runs `codesign --verify --deep --strict`
(macOS) or `signtool verify /pa` (Windows) and fails the build if the signature
does not verify. Builds without the flag still check for new versions and show
a download link.

## Before the paragraph "Unpackaged runs use `assets/icon-dev.png`"

`BB_DESKTOP_HEADLESS=1` keeps every app window hidden in unpackaged builds so
the Electron smoke test does not take over the screen. Native OS dialogs
(About, server-moved notices, microphone consent) are not gated and still
appear, and the Dock icon may flash briefly at startup before it hides.
Interactive flows that wait for input (server dialogs, Connect sign-in) stall
while hidden and fail closed; the sign-in window intentionally keeps its
constructor-only `show` because a hung remote load never fires
`ready-to-show`. Window layout and zoom changes made during a headless run
are not persisted. Packaged launches ignore the variable.
