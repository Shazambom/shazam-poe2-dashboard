# Code signing policy

This document describes how official Arbiter desktop releases are built, verified, and signed.

## Privacy policy

Arbiter will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it. Stable desktop builds run locally on the user's machine and send zero telemetry. See [`SECURITY.md`](SECURITY.md) for the complete list of external game/economy APIs and GitHub update hosts contacted during normal operation.

## Signing status

- **Windows (x64):** Official Windows installers (`Arbiter-Setup-<version>.exe` and portable `Arbiter-<version>-win.zip`) are built publicly from tagged commits in GitHub Actions ([`.github/workflows/release-desktop-win.yml`](.github/workflows/release-desktop-win.yml)). **Windows builds are currently unsigned** (we applied for free open-source signing, which was not approved), so Windows SmartScreen will show an "Unknown publisher" warning on first run (**More info -> Run anyway**). Every release publishes SHA-256 checksums for its assets, and releases built after `desktop-v0.3.18` include GitHub Artifact Attestations (`actions/attest-build-provenance`).
- **macOS (Apple Silicon `arm64`):** Builds are packaged from the same tagged commit and are currently ad-hoc signed (not Apple-notarized). On first run, open **System Settings -> Privacy & Security -> Open Anyway** (or run `xattr -cr /Applications/Arbiter.app` if macOS blocks the unnotarized app).

## Roles and access control

- **Maintainer and release publisher:** `Shazambom` (repository owner).
- Multi-factor authentication (MFA) is required on the GitHub account with release access.
- Every GitHub Actions workflow pins third-party actions to full commit SHAs and runs with least-privilege permissions.

## Build and release process

1. All releases are built from public commits in `https://github.com/Shazambom/shazam-poe2-dashboard` after passing the automated test, lint, and market regression gates (`ops/run-tests.sh`).
2. Windows binaries are compiled and packaged publicly inside GitHub Actions from the exact commit SHA targeted by the release.
3. Release assets are verified for integrity (`desktop/scripts/release-assets.mjs`) before the GitHub Release is published as Latest.
4. Anyone who prefers not to run an unsigned binary can inspect the MIT source code and build Arbiter locally (see [`docs/self-hosted-dev-quickstart.md`](docs/self-hosted-dev-quickstart.md)).

## Third-party code

Arbiter is licensed under the MIT License ([`LICENSE`](LICENSE)). Third-party dependencies are open source; vendored query-building code from Exiled Exchange 2 carries its original MIT license and attribution in [`desktop/src/vendor/ee2-query/`](desktop/src/vendor/ee2-query/).
