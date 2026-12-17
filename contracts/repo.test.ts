import { describe, expect, it } from "vitest";
import { baseFolder, repoIdentity, repoParts } from "./repo";

describe("repoIdentity", () => {
  it("reads the usual remotes as host/path, lower case, without .git", () => {
    expect(repoIdentity("git@github.com:Acme/Web.git")).toBe("github.com/acme/web");
    expect(repoIdentity("https://github.com/acme/web")).toBe("github.com/acme/web");
    expect(repoIdentity("https://github.com/acme/web.git/")).toBe("github.com/acme/web");
    expect(repoIdentity("ssh://git@gitlab.example.com:2222/group/sub/web.git")).toBe("gitlab.example.com/group/sub/web");
    expect(repoIdentity("gitlab.example.com/group/web")).toBe("gitlab.example.com/group/web");
  });
  it("never keeps a user name, a token or a port", () => {
    expect(repoIdentity("https://someone:ghp_secret@github.com/acme/web.git")).toBe("github.com/acme/web");
    expect(repoIdentity("https://oauth2:tok@gitlab.example.com:8443/g/w")).toBe("gitlab.example.com/g/w");
  });
  it("is null for what is not a remote", () => {
    for (const v of ["", "web", "/home/me/src/web", "C:\\src\\web", "./web", "file:///srv/web.git", "https://github.com/acme", "https://github.com/acme/../x", "javascript:alert(1)", "localhost:web/x", "https://github.com/acme/%E0%A4%A"]) expect(repoIdentity(v), v).toBeNull();
  });
  it("splits an identity", () => {
    expect(repoParts("gitlab.example.com/group/sub/web")).toEqual({ host: "gitlab.example.com", path: "group/sub/web" });
  });
});

describe("baseFolder", () => {
  it("takes the last part of a name, a path or a remote", () => {
    expect(baseFolder("web")).toBe("web");
    expect(baseFolder("/home/me/src/web/")).toBe("web");
    expect(baseFolder("git@github.com:acme/web.git")).toBe("web");
    expect(baseFolder("github.com/acme/web")).toBe("web");
  });
});
