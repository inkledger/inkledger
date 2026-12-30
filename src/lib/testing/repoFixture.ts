// A repository of the server as an administrator is answered it, for tests of what is said of one.
import type { RepositoryView } from "@contracts/code";

export const NOW = Date.UTC(2026, 11, 30, 9);
export const repo = (over: Partial<RepositoryView> = {}): RepositoryView => ({
  id: 1,
  name: "Shop",
  url: "ssh://git@git.example.test:22/team/shop.git",
  host: "git.example.test",
  port: 22,
  branch: null,
  publicKey: "ssh-ed25519 AAAA inkledger Shop",
  keyFingerprint: "SHA256:a",
  hostKeyFingerprint: "SHA256:h",
  hostKeyConfirmedAt: NOW,
  status: "new",
  lastCommit: null,
  lastFetchAt: null,
  errorCode: null,
  scopeIds: [],
  copy: { commit: null, committedAt: null, branch: null, checkedAt: null, error: null },
  readers: { roleIds: [], teamIds: [] },
  updatedAt: NOW,
  state: "unassigned",
  accessKind: "ssh",
  accessUser: null,
  certificates: [],
  sourceVersion: 1,
  mark: "m1",
  denyGlobs: null,
  denyDefaults: [".env"],
  ...over,
});
export const COPY = { commit: "9f2c4e1b7a3d5f60812c9e4b7d1a3f5e6c8b0d2a", committedAt: NOW, branch: "main", checkedAt: NOW, error: null };
export const https = { accessKind: "token" as const, hostKeyFingerprint: null, publicKey: "", keyFingerprint: "" };
