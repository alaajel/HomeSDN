# Web interface dependencies

Third-party code the web interface uses. It isn't HomeSDN's code and keeps
its own license. The files are in `web-ui/static/dependencies/`, already
built: nothing to install or build.

| Package | Version | License | Files | Used for |
|---|---|---|---|---|
| [xterm.js](https://github.com/xtermjs/xterm.js) (npm `@xterm/xterm`) | 5.5.0 | MIT | `static/dependencies/xterm/xterm.js`, `xterm.css` | the terminal on an AP (Devices > Terminal) |
| [addon-fit](https://github.com/xtermjs/xterm.js/tree/master/addons/addon-fit) (npm `@xterm/addon-fit`) | 0.10.0 | MIT | `static/dependencies/xterm/addon-fit.js` | sizes the terminal to its window |

## Where they came from

From the npm registry, checked against its integrity hashes:

| Package | sha512 (npm `dist.integrity`) |
|---|---|
| `@xterm/xterm` 5.5.0 | `sha512-hqJHYaQb5OptNunnyAnkHyM8aCjZ1MEIDTQu1iIbbTD/xops91NB5yq1ZK/dC2JDbVWtF23zUtl9JE2NqwT87A==` |
| `@xterm/addon-fit` 0.10.0 | `sha512-UFYkDm4HUahf2lnEyHvio51TNGiLK66mqP2JoATy7hRZeXaGMRDr00JiSF7m63vR5WKATF605yEggJKsw0JpMQ==` |

The files are the packages' `lib/xterm.js`, `css/xterm.css` and
`lib/addon-fit.js`, unchanged except that the `//# sourceMappingURL=` line is
removed from the `.js` files (the source maps aren't included). The license
text is in `static/dependencies/xterm/LICENSE`.

## Updating one

1. Download the new version's package from npm and check its hash against the
   registry's `dist.integrity`.
2. Copy the same files over the old ones (removing the `sourceMappingURL`
   line).
3. Update the version and hash here.
4. Try the terminal in a browser: typing, `vi`, `top`, resizing the window,
   Close.
