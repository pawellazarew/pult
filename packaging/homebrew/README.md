# Publishing the Homebrew cask

For a public tap build, set `PULT_CASK_SIGN_IDENTITY` to the Developer ID
Application signing identity and `PULT_CASK_NOTARY_PROFILE` to an existing
notarytool Keychain profile before running the release. Packaging signs the
completed bundle, notarizes and staples it, and checks Gatekeeper before hashing
the ZIP. With neither variable set the builder produces an ad-hoc development
archive. Homebrew quarantines downloads and macOS can block that build.

A full macOS release built by `scripts/release.mjs` includes the self-contained
`Pult-<version>-homebrew-arm64.zip` and a matching `pult.rb`. After the release
is public, copy its generated `pult.rb` to `Casks/pult.rb` in
`pawellazarew/homebrew-tap` and commit it. Create that public tap on the first
release. The cask pins the versioned GitHub asset by SHA-256.

For a packaging smoke test on an Apple Silicon build machine, pass the release
window ZIP, matching npm tarball and desired output ZIP to
`node scripts/homebrew-package.mjs`. Install the generated recipe in a test tap
and launch its CLI with an empty `PULT_HOME`. Verify that `pult --version`
reports the release with the `+homebrew` build metadata and that `pult update`
directs users to Homebrew. The build metadata gives script and cask packages
separate version directories when migrating within the same release.
