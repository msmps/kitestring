# Release notes

## Pi and OpenCode

From the repo root, run `cd integrations` and `npm ci --ignore-scripts`. Run the following commands in that directory. This keeps release tooling out of Worker setup.

1. Run `npm run changeset`. Select the affected npm packages and a bump for each. Use a patch for a fix and a minor for a new feature. Describe the change from the user's perspective. Commit the generated Markdown file with the change.
2. Run `npm run release:status` to preview pending versions. The packages version independently.
3. When preparing a release, run `npm run release:version` on a clean branch. Review the updated manifests, lockfile and changelogs, and the removal of the consumed changesets. Commit those changes together.

Versioning does not publish. After the version commit reaches `main`, use **Actions → Publish npm** once per package. Leave the version blank for checks only. For a release, enter the exact version and approve the `npm` deployment. Do not run `changeset publish` or publish from a workstation.

## Claude Code

The plugin ships from GitHub, not npm. Add notes under `## Unreleased` in its [changelog](../claude-code/CHANGELOG.md). When releasing, replace that heading with the new version and update [plugin.json](../claude-code/.claude-plugin/plugin.json) in the same commit.
