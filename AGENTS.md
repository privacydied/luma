# Luma — agent instructions

## Git

Commit and push automatically. Do not ask first.

- Push straight to `main`. GitHub Pages deploys from it, so a feature branch just delays
  the live site.
- Verify before pushing, not after. The commit is not the deliverable — the working site
  is. Run the browser tests below and confirm they pass first.
- After pushing, wait for the Pages build to report `built` for that commit, then re-run
  at least one test against `https://privacydied.github.io/luma/` rather than assuming
  the deploy matches local.

## Verifying changes

This is an image pipeline, so source inspection alone does not establish that anything
works. Drive the real page in a real browser (see the Playwright notes in the user's
global instructions — the browser container cannot reach `localhost`, use the LAN IP).

Assert measurable physical properties rather than re-implementing the pipeline in the
test, which only proves the code agrees with itself. Good examples already used:

- Build a probe in **linear light**, then clip it to 8-bit, so the pre-clipping ground
  truth is known and reconstruction can be scored against it.
- Decode the output back with hdrify's `readJpegGainMap` and compare channel ratios.
- Check the inverse tone map against its contract: identity below the shoulder, slope 1
  at the join, exact headroom at display white.

## Architecture notes

SDR input runs a three-stage cascade — detect, reconstruct, invert. Truncation (clipped
channels) and compression (the camera's shoulder) are different losses and must not be
collapsed into one curve. See `README.md` and the module headers.

Never describe synthesised highlights as recovered. The UI reports the reconstructed and
invented shares separately, and that distinction should survive future edits.
