# Optional SillyTavern user service

This Linux template targets the systemd **user** manager (version 243 or later).
If enabled, it starts with the user's `default.target`. It does not enable itself.

1. Use an existing checkout with dependencies already prepared. Check that the
   user service can find Bun. `start.sh` falls back to Node.js if Bun is missing.
2. In a local copy of `sillytavern.service`, replace `@ROOT@` with the absolute
   directory containing `start.sh`. Quote the path as one argument if using a
   shell to render the template. **Do not put quotes around the value in the
   unit**: `WorkingDirectory=` reads them literally. Keep internal spaces as-is,
   write each literal `%` as `%%`, and avoid line breaks and trailing whitespace.
   Neither `~` prefixes nor shell variables expand to a checkout path.
3. Validate the rendered copy before use. Disable any previous automatic launcher,
   stop the old instance gracefully, and confirm it has exited before handing over
   to the user service. Never run two instances against the same data. Reverse
   the handover before returning to a manual launcher.

The service skips startup when `node_modules/express` is missing, keeps npm
in offline mode, and disables server plugin auto-updates. Stop the service
before changing dependencies. A clean exit stays stopped. Failures trigger a
30-second delay, with at most three starts per five minutes. Shutdown waits
for SIGTERM handling without a forced kill. If shutdown stalls, investigate
before starting another instance.
