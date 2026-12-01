import { posix } from "node:path";

// The Windows distribution contract checks these documents and their local links.
export const releaseReadmes = ["README.md", "docs/windows/README.md", "docs/windows/winget/README.md"];

export function localLinkTargets(file, markdown) {
  const targets = new Set();
  for (const match of markdown.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    const target = match[1].split("#")[0];
    if (target && !/^(https?:|mailto:)/.test(target)) {
      targets.add(posix.isAbsolute(target) ? target : posix.join(posix.dirname(file), target).replace(/\/$/, ""));
    }
  }
  return [...targets];
}
