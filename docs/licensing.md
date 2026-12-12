# Licensing and corresponding source

The combined project starting with v105-indev.2 is distributed under [GNU AGPL version 3 only](../LICENSE). Cloudflare's original work remains under [Apache License 2.0](../LICENSES/Apache-2.0.txt). The original copyright and license notice are preserved in [NOTICE](../NOTICE). Earlier Apache grants remain valid. No endorsement or right to use Cloudflare trademarks is implied.

## Before serving a modified instance

1. Prepare a clean source tree matching the running build, including local patches and additions. Include the preferred editable source for the client, Worker, database migrations, shared modules and assets, the dependency manifests and lockfile, build and installation scripts, configuration templates and interface definitions. Supply the required source of incorporated components, including any modified or specifically required libraries. Provide the exact source archives or equivalent access to them alongside the project. Keep instructions for reproducing and modifying the installation. Check sections 1, 5, 6 and 13 of the [AGPL](https://www.gnu.org/licenses/agpl-3.0.html).
2. Keep the license texts, attribution and dated change notices. Preserve the modification notices when regenerating manifests. Include the generated `legal.txt` with each production artifact. Check additional distribution terms for any new components, including assets and bundled binaries.
3. Build and test a clean copy using only the offered source and documented prerequisites. Use sanitized configuration examples. Exclude private configuration, keys, tokens, cookies, personal data, mail, attachments, logs, databases, deployment state and version-control history containing secrets. Never serve a live working directory. A binary bundle or a lockfile by itself is insufficient.
4. Host the complete corresponding source at a stable, no-charge HTTPS location accessible to every remote user. Set the public Worker variable `SOURCE_URL`, for example `https://sources.example.org/inbox/build-105-2.tar.gz`. Use a permanent path without embedded credentials, query strings or fragments. The application omits absent or invalid links and does not automatically publish any files. An unset link leaves this deployment step incomplete.
5. Check **Settings → About → Corresponding source** with a non-administrative account. Pending and disabled accounts also see the configured link on the account screen. Verify that the download matches the running instance and remains accessible. Update it for every modified build. The project home page may point to a different revision.

## Public archive

Run `npm run source` in a reviewed source checkout. It creates a versioned tar.gz from `source-files.txt`. Update that list for local patches, assets and build inputs. The script checks the reviewed Wrangler template and rejects substituted paths. Review every included file for embedded secrets before publication. Use a clean template for any operator-specific settings. Do not distribute the workspace ZIP, build directory, local profiles, .dev.vars or .wrangler. The build omits the generated preview variables. Use test-mode development for local authentication.

Extract and rebuild the archive before publishing. Also supply the dependency sources and other required components described above, and set SOURCE_URL to the complete offer. The archive alone does not collect those external components.

## Attribution review

The reference tree is pinned in [package.json](../package.json). It contains no separate NOTICE file. Its LICENSE included Cloudflare's copyright and application notice, reproduced in this project's NOTICE. The two inherited favicon files are unchanged. The fork marks changed files, including earlier revisions, in accordance with [Apache section 4](https://www.apache.org/licenses/LICENSE-2.0). The [GNU license list](https://www.gnu.org/licenses/license-list.html#apache2) describes Apache 2.0 compatibility with GPLv3 and [the AGPL's additional network terms](https://www.gnu.org/licenses/license-list.html#AGPLv3.0).

The production build collects package license files and notices for rendered modules. For DOMPurify and Cloudflare's dual-licensed unenv preset the Apache option is used. Drizzle ORM declares Apache 2.0. The shared Apache text accompanies these packages. See the [revision review](audits/v105-indev.2.md) for coverage and limitations. Operators remain responsible for rights to private changes and for checking additional code and assets in their distribution.
