import { describe, expect, it } from "vitest";
import { parseRepoUrlIdentity, sameRepoUrl } from "./repo-url-identity.js";

const sameRepository = [
  "https://github.com/nosolosoft/x.git",
  "https://github.com/nosolosoft/x",
  "https://GitHub.com/nosolosoft/x/",
  "ssh://git@github.com:22/nosolosoft/x.git",
  "git@github.com:nosolosoft/x.git",
  "git@github.com:nosolosoft/x",
];

describe("repo URL identity", () => {
  it.each(sameRepository.flatMap(a => sameRepository.map(b => [a, b] as const)))("matches %s with %s", (a, b) => {
    expect(sameRepoUrl(a, b)).toBe(true);
  });

  it.each([
    ["another owner", "git@github.com:other/x.git"],
    ["another repository", "https://github.com/nosolosoft/y.git"],
    ["another host", "git@gitlab.com:nosolosoft/x.git"],
    ["a different owner case", "https://github.com/NosoloSoft/x.git"],
  ])("rejects %s", (_label, other) => {
    expect(sameRepoUrl("https://github.com/nosolosoft/x.git", other)).toBe(false);
    expect(sameRepoUrl("git@github.com:nosolosoft/x.git", other)).toBe(false);
  });

  it("never matches a missing value", () => {
    expect(sameRepoUrl(null, "https://github.com/nosolosoft/x.git")).toBe(false);
    expect(sameRepoUrl("https://github.com/nosolosoft/x.git", "  ")).toBe(false);
  });

  it("falls back to trimmed text when a value is not a repository URL", () => {
    expect(sameRepoUrl("/srv/repos/x", " /srv/repos/x ")).toBe(true);
    expect(sameRepoUrl("/srv/repos/x", "/srv/repos/y")).toBe(false);
    expect(sameRepoUrl("file:///srv/repos/x", "https://github.com/srv/x")).toBe(false);
  });

  it.each(["not a url", "git@:x/y.git", "https://github.com/x", "https://u:p@github.com/o/r.git", "ftp://github.com/o/r"])(
    "does not parse %s", value => {
      expect(parseRepoUrlIdentity(value)).toBeNull();
    },
  );
});
